import { NextRequest, NextResponse } from "next/server";
import { currentSession } from "@/lib/server/admin-auth";
import { db } from "@/lib/db";
import { cleanText } from "@/lib/server/api-helpers";
import {
  getChatbotConfig,
  saveChatbotConfig,
  providerSecretStatus,
} from "@/lib/server/chatbot/config";
import { getChatbotStats } from "@/lib/server/chatbot/analytics";
import { ensureKbSeed } from "@/lib/server/chatbot/knowledge";

/**
 * GET  /api/admin/chatbot — chatbot usage stats, provider health, config and KB.
 * PUT  /api/admin/chatbot — update the chatbot configuration (validated whitelist).
 * POST /api/admin/chatbot — knowledge-base CRUD + conversation retention.
 *
 * Session-guarded; API keys are never returned (masked status only).
 */

const ALLOWED_INTENTS = new Set([
  "greeting", "thanks", "about", "mission", "services", "sessions",
  "limitations", "contact", "nav", "faq", "custom",
]);

export async function GET(req: NextRequest) {
  const session = await currentSession(req);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  try {
    await ensureKbSeed();
    const [stats, config, kb] = await Promise.all([
      getChatbotStats(),
      getChatbotConfig(),
      db.chatbotKnowledge.findMany({
        orderBy: [{ locale: "asc" }, { intent: "asc" }, { priority: "desc" }],
      }),
    ]);

    return NextResponse.json(
      {
        stats,
        config: {
          ...config,
          // Masked secret status — the keys themselves never leave the server env.
          secretStatus: providerSecretStatus(),
        },
        knowledge: kb.map((k) => ({
          id: k.id,
          slug: k.slug,
          intent: k.intent,
          locale: k.locale,
          triggers: JSON.parse(k.triggers || "[]"),
          answer: k.answer,
          enabled: k.enabled,
          priority: k.priority,
          hits: k.hits,
          updatedAt: k.updatedAt.toISOString(),
        })),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error("[api/admin/chatbot GET]", e);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const session = await currentSession(req);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "validation" }, { status: 400 });
    }
    const p = body as Record<string, unknown>;
    const patch: Record<string, unknown> = {};

    /* ---------- providers ---------- */
    if (typeof p.providers === "object" && p.providers !== null) {
      const pr = p.providers as Record<string, unknown>;
      const providers: Record<string, unknown> = {};

      if (typeof pr.groq === "object" && pr.groq !== null) {
        const g = pr.groq as Record<string, unknown>;
        providers.groq = {
          ...(typeof g.enabled === "boolean" ? { enabled: g.enabled } : {}),
          ...(typeof g.baseUrl === "string" && /^https:\/\//.test(g.baseUrl) && g.baseUrl.length < 200
            ? { baseUrl: g.baseUrl }
            : {}),
          ...(Array.isArray(g.models) &&
          g.models.length > 0 &&
          g.models.length <= 6 &&
          g.models.every((m) => typeof m === "string" && m.length > 0 && m.length < 100)
            ? { models: g.models }
            : {}),
          ...(typeof g.timeoutMs === "number" && g.timeoutMs >= 5000 && g.timeoutMs <= 60000
            ? { timeoutMs: Math.round(g.timeoutMs) }
            : {}),
          ...(typeof g.maxRetries === "number" && g.maxRetries >= 0 && g.maxRetries <= 3
            ? { maxRetries: Math.round(g.maxRetries) }
            : {}),
        };
      }

      if (typeof pr.gemini === "object" && pr.gemini !== null) {
        const gm = pr.gemini as Record<string, unknown>;
        providers.gemini = {
          ...(typeof gm.enabled === "boolean" ? { enabled: gm.enabled } : {}),
          ...(typeof gm.baseUrl === "string" && /^https:\/\//.test(gm.baseUrl) && gm.baseUrl.length < 200
            ? { baseUrl: gm.baseUrl }
            : {}),
          ...(typeof gm.model === "string" && gm.model.length > 0 && gm.model.length < 100
            ? { model: gm.model }
            : {}),
          ...(typeof gm.timeoutMs === "number" && gm.timeoutMs >= 5000 && gm.timeoutMs <= 60000
            ? { timeoutMs: Math.round(gm.timeoutMs) }
            : {}),
          ...(typeof gm.maxRetries === "number" && gm.maxRetries >= 0 && gm.maxRetries <= 3
            ? { maxRetries: Math.round(gm.maxRetries) }
            : {}),
        };
      }

      if (Object.keys(providers).length > 0) patch.providers = providers;
    }

    /* ---------- limits ---------- */
    if (typeof p.limits === "object" && p.limits !== null) {
      const l = p.limits as Record<string, unknown>;
      const limits: Record<string, unknown> = {};
      if (typeof l.inputTokenBudget === "number" && l.inputTokenBudget >= 1000 && l.inputTokenBudget <= 16000)
        limits.inputTokenBudget = Math.round(l.inputTokenBudget);
      if (typeof l.outputMaxTokens === "number" && l.outputMaxTokens >= 128 && l.outputMaxTokens <= 2000)
        limits.outputMaxTokens = Math.round(l.outputMaxTokens);
      if (typeof l.historyWindow === "number" && l.historyWindow >= 2 && l.historyWindow <= 12)
        limits.historyWindow = Math.round(l.historyWindow);
      if (typeof l.summarySentences === "number" && l.summarySentences >= 1 && l.summarySentences <= 4)
        limits.summarySentences = Math.round(l.summarySentences);
      if (typeof l.localConfidenceThreshold === "number" && l.localConfidenceThreshold >= 0.3 && l.localConfidenceThreshold <= 0.95)
        limits.localConfidenceThreshold = l.localConfidenceThreshold;
      if (typeof l.conversationTtlHours === "number" && l.conversationTtlHours >= 1 && l.conversationTtlHours <= 168)
        limits.conversationTtlHours = Math.round(l.conversationTtlHours);
      if (typeof l.messageMaxChars === "number" && l.messageMaxChars >= 200 && l.messageMaxChars <= 4000)
        limits.messageMaxChars = Math.round(l.messageMaxChars);
      if (typeof l.dedupeWindowSec === "number" && l.dedupeWindowSec >= 0 && l.dedupeWindowSec <= 300)
        limits.dedupeWindowSec = Math.round(l.dedupeWindowSec);
      if (Object.keys(limits).length > 0) patch.limits = limits;
    }

    /* ---------- quotas ---------- */
    if (typeof p.quotas === "object" && p.quotas !== null) {
      const q = p.quotas as Record<string, unknown>;
      const quotas: Record<string, unknown> = {};
      const readQuota = (v: unknown): Record<string, number> | null => {
        if (typeof v !== "object" || v === null) return null;
        const o = v as Record<string, unknown>;
        const out: Record<string, number> = {};
        for (const k of ["rpm", "tpm", "rpd", "tpd"] as const) {
          if (typeof o[k] === "number" && (o[k] as number) >= 1 && (o[k] as number) <= 10_000_000) {
            out[k] = Math.round(o[k] as number);
          }
        }
        return Object.keys(out).length === 4 ? out : null;
      };
      const gq = readQuota(q.groq);
      if (gq) quotas.groq = gq;
      const mq = readQuota(q.gemini);
      if (mq) quotas.gemini = mq;
      if (typeof q.safetyBufferPct === "number" && q.safetyBufferPct >= 0 && q.safetyBufferPct <= 50)
        quotas.safetyBufferPct = Math.round(q.safetyBufferPct);
      if (Object.keys(quotas).length > 0) patch.quotas = quotas;
    }

    /* ---------- approved extra instructions ---------- */
    if (typeof p.extraInstructions === "string" && p.extraInstructions.length <= 800) {
      patch.extraInstructions = cleanText(p.extraInstructions, 800);
    }

    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: "validation", fields: { config: "no_valid_fields" } }, { status: 400 });
    }

    const merged = await saveChatbotConfig(patch);
    return NextResponse.json({
      config: { ...merged, secretStatus: providerSecretStatus() },
    });
  } catch (e) {
    console.error("[api/admin/chatbot PUT]", e);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const session = await currentSession(req);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "validation" }, { status: 400 });
    }
    const p = body as Record<string, unknown>;
    const action = typeof p.action === "string" ? p.action : "";

    switch (action) {
      /* ---------- knowledge base CRUD ---------- */
      case "kb.create": {
        const slug = cleanText(p.slug, 60).toLowerCase().replace(/[^a-z0-9-]/g, "-");
        const intent = ALLOWED_INTENTS.has(String(p.intent)) ? String(p.intent) : "custom";
        const locale = p.locale === "fr" ? "fr" : "en";
        const answer = cleanText(p.answer, 3000);
        const triggers = Array.isArray(p.triggers)
          ? p.triggers
              .filter((t) => typeof t === "string")
              .map((t) => cleanText(t, 120))
              .filter(Boolean)
              .slice(0, 20)
          : [];
        const priority = typeof p.priority === "number" ? Math.max(0, Math.min(100, Math.round(p.priority))) : 50;
        if (!/^[a-z0-9][a-z0-9-]{2,59}$/.test(slug) || answer.length < 10 || triggers.length === 0) {
          return NextResponse.json({ error: "validation" }, { status: 400 });
        }
        const created = await db.chatbotKnowledge.create({
          data: { slug, intent, locale, answer, triggers: JSON.stringify(triggers), priority, enabled: true },
        });
        return NextResponse.json({ ok: true, id: created.id });
      }

      case "kb.update": {
        const id = typeof p.id === "string" ? p.id : "";
        if (!id) return NextResponse.json({ error: "validation" }, { status: 400 });
        const data: Record<string, unknown> = {};
        if (typeof p.answer === "string" && p.answer.length >= 10) data.answer = cleanText(p.answer, 3000);
        if (Array.isArray(p.triggers)) {
          const triggers = p.triggers
            .filter((t) => typeof t === "string")
            .map((t) => cleanText(t, 120))
            .filter(Boolean)
            .slice(0, 20);
          if (triggers.length > 0) data.triggers = JSON.stringify(triggers);
        }
        if (typeof p.enabled === "boolean") data.enabled = p.enabled;
        if (typeof p.priority === "number") data.priority = Math.max(0, Math.min(100, Math.round(p.priority)));
        if (ALLOWED_INTENTS.has(String(p.intent))) data.intent = String(p.intent);
        if (Object.keys(data).length === 0) {
          return NextResponse.json({ error: "validation" }, { status: 400 });
        }
        await db.chatbotKnowledge.update({ where: { id }, data });
        return NextResponse.json({ ok: true });
      }

      case "kb.delete": {
        const id = typeof p.id === "string" ? p.id : "";
        if (!id) return NextResponse.json({ error: "validation" }, { status: 400 });
        await db.chatbotKnowledge.delete({ where: { id } });
        return NextResponse.json({ ok: true });
      }

      /* ---------- conversation retention ---------- */
      case "conversations.purge-older": {
        const days = typeof p.days === "number" && p.days >= 1 && p.days <= 365 ? Math.round(p.days) : 30;
        const cutoff = new Date(Date.now() - days * 86_400_000);
        const deleted = await db.chatConversation.deleteMany({
          where: { lastAt: { lt: cutoff } },
        });
        return NextResponse.json({ ok: true, deleted: deleted.count });
      }

      default:
        return NextResponse.json({ error: "validation", fields: { action: "unknown" } }, { status: 400 });
    }
  } catch (e) {
    console.error("[api/admin/chatbot POST]", e);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
