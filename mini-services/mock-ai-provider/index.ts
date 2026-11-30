/**
 * Mock AI provider — test double for Groq + Gemini APIs.
 *
 * Purpose: the Oskie gateway's provider pipeline (prompt assembly, auth
 * headers, failover, breaker, usage recording) can be verified end-to-end
 * from this sandbox even though the REAL Groq/Gemini endpoints are
 * geo-blocked from the sandbox network (Hong Kong egress).
 *
 * Endpoints:
 *   POST /chat/completions                          (Groq shape)
 *   POST /v1beta/models/:model:generateContent      (Gemini shape)
 *   POST /__setmode {"groq":"ok"|"forbidden"}       (test control)
 *
 * Logs each call to mock-log.jsonl: provider, auth-header presence (never
 * the key itself), model, and the first 60 chars of the system prompt —
 * enough to prove which prompt the gateway actually sent.
 *
 * NOT routed through the public gateway (not in Caddyfile) — local only.
 */

import { appendFileSync } from "node:fs";

const PORT = 3111;
const LOG = import.meta.dir + "/mock-log.jsonl";

let groqMode: "ok" | "forbidden" = "ok";

function log(entry: Record<string, unknown>) {
  try {
    appendFileSync(LOG, JSON.stringify(entry) + "\n");
  } catch {
    /* non-critical */
  }
}

function groqAnswer(): string {
  return (
    "That sounds stressful — I'm glad you checked before doing anything. " +
    "A message asking you to pay a fee first to unlock money later is the classic advance-fee pattern: real institutions never work that way. " +
    "Here's what I'd do right now:\n1. Don't pay anything and don't share any code they sent you.\n2. Verify independently through the official app or number you already have.\n3. If money already left, contact your bank or mobile-money provider immediately.\n" +
    "You can also paste the exact message on our Check a Message page and I'll walk you through the warning signs. [mock:groq]"
  );
}

function geminiAnswer(): string {
  return (
    "I hear you — and you did the right thing asking first. Offers that promise big, guaranteed returns if you just pay a small fee now are almost always advance-fee or investment scams. " +
    "Real investing never needs an urgent 'unlock' payment.\n1. Stop there, pay nothing.\n2. Check the platform independently — never through the link they sent.\n3. Keep the messages as evidence.\n" +
    "Want to paste the offer here? I'll point out the red flags with you. [mock:gemini]"
  );
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    // Test control endpoint.
    if (url.pathname === "/__setmode" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { groq?: string };
      if (body.groq === "ok" || body.groq === "forbidden") {
        groqMode = body.groq;
      }
      return Response.json({ ok: true, groqMode });
    }

    // Groq shape.
    if (url.pathname === "/chat/completions" && req.method === "POST") {
      const auth = req.headers.get("authorization") ?? "";
      const body = (await req.json().catch(() => null)) as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
      } | null;

      void log({
        ts: new Date().toISOString(),
        kind: "groq",
        authPresent: Boolean(auth && auth.toLowerCase().startsWith("bearer ")),
        model: body?.model ?? "",
        systemPromptPreview: (body?.messages?.find((m) => m.role === "system")?.content ?? "").slice(0, 60),
      });

      if (groqMode === "forbidden") {
        return Response.json({ error: { message: "Forbidden" } }, { status: 403 });
      }
      return Response.json(
        {
          choices: [{ message: { role: "assistant", content: groqAnswer() } }],
          usage: { prompt_tokens: 118, completion_tokens: 132, total_tokens: 250 },
        },
        {
          headers: {
            "x-ratelimit-remaining-requests": "25",
            "x-ratelimit-remaining-tokens": "6000",
            "x-ratelimit-reset-requests": "2000",
            "x-ratelimit-reset-tokens": "5000",
          },
        }
      );
    }

    // Gemini shape: /v1beta/models/<model>:generateContent
    const gemMatch = url.pathname.match(/^\/v1beta\/models\/([^:]+):generateContent$/);
    if (gemMatch && req.method === "POST") {
      const key = req.headers.get("x-goog-api-key") ?? "";
      const body = (await req.json().catch(() => null)) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
      } | null;

      void log({
        ts: new Date().toISOString(),
        kind: "gemini",
        authPresent: Boolean(key && key.length > 10),
        model: gemMatch[1],
        systemPromptPreview: (body?.systemInstruction?.parts?.[0]?.text ?? "").slice(0, 60),
      });

      return Response.json({
        candidates: [{ content: { parts: [{ text: geminiAnswer() }] } }],
        usageMetadata: { promptTokenCount: 118, candidatesTokenCount: 132, totalTokenCount: 250 },
      });
    }

    return Response.json({ error: "not_found", path: url.pathname }, { status: 404 });
  },
});

console.log(`mock-ai-provider listening on http://localhost:${server.port} (groqMode=${groqMode})`);
