/**
 * Groq provider adapter — OpenAI-compatible chat completions API.
 * Server-side only; the API key never leaves this module's caller scope.
 * One call per invocation: retries/failover are decided by the gateway.
 */

import type { ChatTurn, ProviderCallResult } from "../types";

export interface GroqCallParams {
  apiKey: string;
  baseUrl: string; // e.g. https://api.groq.com/openai/v1
  model: string;
  systemPrompt: string;
  summary: string;
  history: ChatTurn[];
  question: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

function classifyStatus(status: number): ProviderCallResult["errorKind"] {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate";
  if (status >= 500) return "transient";
  return "invalid";
}

export async function callGroq(params: GroqCallParams): Promise<ProviderCallResult> {
  const started = Date.now();
  const { apiKey, baseUrl, model, systemPrompt, summary, history, question } = params;

  // Stable prompt first (provider-side caching friendly), then dynamic context.
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: systemPrompt },
  ];
  if (summary) {
    messages.push({
      role: "system",
      content: `Conversation so far (summary): ${summary}`,
    });
  }
  for (const t of history) messages.push({ role: t.role, content: t.content });
  messages.push({ role: "user", content: question });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const res = await fetch(`${params.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        max_completion_tokens: params.maxOutputTokens,
        temperature: 0.6,
        stream: false,
      }),
      signal: controller.signal,
      cache: "no-store",
    });

    if (!res.ok) {
      return {
        ok: false,
        errorKind: classifyStatus(res.status),
        errorCode: `http_${res.status}`,
        httpStatus: res.status,
        latencyMs: Date.now() - started,
      };
    }

    // Capture rate-limit headers when available (account-level truth).
    const num = (h: string | null): number | undefined => {
      if (!h) return undefined;
      const n = Number(h);
      return Number.isFinite(n) ? n : undefined;
    };
    const rateHeaders = {
      remainingRequests: num(res.headers.get("x-ratelimit-remaining-requests")),
      remainingTokens: num(res.headers.get("x-ratelimit-remaining-tokens")),
      resetRequestsMs: num(res.headers.get("x-ratelimit-reset-requests")),
      resetTokensMs: num(res.headers.get("x-ratelimit-reset-tokens")),
    };
    const hasAny =
      Object.values(rateHeaders).some((v) => v !== undefined);

    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
      error?: { message?: string };
    } | null;

    const text = json?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      return {
        ok: false,
        errorKind: "invalid",
        errorCode: "empty_response",
        httpStatus: res.status,
        latencyMs: Date.now() - started,
      };
    }

    return {
      ok: true,
      text,
      usage: {
        promptTokens: json?.usage?.prompt_tokens,
        completionTokens: json?.usage?.completion_tokens,
        totalTokens: json?.usage?.total_tokens,
        estimated: !json?.usage,
      },
      rateHeaders: hasAny ? rateHeaders : undefined,
      latencyMs: Date.now() - started,
    };
  } catch (e) {
    const aborted = e instanceof Error && e.name === "AbortError";
    return {
      ok: false,
      errorKind: aborted ? "transient" : "network",
      errorCode: aborted ? "timeout" : "network_error",
      latencyMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
  }
}
