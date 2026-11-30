/**
 * Oskie chatbot analytics — usage statistics, provider health and recent
 * error events for the administration dashboard.
 */

import { db } from "@/lib/db";
import { breakerStates } from "./gateway";
import { providerSecretStatus } from "./config";
import { quotaSnapshots } from "./quota";
import { getChatbotConfig } from "./config";
import type { QuotaSnapshot } from "./types";

export interface ChatbotStats {
  totals: {
    messages: number; // ChatMessage rows / 2 approx exchanges
    conversations: number;
    activeConversations24h: number;
  };
  engines: Array<{ engine: string; count: number }>; // local vs groq vs gemini vs fallback
  providers: Array<{
    provider: string;
    requests: number;
    successes: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens: number;
    avgLatencyMs: number;
    failureRate: number;
  }>;
  models: Array<{ model: string; requests: number; totalTokens: number; avgLatencyMs: number }>;
  intents: Array<{ intent: string; count: number }>;
  dailyTokens: Array<{ day: string; promptTokens: number; completionTokens: number; totalTokens: number }>;
  recentErrors: Array<{
    provider: string;
    model: string;
    errorCode: string | null;
    latencyMs: number;
    createdAt: string;
  }>;
  health: {
    breakers: Record<string, { state: string; consecutiveFailures: number; openedAt: number; cooldownMs: number }>;
    secrets: { groq: boolean; gemini: boolean }; // masked status only
    quotas: QuotaSnapshot[];
  };
}

export async function getChatbotStats(): Promise<ChatbotStats> {
  const config = await getChatbotConfig();
  const dayAgo = new Date(Date.now() - 86_400_000);

  const [
    msgCount,
    convCount,
    convActive,
    engineRows,
    usageRows,
    modelRows,
    intentRows,
    dailyRows,
    errorRows,
  ] = await Promise.all([
    db.chatMessage.count(),
    db.chatConversation.count(),
    db.chatConversation.count({ where: { status: "active", lastAt: { gte: dayAgo } } }),
    db.chatMessage.groupBy({ by: ["engine"], _count: { _all: true } }),
    db.chatUsage.groupBy({
      by: ["provider"],
      _count: { _all: true },
      _sum: {
        promptTokens: true,
        completionTokens: true,
        totalTokens: true,
        cachedTokens: true,
      },
      _avg: { latencyMs: true },
    }),
    db.chatUsage.groupBy({
      by: ["model"],
      where: { model: { not: "" } },
      _count: { _all: true },
      _sum: { totalTokens: true },
      _avg: { latencyMs: true },
    }),
    db.chatUsage.groupBy({ by: ["intent"], _count: { _all: true } }),
    db.chatUsage.groupBy({
      by: ["day"],
      _sum: {
        promptTokens: true,
        completionTokens: true,
        totalTokens: true,
      },
      orderBy: { day: "desc" },
      take: 14,
    }),
    db.chatUsage.findMany({
      where: { success: false },
      orderBy: { createdAt: "desc" },
      take: 25,
      select: {
        provider: true,
        model: true,
        errorCode: true,
        latencyMs: true,
        createdAt: true,
      },
    }),
  ]);

  // Count successes/failures per provider via targeted groupBys (groupBy
  // cannot mix two dimensions in one pass cleanly).
  const [successRows, failureRows] = await Promise.all([
    db.chatUsage.groupBy({
      by: ["provider"],
      where: { success: true },
      _count: { _all: true },
    }),
    db.chatUsage.groupBy({
      by: ["provider"],
      where: { success: false },
      _count: { _all: true },
    }),
  ]);

  const providers = usageRows.map((u) => {
    const successes = successRows.find((s) => s.provider === u.provider)?._count._all ?? 0;
    const failures = failureRows.find((f) => f.provider === u.provider)?._count._all ?? 0;
    const requests = successes + failures;
    return {
      provider: u.provider,
      requests,
      successes,
      failures,
      promptTokens: u._sum.promptTokens ?? 0,
      completionTokens: u._sum.completionTokens ?? 0,
      totalTokens: u._sum.totalTokens ?? 0,
      cachedTokens: u._sum.cachedTokens ?? 0,
      avgLatencyMs: Math.round(u._avg.latencyMs ?? 0),
      failureRate: requests > 0 ? failures / requests : 0,
    };
  });

  const quotas = await quotaSnapshots(config.quotas, config.quotas.safetyBufferPct);

  return {
    totals: {
      messages: msgCount,
      conversations: convCount,
      activeConversations24h: convActive,
    },
    engines: engineRows.map((e) => ({
      engine: e.engine,
      count: e._count._all,
    })),
    providers,
    models: modelRows.map((m) => ({
      model: m.model,
      requests: m._count._all,
      totalTokens: m._sum.totalTokens ?? 0,
      avgLatencyMs: Math.round(m._avg.latencyMs ?? 0),
    })),
    intents: intentRows
      .map((i) => ({ intent: i.intent || "unknown", count: i._count._all }))
      .sort((a, b) => b.count - a.count),
    dailyTokens: dailyRows.map((d) => ({
      day: d.day,
      promptTokens: d._sum.promptTokens ?? 0,
      completionTokens: d._sum.completionTokens ?? 0,
      totalTokens: d._sum.totalTokens ?? 0,
    })),
    recentErrors: errorRows.map((e) => ({
      provider: e.provider,
      model: e.model,
      errorCode: e.errorCode,
      latencyMs: e.latencyMs,
      createdAt: e.createdAt.toISOString(),
    })),
    health: {
      breakers: breakerStates(),
      secrets: providerSecretStatus(),
      quotas,
    },
  };
}
