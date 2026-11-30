/**
 * Oskie AI gateway — provider-independent orchestration.
 *
 * Routing sequence per request:
 *   1. sanitise + detect language + assess prompt injection
 *   2. load conversation memory (visitor-isolated)
 *   3. duplicate check (same conversation, short window)
 *   4. LOCAL intelligence engine (zero API tokens when confident)
 *   5. Groq — model fallback chain, circuit-breaker aware
 *   6. Gemini — secondary provider, circuit-breaker aware
 *   7. deterministic local fallback (always available)
 *
 * A circuit breaker (closed/open/half-open) per provider prevents retry
 * storms; exponential backoff with jitter paces in-provider retries on
 * transient errors only (auth/rate errors are never retried blindly).
 */

import {
  SYSTEM_PROMPT,
  getChatbotConfig,
  groqKey,
  geminiKey,
} from "./config";
import {
  sanitizeUserText,
  assessInjection,
  wrapUserContent,
  hashVisitorKey,
} from "./security";
import { ensureKbSeed, loadKb, searchCorpus, groundingBlock } from "./knowledge";
import { answerLocally, detectLanguage, detectIntent, corpusGuidance } from "./local-engine";
import {
  getOrCreateConversation,
  closeConversation,
  recentMessages,
  appendExchange,
} from "./memory";
import {
  buildOptimisedPrompt,
  findDuplicate,
  rememberAnswer,
  clearDedupeFor,
} from "./optimizer";
import {
  canUseProvider,
  recordUsage,
  recordLocalUsage,
  observeRateHeaders,
  markDailyExhausted,
} from "./quota";
import { callGroq } from "./providers/groq";
import { callGemini } from "./providers/gemini";
import type {
  EngineName,
  GatewayResult,
  GroundingSource,
  Locale,
  ProviderCallResult,
  ProviderName,
} from "./types";

/* ---------------- circuit breaker ---------------- */

interface BreakerState {
  consecutiveFailures: number;
  openedAt: number; // ms epoch; 0 = closed
  cooldownMs: number;
  state: "closed" | "open" | "half-open";
}

const breakers = new Map<ProviderName, BreakerState>();

function breakerFor(
  provider: ProviderName,
  opts: { failureThreshold: number; cooldownSec: number; maxCooldownSec: number }
): BreakerState {
  let b = breakers.get(provider);
  if (!b) {
    b = {
      consecutiveFailures: 0,
      openedAt: 0,
      cooldownMs: opts.cooldownSec * 1000,
      state: "closed",
    };
    breakers.set(provider, b);
  }
  return b;
}

/** null = request allowed; a number = retry-allowed-at (ms epoch). */
function breakerAllows(
  provider: ProviderName,
  opts: { failureThreshold: number; cooldownSec: number; maxCooldownSec: number }
): number | null {
  const b = breakerFor(provider, opts);
  const now = Date.now();
  if (b.state === "closed") return null;
  if (b.state === "open") {
    if (now - b.openedAt >= b.cooldownMs) {
      b.state = "half-open"; // single probe allowed
      return null;
    }
    return b.openedAt + b.cooldownMs;
  }
  return null; // half-open: probing
}

function breakerSuccess(
  provider: ProviderName,
  opts: { failureThreshold: number; cooldownSec: number; maxCooldownSec: number }
): void {
  const b = breakerFor(provider, opts);
  b.consecutiveFailures = 0;
  b.state = "closed";
  b.openedAt = 0;
  b.cooldownMs = opts.cooldownSec * 1000;
}

function breakerFailure(
  provider: ProviderName,
  opts: { failureThreshold: number; cooldownSec: number; maxCooldownSec: number }
): void {
  const b = breakerFor(provider, opts);
  b.consecutiveFailures++;
  if (b.consecutiveFailures >= opts.failureThreshold) {
    b.state = "open";
    b.openedAt = Date.now();
    b.cooldownMs = Math.min(b.cooldownMs * 2, opts.maxCooldownSec * 1000); // exponential, capped
  }
}

export function breakerStates() {
  const out: Record<string, { state: string; consecutiveFailures: number; openedAt: number; cooldownMs: number }> = {};
  for (const [p, b] of breakers) {
    out[p] = {
      state: b.state,
      consecutiveFailures: b.consecutiveFailures,
      openedAt: b.openedAt,
      cooldownMs: b.cooldownMs,
    };
  }
  return out;
}

/* ---------------- backoff with jitter ---------------- */

function backoffDelay(attempt: number, baseMs = 500, maxMs = 4000): number {
  const exp = Math.min(baseMs * 2 ** attempt, maxMs);
  return exp / 2 + Math.random() * (exp / 2); // full jitter in [exp/2, exp]
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/* ---------------- reset action ---------------- */

/**
 * Close a conversation (visitor-initiated reset). Returns true when the
 * conversation belonged to this visitor and was closed.
 */
export async function resetChat(
  visitorId: unknown,
  conversationId: unknown
): Promise<boolean> {
  if (
    typeof visitorId !== "string" ||
    !/^[a-zA-Z0-9_-]{8,64}$/.test(visitorId) ||
    typeof conversationId !== "string" ||
    conversationId.length < 10
  ) {
    return false;
  }
  const visitorKey = await hashVisitorKey(visitorId);
  clearDedupeFor(conversationId);
  return closeConversation(visitorKey, conversationId).catch(() => false);
}

/* ---------------- gateway ---------------- */

export interface ChatRequest {
  message: unknown; // raw client field
  localeRaw: unknown; // raw client field
  visitorId: unknown; // anonymous visitor id (client-generated)
  conversationId: unknown; // optional existing conversation
  reset: boolean; // start a new conversation
}

export async function runChat(req: ChatRequest): Promise<
  | { ok: true; result: GatewayResult; conversationId: string; duplicate: boolean }
  | { ok: false; error: "validation"; fields: Record<string, string> }
  | { ok: false; error: "rate_limited"; retryAfterSec: number }
  | { ok: false; error: "server_error" }
> {
  const config = await getChatbotConfig();
  await ensureKbSeed();

  const message = sanitizeUserText(req.message, config.limits.messageMaxChars);
  const locale: Locale = req.localeRaw === "fr" ? "fr" : "en";
  if (message.length < 2) {
    return { ok: false, error: "validation", fields: { message: "too_short" } };
  }

  // Visitor isolation.
  const visitorId = typeof req.visitorId === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(req.visitorId)
    ? req.visitorId
    : null;
  if (!visitorId) {
    return { ok: false, error: "validation", fields: { visitorId: "invalid" } };
  }
  const visitorKey = await hashVisitorKey(visitorId);
  const prevConversationId =
    typeof req.conversationId === "string" && req.conversationId.length >= 10 && req.conversationId.length <= 64
      ? req.conversationId
      : null;

  // Conversation lifecycle.
  if (req.reset && prevConversationId) {
    await closeConversation(visitorKey, prevConversationId).catch(() => false);
    clearDedupeFor(prevConversationId);
  }
  const conversation = await getOrCreateConversation(
    visitorKey,
    req.reset ? null : prevConversationId,
    locale,
    config.limits.conversationTtlHours
  ).catch((e) => { console.error("[chatbot] getOrCreateConversation failed:", e); return null; });
  if (!conversation) return { ok: false, error: "server_error" };

  // Detected language: message first, then conversation, then client hint.
  const detected = detectLanguage(message, conversation.locale || locale);

  const started = Date.now();

  // Duplicate check — same conversation only.
  const dup = findDuplicate(
    conversation.id,
    message,
    config.limits.dedupeWindowSec
  );
  if (dup) {
    let sources: GroundingSource[] = [];
    try {
      const parsed = JSON.parse(dup.sources);
      if (Array.isArray(parsed)) sources = parsed;
    } catch { /* ignore */ }
    return {
      ok: true,
      duplicate: true,
      conversationId: conversation.id,
      result: {
        answer: dup.answer,
        engine: dup.engine === "groq" || dup.engine === "gemini" || dup.engine === "fallback" ? dup.engine : "local",
        sources,
        intent: "duplicate",
        locale: detected,
        usage: {},
      },
    };
  }

  // Local intelligence engine — the first processing layer.
  const kb = await loadKb();
  const prior = await recentMessages(conversation.id, 1).catch(() => []);
  const previousAssistant = prior.find((m) => m.role === "assistant")?.content;

  const local = await answerLocally(
    { message, locale: detected, kb, previousAssistant },
    config.limits.localConfidenceThreshold
  ).catch(() => null);

  if (local) {
    await recordLocalUsage({ engine: "local", intent: local.intent, latencyMs: Date.now() - started })
      .catch(() => undefined);
    rememberAnswer({
      conversationId: conversation.id,
      question: message,
      answer: local.answer,
      sources: JSON.stringify(local.sources),
      engine: "local",
    });
    await appendExchange(
      conversation.id,
      detected,
      message,
      {
        content: local.answer,
        engine: "local",
        sources: local.sources,
        latencyMs: Date.now() - started,
      },
      [],
      config.limits.summarySentences
    ).catch(() => undefined);

    return {
      ok: true,
      duplicate: false,
      conversationId: conversation.id,
      result: {
        answer: local.answer,
        engine: "local",
        sources: local.sources,
        intent: local.intent,
        locale: detected,
        usage: {},
      },
    };
  }

  /* ------- AI providers (local confidence insufficient) ------- */

  // Grounding for the provider call.
  const corpus = searchCorpus(message);
  const grounding = groundingBlock(corpus);
  const sources: GroundingSource[] = corpus.slice(0, 3).map((h) => ({
    title: h.title,
    href: h.href,
  }));

  const history = await recentMessages(
    conversation.id,
    config.limits.historyWindow
  ).catch(() => []);
  const historyTurns = history.map((m) => ({ role: m.role, content: m.content }));

  const systemPrompt = [
    SYSTEM_PROMPT,
    config.extraInstructions ? `\n${config.extraInstructions}` : "",
  ].join("");

  const prompt = buildOptimisedPrompt({
    systemPrompt,
    grounding,
    summary: conversation.summary,
    history: historyTurns,
    question: wrapUserContent(message, ""),
    inputTokenBudget: config.limits.inputTokenBudget,
  });

  const intent = detectIntent(message);

  type ProviderOutcome = {
    engine: "groq" | "gemini";
    model: string;
    result: ProviderCallResult;
  };

  const outcomes: ProviderOutcome[] = [];
  const cbOpts = config.circuitBreaker;

  async function attemptProvider(provider: ProviderName): Promise<ProviderOutcome | null> {
    const allowed = breakerAllows(provider, cbOpts);
    if (allowed !== null) return null; // breaker open

    const enabled =
      provider === "groq" ? config.providers.groq.enabled : config.providers.gemini.enabled;
    const apiKey = provider === "groq" ? groqKey() : geminiKey();
    if (!enabled || !apiKey) return null;

    const admission = await canUseProvider(
      provider,
      prompt.estimatedInputTokens + config.limits.outputMaxTokens,
      config.quotas[provider],
      config.quotas.safetyBufferPct
    );
    if (!admission.ok) {
      if (admission.reason === "rpd" || admission.reason === "tpd") {
        await markDailyExhausted(provider).catch(() => undefined);
      }
      return null;
    }

    let last: ProviderCallResult | null = null;

    if (provider === "groq") {
      // Model fallback chain — try each configured model once, plus at most
      // `maxRetries` in-provider retries on transient errors with backoff.
      for (const model of config.providers.groq.models) {
        let attempt = 0;
        // quota admission per model family (account-level TPM/TPD shared)
        const modelAdmission = await canUseProvider(
          provider,
          prompt.estimatedInputTokens + config.limits.outputMaxTokens,
          config.quotas[provider],
          config.quotas.safetyBufferPct
        );
        if (!modelAdmission.ok) break;

        while (attempt <= config.providers.groq.maxRetries) {
          const result = await callGroq({
            apiKey,
            baseUrl: config.providers.groq.baseUrl,
            model,
            systemPrompt: prompt.systemPrompt,
            summary: prompt.summary,
            history: prompt.history,
            question: prompt.currentQuestion,
            maxOutputTokens: config.limits.outputMaxTokens,
            timeoutMs: config.providers.groq.timeoutMs,
          });
          observeRateHeaders("groq", result.rateHeaders);

          if (result.ok) {
            await recordUsage({
              provider: "groq",
              model,
              intent,
              usage: result.usage,
              estimatedInputTokens: prompt.estimatedInputTokens,
              success: true,
              latencyMs: result.latencyMs,
            }).catch(() => undefined);
            breakerSuccess("groq", cbOpts);
            return { engine: "groq", model, result };
          }

          await recordUsage({
            provider: "groq",
            model,
            intent,
            usage: result.usage,
            estimatedInputTokens: prompt.estimatedInputTokens,
            success: false,
            errorCode: result.errorCode,
            latencyMs: result.latencyMs,
          }).catch(() => undefined);

          // Hard errors: never retry within the provider.
          if (result.errorKind === "auth") {
            breakerFailure("groq", cbOpts); // bad key — stop hammering
            return { engine: "groq", model, result };
          }
          if (result.errorKind === "rate") {
            await markDailyExhausted("groq").catch(() => undefined);
            breakerFailure("groq", cbOpts);
            return { engine: "groq", model, result }; // switch provider
          }

          last = result;
          attempt++;
          if (attempt <= config.providers.groq.maxRetries) {
            await sleep(backoffDelay(attempt));
          }
        }
        // transient/invalid on this model → try the next model in the chain
      }
      if (last) {
        breakerFailure("groq", cbOpts);
        return { engine: "groq", model: config.providers.groq.models[0], result: last };
      }
      return null;
    }

    // Gemini secondary
    let attempt = 0;
    while (attempt <= config.providers.gemini.maxRetries) {
      const result = await callGemini({
        apiKey,
        baseUrl: config.providers.gemini.baseUrl,
        model: config.providers.gemini.model,
        systemPrompt: prompt.systemPrompt,
        summary: prompt.summary,
        history: prompt.history,
        question: prompt.currentQuestion,
        maxOutputTokens: config.limits.outputMaxTokens,
        timeoutMs: config.providers.gemini.timeoutMs,
      });

      if (result.ok) {
        await recordUsage({
          provider: "gemini",
          model: config.providers.gemini.model,
          intent,
          usage: result.usage,
          estimatedInputTokens: prompt.estimatedInputTokens,
          success: true,
          latencyMs: result.latencyMs,
        }).catch(() => undefined);
        breakerSuccess("gemini", cbOpts);
        return { engine: "gemini", model: config.providers.gemini.model, result };
      }

      await recordUsage({
        provider: "gemini",
        model: config.providers.gemini.model,
        intent,
        usage: result.usage,
        estimatedInputTokens: prompt.estimatedInputTokens,
        success: false,
        errorCode: result.errorCode,
        latencyMs: result.latencyMs,
      }).catch(() => undefined);

      if (result.errorKind === "auth" || result.errorKind === "rate") {
        breakerFailure("gemini", cbOpts);
        return { engine: "gemini", model: config.providers.gemini.model, result };
      }

      last = result;
      attempt++;
      if (attempt <= config.providers.gemini.maxRetries) {
        await sleep(backoffDelay(attempt));
      }
    }
    if (last) {
      breakerFailure("gemini", cbOpts);
      return { engine: "gemini", model: config.providers.gemini.model, result: last };
    }
    return null;
  }

  const groqOutcome = await attemptProvider("groq");
  let success = groqOutcome?.result.ok ? groqOutcome : null;
  if (!success) {
    if (groqOutcome) outcomes.push(groqOutcome);
    const geminiOutcome = await attemptProvider("gemini");
    if (geminiOutcome?.result.ok) success = geminiOutcome;
    else if (geminiOutcome) outcomes.push(geminiOutcome);
  }

  /* ------- response assembly ------- */

  let answer: string;
  let engine: EngineName = "fallback";

  if (success) {
    answer = success.result.text ?? "";
    engine = success.engine;
  } else {
    // All providers unavailable → deterministic local fallback.
    answer = corpusGuidance(detected, corpus[0]);
    engine = "fallback";
  }

  const latencyMs = Date.now() - started;

  rememberAnswer({
    conversationId: conversation.id,
    question: message,
    answer,
    sources: JSON.stringify(sources),
    engine,
  });

  const model = engine === "fallback" ? null : engine === "groq" || engine === "gemini" ? success?.model : null;

  await appendExchange(
    conversation.id,
    detected,
    message,
    {
      content: answer,
      engine,
      model,
      sources,
      latencyMs,
    },
    historyTurns,
    config.limits.summarySentences
  ).catch(() => undefined);

  if (engine === "fallback") {
    await recordLocalUsage({ engine: "fallback", intent, latencyMs }).catch(() => undefined);
  }

  return {
    ok: true,
    duplicate: false,
    conversationId: conversation.id,
    result: {
      answer,
      engine,
      model: model ?? undefined,
      sources,
      intent,
      locale: detected,
      usage: success?.result.usage ?? {},
      error: success ? undefined : outcomes.map((o) => `${o.engine}:${o.result.errorCode}`).join(",") || "all_providers_unavailable",
    },
  };
}
