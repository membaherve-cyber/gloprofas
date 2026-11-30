import { NextRequest, NextResponse } from "next/server";
import { rateLimit, limited } from "@/lib/server/api-helpers";
import { runChat, resetChat } from "@/lib/server/chatbot/gateway";

/**
 * POST /api/assistant — Oskie, the GLOPROFAS hybrid AI assistant.
 *
 * Pipeline (server-side): local intelligence engine first, then Groq
 * (model fallback chain), then Gemini, then a deterministic fallback.
 * Conversation memory is visitor-isolated; token usage is optimised and
 * tracked. Response contract:
 *   { answer, engine, sources: [{title, href}], conversationId, locale }
 *
 * Body { reset: true } closes the conversation without storing a message.
 */

export async function POST(req: NextRequest) {
  // Baseline abuse protection per IP (quota manager handles provider quotas).
  const rl = rateLimit(req, "assistant", 30, 60 * 60 * 1000);
  if (!rl.ok) return limited(rl.retryAfterSec);

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "validation" }, { status: 400 });
    }

    // Dedicated reset action — closes the conversation, no message stored.
    if (body.reset === true) {
      const closed = await resetChat(body.visitorId, body.conversationId);
      return NextResponse.json(
        { reset: true, closed },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const outcome = await runChat({
      message: body.message,
      localeRaw: body.locale,
      visitorId: body.visitorId,
      conversationId: body.conversationId,
      reset: false,
    });

    if (!outcome.ok) {
      if (outcome.error === "validation") {
        return NextResponse.json({ error: "validation", fields: outcome.fields }, { status: 400 });
      }
      if (outcome.error === "rate_limited") return limited(outcome.retryAfterSec);
      return NextResponse.json({ error: "server_error" }, { status: 500 });
    }

    return NextResponse.json(
      {
        answer: outcome.result.answer,
        engine: outcome.result.engine,
        sources: outcome.result.sources,
        conversationId: outcome.conversationId,
        locale: outcome.result.locale,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error("[api/assistant]", e);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
