import { NextResponse, after } from "next/server";

const FALLBACK_TRM = 4200;
const FRESH_TTL_MS = 60 * 60 * 1000; // 1 hora fresco (la TRM oficial solo cambia 1 vez al día)
const STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas SWR
const PROVIDER_TIMEOUT_MS = 3_000;
const FAILURE_BACKOFF_MS = 60_000;

interface TrmPayload {
  trm: number;
  source: string;
  updatedAt: string;
  fetchedAt: number;
}

let cachedTrm: TrmPayload | null = null;
let inFlightTrm: Promise<TrmPayload> | null = null;
let lastFailureAt = 0;

function formatErrorBrief(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    const causeMsg = cause instanceof Error ? ` (${cause.message})` : "";
    return `${err.name}: ${err.message}${causeMsg}`;
  }
  return String(err);
}

async function fetchDolarApiTrm(): Promise<TrmPayload> {
  const res = await fetch("https://co.dolarapi.com/v1/trm", {
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`dolarapi HTTP ${res.status}`);
  const data = (await res.json()) as { valor?: number | string; fechaActualizacion?: string };
  const parsed = parseFloat(String(data?.valor ?? ""));
  if (isNaN(parsed) || parsed <= 2500 || parsed >= 10000) {
    throw new Error("dolarapi invalid TRM value");
  }
  return {
    trm: parsed,
    source: "DolarApi Colombia (TRM Oficial)",
    updatedAt: data.fechaActualizacion || new Date().toISOString(),
    fetchedAt: Date.now(),
  };
}

async function fetchDatosGovTrm(): Promise<TrmPayload> {
  const res = await fetch(
    "https://www.datos.gov.co/resource/32sa-8pi3.json?$limit=1&$order=vigenciadesde%20DESC",
    {
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      cache: "no-store",
    }
  );
  if (!res.ok) throw new Error(`datos.gov.co HTTP ${res.status}`);
  const data = (await res.json()) as Array<{ valor?: number | string; vigenciadesde?: string }>;
  if (!Array.isArray(data) || data.length === 0 || !data[0]?.valor) {
    throw new Error("datos.gov.co empty payload");
  }
  const parsed = parseFloat(String(data[0].valor));
  if (isNaN(parsed) || parsed <= 2500 || parsed >= 10000) {
    throw new Error("datos.gov.co invalid TRM value");
  }
  return {
    trm: parsed,
    source: "Superfinanciera (Datos Abiertos Colombia)",
    updatedAt: data[0].vigenciadesde || new Date().toISOString(),
    fetchedAt: Date.now(),
  };
}

async function fetchExchangeRateApiTrm(): Promise<TrmPayload> {
  const res = await fetch("https://open.er-api.com/v6/latest/USD", {
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`open.er-api HTTP ${res.status}`);
  const data = (await res.json()) as { rates?: { COP?: number | string }; time_last_update_utc?: string };
  const parsed = parseFloat(String(data?.rates?.COP ?? ""));
  if (isNaN(parsed) || parsed <= 2500 || parsed >= 10000) {
    throw new Error("open.er-api invalid COP value");
  }
  return {
    trm: parsed,
    source: "ExchangeRate-API",
    updatedAt: data.time_last_update_utc || new Date().toISOString(),
    fetchedAt: Date.now(),
  };
}

async function fetchLiveTrm(): Promise<TrmPayload> {
  if (inFlightTrm) return inFlightTrm;

  inFlightTrm = (async () => {
    // Carrera en paralelo entre fuentes oficiales de TRM (si datos.gov.co hace timeout, DolarApi responde en ~200ms sin bloqueos ni warnings)
    try {
      const winner = await Promise.any([fetchDolarApiTrm(), fetchDatosGovTrm()]);
      cachedTrm = winner;
      lastFailureAt = 0;
      return winner;
    } catch {
      // Ambas fuentes oficiales fallaron; intentar fuente terciaria
    }

    try {
      const tertiary = await fetchExchangeRateApiTrm();
      cachedTrm = tertiary;
      lastFailureAt = 0;
      return tertiary;
    } catch (err) {
      lastFailureAt = Date.now();
      console.warn(`[api/trm] All TRM providers failed: ${formatErrorBrief(err)}`);
    }

    if (cachedTrm) {
      return { ...cachedTrm, fetchedAt: Date.now() };
    }

    return {
      trm: FALLBACK_TRM,
      source: "Fallback",
      updatedAt: new Date().toISOString(),
      fetchedAt: Date.now(),
    };
  })();

  try {
    return await inFlightTrm;
  } finally {
    inFlightTrm = null;
  }
}

const CACHE_HEADERS = {
  "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
};

export async function GET() {
  const now = Date.now();

  if (cachedTrm) {
    const age = now - cachedTrm.fetchedAt;
    if (age <= FRESH_TTL_MS) {
      return NextResponse.json(
        {
          success: true,
          trm: cachedTrm.trm,
          source: cachedTrm.source,
          updatedAt: cachedTrm.updatedAt,
          cached: "HIT",
        },
        { headers: CACHE_HEADERS }
      );
    }
    if (age <= STALE_TTL_MS) {
      if (!inFlightTrm && now - lastFailureAt >= FAILURE_BACKOFF_MS) {
        after(async () => {
          try {
            await fetchLiveTrm();
          } catch (err) {
            console.warn(`[api/trm] Background SWR refresh failed: ${formatErrorBrief(err)}`);
          }
        });
      }
      return NextResponse.json(
        {
          success: true,
          trm: cachedTrm.trm,
          source: cachedTrm.source,
          updatedAt: cachedTrm.updatedAt,
          cached: "STALE",
        },
        { headers: CACHE_HEADERS }
      );
    }
  }

  const result = await fetchLiveTrm();
  return NextResponse.json(
    {
      success: true,
      trm: result.trm,
      source: result.source,
      updatedAt: result.updatedAt,
      cached: "MISS",
    },
    { headers: CACHE_HEADERS }
  );
}
