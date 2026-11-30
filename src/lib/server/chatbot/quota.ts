/**
 * Oskie quota manager — provider-agnostic request/token accounting with
 * a safety buffer below configured limits, plus capture of provider
 * rate-limit headers when available. Counters are in-memory for the
 * sliding minute window and DB-backed (ChatUsage) for daily totals.
 */

import { db } from "@/lib/db";
import type { ProviderName, ProviderUsage, QuotaSnapshot } from "./types";
import type { ProviderQuotas } from "./config";

/* ---------------- sliding-window counters ---------------- */

interface WindowCounter {
  requests: number;
  tokens: number;
  startedAt: number;
}

const minuteCounters = new Map<string, WindowCounter>();
const dayCounters = new Map<string, WindowCounter>(); // process-local cache over DB

function key(provider: ProviderName, scope: string): string {
  return `${provider}:${scope}`;
}

function bump(
  store: Map<string, WindowCounter>,
  k: string,
  now: number,
  windowMs: number,
  requests: number,
  tokens: number
): void {
  const c = store.get(k);
  if (!c || now - c.startedAt >= windowMs) {
    store.set(k, { requests, tokens, startedAt: now });
    return;
  }
  c.requests += requests;
  c.tokens += tokens;
}

/** Provider rate-limit headers observed on the last response (best effort). */
const observedLimits = new Map<
  ProviderName,
  { remainingRequests?: number; remainingTokens?: number; at: number }
>();

export function observeRateHeaders(
  provider: ProviderName,
  headers: {
    remainingRequests?: number;
    remainingTokens?: number;
    resetRequestsMs?: number;
    resetTokensMs?: number;
  } | undefined
): void {
  if (!headers) return;
  observedLimits.set(provider, {
    remainingRequests: headers.remainingRequests,
    remainingTokens: headers.remainingTokens,
    at: Date.now(),
  });
}

/* ---------------- accounting ---------------- */

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Record a completed provider call (success or failure) in all counters. */
export async function recordUsage(params: {
  provider: ProviderName;
  model: string;
  intent: string;
  usage: ProviderUsage | undefined;
  estimatedInputTokens: number;
  success: boolean;
  errorCode?: string;
  latencyMs: number;
}): Promise<void> {
  const now = Date.now();
  const u = params.usage;
  let tokens = 0;
  if (u) {
    tokens =
      u.totalTokens ?? (u.promptTokens ?? 0) + (u.completionTokens ?? 0);
  }
  if (!tokens) tokens = params.estimatedInputTokens;
  if (!tokens) tokens = 0;

  bump(minuteCounters, key(params.provider, "minute"), now, 60_000, 1, tokens);
  bump(dayCounters, key(params.provider, today()), now, 86_400_000, 1, tokens);

  // Observed provider limits tighten local planning values when lower.
  const obs = observedLimits.get(params.provider);
  if (obs && now - obs.at < 60_000) {
    if (obs.remainingRequests !== undefined && obs.remainingRequests < 5) {
      // Almost exhausted for this window — reflect immediately.
      const k = key(params.provider, "minute");
      const c = minuteCounters.get(k);
      if (c) c.requests = Math.max(c.requests, 1_000_000);
    }
  }

  try {
    await db.chatUsage.create({
      data: {
        provider: params.provider,
        model: params.model,
        intent: params.intent,
        promptTokens: params.usage?.promptTokens ?? 0,
        completionTokens: params.usage?.completionTokens ?? 0,
        totalTokens: params.usage?.totalTokens ?? tokens,
        cachedTokens: params.usage?.cachedTokens ?? 0,
        success: params.success,
        errorCode: params.errorCode ?? null,
        latencyMs: params.latencyMs,
        day: today(),
      },
    });
  } catch {
    /* analytics write is non-critical */
  }
}

/** Record a fully local answer (zero provider tokens). */
export async function recordLocalUsage(params: {
  engine: "local" | "fallback";
  intent: string;
  latencyMs: number;
}): Promise<void> {
  try {
    await db.chatUsage.create({
      data: {
        provider: params.engine,
        model: "",
        intent: params.intent,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        success: true,
        latencyMs: params.latencyMs,
        day: today(),
      },
    });
  } catch {
    /* non-critical */
  }
}

/* ---------------- admission control ---------------- */

/** Provider-reported remaining values, when recently observed. */
function observedRemaining(provider: ProviderName) {
  const obs = observedLimits.get(provider);
  if (obs && Date.now() - obs.at < 60_000) return obs;
  return null;
}

/**
 * Whether a provider call with `estimatedTokens` fits inside the
 * configured quotas minus the safety buffer.
 */
export async function canUseProvider(
  provider: ProviderName,
  estimatedTokens: number,
  quotas: ProviderQuotas,
  safetyBufferPct: number
): Promise<{ ok: boolean; reason?: string; snapshot: QuotaSnapshot }> {
  const now = Date.now();
  const mk = key(provider, "minute");
  const dk = key(provider, today());

  const minute = minuteCounters.get(mk) ?? { requests: 0, tokens: 0, startedAt: now };
  let day = dayCounters.get(dk) ?? { requests: 0, tokens: 0, startedAt: now };
  if (now - day.startedAt >= 86_400_000) day = { requests: 0, tokens: 0, startedAt: now };

  // DB-backed daily counter (survives restarts) — trust the DB when higher.
  try {
    const agg = await db.chatUsage.aggregate({
      where: { provider, day: today(), success: true },
      _sum: { totalTokens: true },
      _count: { _all: true },
    });
    const dbTokens = agg._sum.totalTokens ?? 0;
    const dbReqs = agg._count._all ?? 0;
    if (dbReqs > day.requests) {
      day = { requests: dbReqs, tokens: dbTokens, startedAt: now };
      dayCounters.set(dk, day);
    }
  } catch {
    /* in-memory only */
  }

  const buffer = Math.max(0, Math.min(50, safetyBufferPct)) / 100;
  const effRpm = Math.floor(quotas.rpm * (1 - buffer));
  const effTpm = Math.floor(quotas.tpm * (1 - buffer));
  const effRpd = Math.floor(quotas.rpd * (1 - buffer));
  const effTpd = Math.floor(quotas.tpd * (1 - buffer));

  let blocked: string | undefined;
  if (minute.requests >= effRpm) blocked = "rpm";
  else if (minute.tokens + estimatedTokens > effTpm) blocked = "tpm";
  else if (day.requests >= effRpd) blocked = "rpd";
  else if (day.tokens + estimatedTokens > effTpd) blocked = "tpd";

  // Provider-observed headers take priority (actual account limits).
  const obs = observedRemaining(provider);
  if (!blocked && obs) {
    if (obs.remainingRequests !== undefined && obs.remainingRequests <= 1) blocked = "provider_remaining_requests";
    if (obs.remainingTokens !== undefined && obs.remainingTokens < estimatedTokens + 64) {
      blocked = "provider_remaining_tokens";
    }
  }

  return {
    ok: !blocked,
    reason: blocked,
    snapshot: {
      provider,
      minute: { requests: minute.requests, tokens: minute.tokens },
      day: { requests: day.requests, tokens: day.tokens },
      limits: quotas,
      blocked: Boolean(blocked),
      blockedReason: blocked,
    },
  };
}

/** Snapshot all providers (for the admin dashboard). */
export async function quotaSnapshots(
  quotas: { groq: ProviderQuotas; gemini: ProviderQuotas },
  safetyBufferPct: number
): Promise<QuotaSnapshot[]> {
  const out: QuotaSnapshot[] = [];
  for (const p of ["groq", "gemini"] as ProviderName[]) {
    const r = await canUseProvider(p, 0, quotas[p], safetyBufferPct);
    out.push(r.snapshot);
  }
  return out;
}

/** Daily quota exhaustion (e.g. after a provider 429) — persist a marker so we stop hammering. */
export async function markDailyExhausted(provider: ProviderName): Promise<void> {
  const k = key(provider, today());
  const now = Date.now();
  const c = dayCounters.get(k);
  if (c) {
    c.requests = Math.max(c.requests, 1_000_000);
  } else {
    dayCounters.set(k, { requests: 1_000_000, tokens: 1_000_000, startedAt: now });
  }
}
