/**
 * Oskie token optimisation middleware — input budget with graceful
 * context reduction, output caps and short-window request deduplication
 * (same conversation only). Token counts are estimates (~4 chars/token)
 * until the provider reports measured usage.
 */

import type { ChatTurn } from "./types";

const CHARS_PER_TOKEN = 4;

/** Rough token estimate — used for budgeting only, clearly flagged as estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export interface OptimisedPrompt {
  systemPrompt: string; // stable prefix
  history: ChatTurn[]; // sliding-window messages that fit the budget
  summary: string; // rolling summary (may be trimmed to "")
  currentQuestion: string; // never truncated
  estimatedInputTokens: number;
  reduced: boolean; // true when context had to be dropped
}

/**
 * Assemble the request inside the input token budget.
 * Priority (never dropped → first dropped): current question, system prompt,
 * grounding, recent history (oldest first), rolling summary.
 */
export function buildOptimisedPrompt(params: {
  systemPrompt: string;
  grounding: string;
  summary: string;
  history: ChatTurn[]; // already windowed (last N turns)
  question: string;
  inputTokenBudget: number;
}): OptimisedPrompt {
  const { systemPrompt, grounding, question, inputTokenBudget } = params;
  let { summary, history } = params;

  const questionTokens = estimateTokens(question);
  const systemTokens = estimateTokens(systemPrompt);
  const groundingTokens = estimateTokens(grounding);

  let budget = inputTokenBudget - questionTokens - systemTokens - groundingTokens - 16;

  // Fit history (most recent first, drop oldest when needed).
  let reduced = false;
  const kept: ChatTurn[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const t = estimateTokens(history[i].content);
    if (budget - t >= 0) {
      kept.unshift(history[i]);
      budget -= t;
    } else {
      reduced = true;
    }
  }
  history = kept;

  // Summary is optional context — drop it entirely if it doesn't fit.
  const summaryTokens = estimateTokens(summary);
  if (summaryTokens > 0 && budget - summaryTokens < 0) {
    summary = "";
    reduced = true;
  }

  const estimatedInputTokens =
    systemTokens + groundingTokens + estimateTokens(summary) +
    history.reduce((a, t) => a + estimateTokens(t.content), 0) + questionTokens;

  return {
    systemPrompt,
    history,
    summary,
    currentQuestion: question,
    estimatedInputTokens,
    reduced,
  };
}

/* ---------------- request deduplication (same conversation only) ---------------- */

interface DedupeRecord {
  conversationId: string;
  normalized: string;
  answer: string;
  sources: string;
  engine: string;
  at: number;
}

const dedupeRecords = new Map<string, DedupeRecord>();
let lastDedupeSweep = Date.now();

function sweepDedupe(now: number) {
  if (now - lastDedupeSweep < 60_000) return;
  lastDedupeSweep = now;
  for (const [k, r] of dedupeRecords) {
    if (now - r.at > 120_000) dedupeRecords.delete(k);
  }
}

function normaliseQuestion(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9à-ÿ\s]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Identical repeated question inside the SAME conversation within the
 * dedupe window returns the cached answer (no provider call). Never
 * shared across conversations or visitors.
 */
export function findDuplicate(
  conversationId: string,
  question: string,
  windowSec: number
): DedupeRecord | null {
  sweepDedupe(Date.now());
  const nq = normaliseQuestion(question);
  if (nq.length < 2) return null;
  const rec = dedupeRecords.get(`${conversationId}:${nq}`);
  if (!rec) return null;
  if (Date.now() - rec.at > windowSec * 1000) {
    dedupeRecords.delete(`${conversationId}:${nq}`);
    return null;
  }
  return rec;
}

export function rememberAnswer(rec: {
  conversationId: string;
  question: string;
  answer: string;
  sources: string;
  engine: string;
}): void {
  const nq = normaliseQuestion(rec.question);
  if (nq.length < 2) return;
  if (dedupeRecords.size > 500) dedupeRecords.clear();
  dedupeRecords.set(`${rec.conversationId}:${nq}`, {
    conversationId: rec.conversationId,
    normalized: nq,
    answer: rec.answer,
    sources: rec.sources,
    engine: rec.engine,
    at: Date.now(),
  });
}

export function clearDedupeFor(conversationId: string): void {
  for (const k of dedupeRecords.keys()) {
    if (k.startsWith(`${conversationId}:`)) dedupeRecords.delete(k);
  }
}
