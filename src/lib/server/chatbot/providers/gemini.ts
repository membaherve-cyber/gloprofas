/**
 * Google Gemini provider adapter — v1beta generateContent.
 * Secondary provider with the same internal interface as Groq, so the
 * frontend never needs to know which provider produced a response.
 */

import type { ChatTurn, ProviderCallResult } from "../types";

export interface GeminiCallParams {
  apiKey: string;
  baseUrl: string; // e.g. https://generativelanguage.googleapis.com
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

export async function callGemini(params: GeminiCallParams): Promise<ProviderCallResult> {
  const started = Date.now();
  const { apiKey, baseUrl, model, systemPrompt, summary, history, question } = params;

  const base = params.baseUrl.replace(/\/$/, "");
  const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const systemParts = [systemPrompt];
  if (summary) systemParts.push(`Conversation so far (summary): ${summary}`);

  const contents = [
    ...history.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.content }],
    })),
    { role: "user", parts: [{ text: question }] },
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] },
        contents,
        generationConfig: {
          maxOutputTokens: params.maxOutputTokens,
          temperature: 0.6,
        },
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

    const json = (await res.json().catch(() => null)) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    } | null;

    const text = json?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("")
      .trim();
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
        promptTokens: json?.usageMetadata?.promptTokenCount,
        completionTokens: json?.usageMetadata?.candidatesTokenCount,
        totalTokens: json?.usageMetadata?.totalTokenCount,
        estimated: !json?.usageMetadata,
      },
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
