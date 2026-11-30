/**
 * Oskie hybrid AI chatbot — shared types.
 * Server-side only (imported exclusively from API routes).
 */

export type Locale = "en" | "fr";
export type EngineName = "local" | "groq" | "gemini" | "fallback";
export type ProviderName = "groq" | "gemini";

export interface GroundingSource {
  title: string;
  href: string;
}

export interface ProviderUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  estimated?: boolean; // true when the provider did not report usage
}

export type ProviderErrorKind =
  | "auth" // 401/403 — never retried
  | "rate" // 429 — quota-aware failover
  | "transient" // 5xx / timeout — backoff + retry
  | "invalid" // malformed / empty response
  | "network"; // DNS / connection failure

export interface ProviderCallResult {
  ok: boolean;
  text?: string;
  usage?: ProviderUsage;
  rateHeaders?: {
    remainingRequests?: number;
    remainingTokens?: number;
    resetRequestsMs?: number;
    resetTokensMs?: number;
  };
  errorKind?: ProviderErrorKind;
  errorCode?: string; // e.g. "http_429", "timeout", "empty_response"
  httpStatus?: number;
  latencyMs: number;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface LocalEngineResult {
  answer: string;
  intent: string;
  confidence: number; // 0..1
  sources: GroundingSource[];
}

export interface GatewayResult {
  answer: string;
  engine: EngineName;
  model?: string;
  sources: GroundingSource[];
  intent: string;
  locale: Locale;
  usage: ProviderUsage;
  error?: string;
}

export interface QuotaSnapshot {
  provider: ProviderName;
  minute: { requests: number; tokens: number };
  day: { requests: number; tokens: number };
  limits: { rpm: number; tpm: number; rpd: number; tpd: number };
  blocked: boolean;
  blockedReason?: string;
}
