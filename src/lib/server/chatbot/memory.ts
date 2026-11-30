/**
 * Oskie conversation memory — DB-backed, visitor-isolated conversations
 * with a rolling summary and a sliding message window. Never stores
 * secrets (scrubbed) or raw visitor identifiers (hashed).
 */

import { db } from "@/lib/db";
import { scrubSecrets } from "./security";
import type { ChatTurn, GroundingSource, Locale } from "./types";

export interface ConversationState {
  id: string;
  locale: Locale;
  summary: string;
  status: string;
}

export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  engine: string;
  model: string | null;
  sources: GroundingSource[];
  createdAt: Date;
}

/* ---------------- sentence utilities ---------------- */

export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?…])\s+(?=[A-ZÀ-Ý0-9«"'(])/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 8);
}

/**
 * Rolling two-sentence summary: compress the previous summary + recent
 * messages into the first informative sentence and the latest topic
 * sentence — extractive, zero API tokens.
 */
export function rollSummary(
  previousSummary: string,
  turns: ChatTurn[],
  maxSentences: number
): string {
  const combined = `${previousSummary} ${turns
    .map((t) => (t.role === "user" ? `Visitor asked: ${t.content}` : `Assistant: ${t.content}`))
    .join(" ")}`;
  const sentences = splitSentences(combined);
  if (sentences.length === 0) return previousSummary;
  // first sentence keeps the origin; last sentences keep the current topic
  const picked = [sentences[0], ...sentences.slice(-(maxSentences - 1))]
    .filter((s, i, arr) => arr.indexOf(s) === i)
    .slice(0, maxSentences);
  return picked.join(" ").slice(0, 420);
}

/* ---------------- conversation lifecycle ---------------- */

/** Load the active conversation for this visitor, or create one. TTL-expired conversations are closed. */
export async function getOrCreateConversation(
  visitorKey: string,
  conversationId: string | null,
  locale: Locale,
  ttlHours: number
): Promise<ConversationState> {
  if (conversationId) {
    const existing = await db.chatConversation.findUnique({
      where: { id: conversationId },
    });
    // Isolation: only the conversation owner may continue it.
    if (existing && existing.visitorKey === visitorKey) {
      const expired =
        Date.now() - existing.lastAt.getTime() > ttlHours * 3600_000;
      if (existing.status === "active" && !expired) {
        return {
          id: existing.id,
          locale: existing.locale === "fr" ? "fr" : "en",
          summary: existing.summary,
          status: existing.status,
        };
      }
      // Expired → close it; a fresh conversation starts below.
      if (existing.status === "active") {
        await db.chatConversation.update({
          where: { id: existing.id },
          data: { status: "closed" },
        });
      }
    }
  }

  // Reuse this visitor's still-active conversation when the client lost the id.
  const active = await db.chatConversation.findFirst({
    where: { visitorKey, status: "active" },
    orderBy: { lastAt: "desc" },
  });
  if (active && Date.now() - active.lastAt.getTime() <= ttlHours * 3600_000) {
    return {
      id: active.id,
      locale: active.locale === "fr" ? "fr" : "en",
      summary: active.summary,
      status: active.status,
    };
  }
  if (active) {
    await db.chatConversation.update({
      where: { id: active.id },
      data: { status: "closed" },
    });
  }

  const created = await db.chatConversation.create({
    data: { visitorKey, locale, status: "active" },
  });
  return { id: created.id, locale, summary: "", status: "active" };
}

/** Mark a conversation closed (visitor reset). */
export async function closeConversation(
  visitorKey: string,
  conversationId: string
): Promise<boolean> {
  const existing = await db.chatConversation.findUnique({
    where: { id: conversationId },
  });
  if (!existing || existing.visitorKey !== visitorKey) return false;
  await db.chatConversation.update({
    where: { id: conversationId },
    data: { status: "closed" },
  });
  return true;
}

/** Recent messages (sliding window input). */
export async function recentMessages(
  conversationId: string,
  window: number
): Promise<StoredMessage[]> {
  const rows = await db.chatMessage.findMany({
    where: { conversationId },
    orderBy: { createdAt: "desc" },
    take: window,
  });
  return rows
    .map((r) => {
      let sources: GroundingSource[] = [];
      try {
        const parsed = JSON.parse(r.sources);
        if (Array.isArray(parsed)) {
          sources = parsed.filter(
            (s): s is GroundingSource =>
              s && typeof s.title === "string" && typeof s.href === "string"
          );
        }
      } catch {
        /* keep empty */
      }
      return {
        id: r.id,
        role: r.role === "assistant" ? "assistant" : "user",
        content: r.content,
        engine: r.engine,
        model: r.model,
        sources,
        createdAt: r.createdAt,
      } satisfies StoredMessage;
    })
    .reverse();
}

/** Append the user + assistant turn, refresh the rolling summary, bump counters. */
export async function appendExchange(
  conversationId: string,
  locale: Locale,
  userText: string,
  assistant: {
    content: string;
    engine: string;
    model?: string | null;
    sources: GroundingSource[];
    latencyMs: number;
  },
  historyTurns: ChatTurn[],
  summarySentences: number
): Promise<{ summary: string }> {

  // Persist the exchange (secrets scrubbed before storage).
  await db.chatMessage.createMany({
    data: [
      {
        conversationId,
        role: "user",
        content: scrubSecrets(userText).slice(0, 4000),
        engine: "local",
      },
      {
        conversationId,
        role: "assistant",
        content: scrubSecrets(assistant.content).slice(0, 6000),
        engine: assistant.engine,
        model: assistant.model ?? null,
        sources: JSON.stringify(assistant.sources),
        latencyMs: assistant.latencyMs,
      },
    ],
  });

  const priorTurns = await recentMessages(conversationId, 12);
  const turns: ChatTurn[] = priorTurns.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  const existing = await db.chatConversation.findUnique({
    where: { id: conversationId },
  });
  const newSummary = rollSummary(
    existing?.summary ?? "",
    turns.slice(-8),
    summarySentences
  );

  await db.chatConversation.update({
    where: { id: conversationId },
    data: {
      summary: newSummary,
      locale,
      messageCount: { increment: 2 },
      lastAt: new Date(),
    },
  });
  return { summary: newSummary };
}
