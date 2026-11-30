"use client";

/**
 * Oskie chatbot administration — usage analytics, provider health,
 * configuration, knowledge-base management and retention controls.
 * Loaded as a tab inside the existing admin backoffice.
 */

import React, { useCallback, useEffect, useState } from "react";
import {
  Bot, CheckCircle2, XCircle, AlertTriangle, Plus, Save, Trash2, RefreshCw,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";

interface KbEntry {
  id: string;
  slug: string;
  intent: string;
  locale: string;
  triggers: string[];
  answer: string;
  enabled: boolean;
  priority: number;
  hits: number;
  updatedAt: string;
}

interface ChatbotAdminData {
  stats: {
    totals: { messages: number; conversations: number; activeConversations24h: number };
    engines: Array<{ engine: string; count: number }>;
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
    recentErrors: Array<{ provider: string; model: string; errorCode: string | null; latencyMs: number; createdAt: string }>;
    health: {
      breakers: Record<string, { state: string; consecutiveFailures: number; openedAt: number; cooldownMs: number }>;
      secrets: { groq: boolean; gemini: boolean };
      quotas: Array<{
        provider: string;
        minute: { requests: number; tokens: number };
        day: { requests: number; tokens: number };
        limits: { rpm: number; tpm: number; rpd: number; tpd: number };
        blocked: boolean;
        blockedReason?: string;
      }>;
    };
  };
  config: {
    providers: {
      groq: { enabled: boolean; baseUrl: string; models: string[]; timeoutMs: number; maxRetries: number };
      gemini: { enabled: boolean; baseUrl: string; model: string; timeoutMs: number; maxRetries: number };
    };
    limits: {
      inputTokenBudget: number;
      outputMaxTokens: number;
      historyWindow: number;
      summarySentences: number;
      localConfidenceThreshold: number;
      conversationTtlHours: number;
      messageMaxChars: number;
      dedupeWindowSec: number;
    };
    quotas: {
      groq: { rpm: number; tpm: number; rpd: number; tpd: number };
      gemini: { rpm: number; tpm: number; rpd: number; tpd: number };
      safetyBufferPct: number;
    };
    extraInstructions: string;
    secretStatus: { groq: boolean; gemini: boolean };
  };
  knowledge: KbEntry[];
}

export function AdminAssistantPanel() {
  const { locale } = useI18n();
  const fr = locale === "fr";

  const [data, setData] = useState<ChatbotAdminData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // editable config mirrors
  const [groqEnabled, setGroqEnabled] = useState(true);
  const [groqModels, setGroqModels] = useState("");
  const [geminiEnabled, setGeminiEnabled] = useState(true);
  const [geminiModel, setGeminiModel] = useState("");
  const [outputTokens, setOutputTokens] = useState(350);
  const [inputBudget, setInputBudget] = useState(4000);
  const [threshold, setThreshold] = useState(0.62);
  const [extraInstructions, setExtraInstructions] = useState("");

  // knowledge editor
  const [editingKb, setEditingKb] = useState<KbEntry | null>(null);
  const [newKb, setNewKb] = useState<{ slug: string; intent: string; locale: string; triggers: string; answer: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/chatbot", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const json = (await res.json()) as ChatbotAdminData;
      setData(json);
      setGroqEnabled(json.config.providers.groq.enabled);
      setGroqModels(json.config.providers.groq.models.join(", "));
      setGeminiEnabled(json.config.providers.gemini.enabled);
      setGeminiModel(json.config.providers.gemini.model);
      setOutputTokens(json.config.limits.outputMaxTokens);
      setInputBudget(json.config.limits.inputTokenBudget);
      setThreshold(json.config.limits.localConfidenceThreshold);
      setExtraInstructions(json.config.extraInstructions ?? "");
    } catch {
      setError(fr ? "Erreur de chargement." : "Loading error.");
    } finally {
      setLoading(false);
    }
  }, [fr]);

  useEffect(() => {
    load();
  }, [load]);

  async function saveConfig() {
    setSaveMsg(null);
    try {
      const models = groqModels.split(",").map((m) => m.trim()).filter(Boolean);
      const res = await fetch("/api/admin/chatbot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: {
            groq: { enabled: groqEnabled, ...(models.length > 0 ? { models } : {}) },
            gemini: { enabled: geminiEnabled, ...(geminiModel.trim() ? { model: geminiModel.trim() } : {}) },
          },
          limits: {
            outputMaxTokens: outputTokens,
            inputTokenBudget: inputBudget,
            localConfidenceThreshold: threshold,
          },
          extraInstructions,
        }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setSaveMsg(fr ? "Configuration enregistrée." : "Configuration saved.");
      await load();
    } catch {
      setError(fr ? "Échec de l'enregistrement." : "Save failed.");
    }
  }

  async function kbAction(body: Record<string, unknown>) {
    try {
      const res = await fetch("/api/admin/chatbot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(String(res.status));
      await load();
      setEditingKb(null);
      setNewKb(null);
      setSaveMsg(fr ? "Base de connaissances mise à jour." : "Knowledge base updated.");
    } catch {
      setError(fr ? "Échec de la mise à jour." : "Update failed.");
    }
  }

  async function purgeConversations() {
    const days = 30;
    await kbAction({ action: "conversations.purge-older", days });
  }

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-16 text-slatex-400">
        <span className="h-7 w-7 animate-spin rounded-full border-[3px] border-line-200 border-t-brand-600" />
      </div>
    );
  }

  if (!data) {
    return (
      <p role="alert" className="card-g mt-6 p-5 text-[13.5px] text-[#a52222]">{error}</p>
    );
  }

  const s = data.stats;
  const engineCount = (name: string) => s.engines.find((e) => e.engine === name)?.count ?? 0;
  const totalEngineMsgs = s.engines.reduce((a, e) => a + e.count, 0) || 1;
  const localShare = Math.round(((engineCount("local") + engineCount("fallback")) / totalEngineMsgs) * 100);
  const groqRow = s.providers.find((p) => p.provider === "groq");
  const geminiRow = s.providers.find((p) => p.provider === "gemini");
  const breaker = (p: string) => s.health.breakers[p];

  const kpis = [
    { label: fr ? "Conversations" : "Conversations", value: s.totals.conversations },
    { label: fr ? "Messages" : "Messages", value: s.totals.messages },
    { label: fr ? "Actives (24h)" : "Active (24h)", value: s.totals.activeConversations24h },
    { label: fr ? "Réponses locales" : "Local answers", value: `${localShare}%` },
    { label: "Groq — tokens", value: groqRow?.totalTokens ?? 0 },
    { label: "Gemini — tokens", value: geminiRow?.totalTokens ?? 0 },
  ];

  return (
    <div className="mt-8 space-y-8">
      {/* KPIs */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {kpis.map((kpi) => (
          <div key={kpi.label} className="card-g p-4">
            <p className="font-heading text-[22px] font-bold leading-none text-ink-900">{kpi.value}</p>
            <p className="mt-1 text-[11.5px] font-medium text-slatex-600">{kpi.label}</p>
          </div>
        ))}
      </div>

      {error ? (
        <p role="alert" className="rounded-lg bg-[#d23434]/10 px-3.5 py-2.5 text-[13px] text-[#a52222]">{error}</p>
      ) : null}
      {saveMsg ? (
        <p role="status" className="rounded-lg bg-[#159769]/10 px-3.5 py-2.5 text-[13px] text-[#0d6e4a]">{saveMsg}</p>
      ) : null}

      {/* Providers */}
      <div className="grid gap-4 lg:grid-cols-2">
        {(["groq", "gemini"] as const).map((p) => {
          const row = p === "groq" ? groqRow : geminiRow;
          const q = s.health.quotas.find((x) => x.provider === p);
          const b = breaker(p);
          const keySet = s.health.secrets[p];
          const enabled = p === "groq" ? data.config.providers.groq.enabled : data.config.providers.gemini.enabled;
          return (
            <div key={p} className="card-g p-5">
              <div className="flex items-center justify-between">
                <h3 className="flex items-center gap-2 font-heading text-[15px] font-semibold text-ink-900">
                  <Bot size={15} aria-hidden /> {p === "groq" ? "Groq (primaire)" : "Gemini (secondaire)"}
                </h3>
                <span className={`chip-g ${enabled ? "bg-[#159769]/10 text-[#0d6e4a]" : "bg-mist-100 text-slatex-600"}`}>
                  {enabled ? (fr ? "activé" : "enabled") : fr ? "désactivé" : "disabled"}
                </span>
              </div>
              <div className="mt-3 space-y-1.5 text-[12.5px] text-slatex-600">
                <p className="flex items-center gap-1.5">
                  {keySet ? <CheckCircle2 size={13} className="text-[#159769]" aria-hidden /> : <AlertTriangle size={13} className="text-[#c18708]" aria-hidden />}
                  {fr ? "Clé API" : "API key"}:{" "}
                  {keySet
                    ? fr ? "configurée (environnement serveur)" : "configured (server environment)"
                    : fr ? "non configurée — moteur local uniquement" : "not configured — local engine only"}
                </p>
                {b ? (
                  <p>Circuit breaker: <span className="font-semibold text-ink-900">{b.state}</span> · {fr ? "échecs consécutifs" : "consecutive failures"}: {b.consecutiveFailures}</p>
                ) : (
                  <p>Circuit breaker: {fr ? "fermé (sain)" : "closed (healthy)"}</p>
                )}
                {q ? (
                  <p>
                    {fr ? "Minute" : "Minute"}: {q.minute.requests}/{q.limits.rpm} req · {q.minute.tokens}/{q.limits.tpm} tok —{" "}
                    {fr ? "Jour" : "Day"}: {q.day.requests}/{q.limits.rpd} req · {q.day.tokens}/{q.limits.tpd} tok
                    {q.blocked ? <span className="ml-1 font-semibold text-[#a52222]">· {fr ? "bloqué" : "blocked"} ({q.blockedReason})</span> : null}
                  </p>
                ) : null}
                {row ? (
                  <p>
                    {fr ? "Requêtes" : "Requests"}: {row.requests} · {fr ? "échecs" : "failures"}: {row.failures} ·{" "}
                    {fr ? "latence moy." : "avg latency"}: {row.avgLatencyMs} ms
                  </p>
                ) : (
                  <p>{fr ? "Aucune requête enregistrée." : "No recorded requests yet."}</p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Model usage + recent errors */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card-g overflow-hidden">
          <div className="border-b border-line-200 px-5 py-3.5">
            <h3 className="font-heading text-[14px] font-semibold text-ink-900">{fr ? "Utilisation par modèle" : "Model usage"}</h3>
          </div>
          <div className="max-h-64 overflow-y-auto scroll-g">
            {s.models.length === 0 ? (
              <p className="px-5 py-8 text-center text-[13px] text-slatex-600">{fr ? "Aucun appel modèle pour le moment." : "No model calls yet."}</p>
            ) : (
              <table className="w-full text-[12.5px]">
                <tbody className="divide-y divide-line-200">
                  {s.models.map((m) => (
                    <tr key={m.model}>
                      <td className="px-5 py-2.5 font-medium text-ink-900">{m.model}</td>
                      <td className="px-2 py-2.5 text-slatex-600">{m.requests} req</td>
                      <td className="px-2 py-2.5 text-slatex-600">{m.totalTokens} tok</td>
                      <td className="px-5 py-2.5 text-right text-slatex-600">{m.avgLatencyMs} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div className="card-g overflow-hidden">
          <div className="border-b border-line-200 px-5 py-3.5">
            <h3 className="font-heading text-[14px] font-semibold text-ink-900">{fr ? "Erreurs récentes" : "Recent errors"}</h3>
          </div>
          <div className="max-h-64 overflow-y-auto scroll-g">
            {s.recentErrors.length === 0 ? (
              <p className="px-5 py-8 text-center text-[13px] text-slatex-600">{fr ? "Aucune erreur récente." : "No recent errors."}</p>
            ) : (
              <ul className="divide-y divide-line-200 text-[12.5px]">
                {s.recentErrors.map((e, i) => (
                  <li key={i} className="flex items-center justify-between px-5 py-2.5">
                    <span className="font-medium text-ink-900">{e.provider}{e.model ? ` · ${e.model}` : ""}</span>
                    <span className="flex items-center gap-2 text-slatex-600">
                      <XCircle size={12} className="text-[#a52222]" aria-hidden />
                      {e.errorCode ?? "error"}
                      <span className="text-slatex-400">{new Date(e.createdAt).toLocaleString()}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Configuration */}
      <div className="card-g p-5">
        <div className="flex items-center justify-between">
          <h3 className="font-heading text-[15px] font-semibold text-ink-900">{fr ? "Configuration du chatbot" : "Chatbot configuration"}</h3>
          <button type="button" onClick={load} className="btn-g btn-outline-g btn-sm-g">
            <RefreshCw size={13} aria-hidden /> {fr ? "Actualiser" : "Refresh"}
          </button>
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <input type="checkbox" checked={groqEnabled} onChange={(e) => setGroqEnabled(e.target.checked)} className="mr-2 align-middle" />
            Groq {fr ? "activé (fournisseur primaire)" : "enabled (primary provider)"}
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <input type="checkbox" checked={geminiEnabled} onChange={(e) => setGeminiEnabled(e.target.checked)} className="mr-2 align-middle" />
            Gemini {fr ? "activé (fournisseur secondaire)" : "enabled (secondary provider)"}
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <span className="mb-1.5 block">{fr ? "Modèles Groq (chaîne, séparés par des virgules)" : "Groq models (fallback chain, comma-separated)"}</span>
            <input value={groqModels} onChange={(e) => setGroqModels(e.target.value)} className="field-g" />
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <span className="mb-1.5 block">{fr ? "Modèle Gemini" : "Gemini model"}</span>
            <input value={geminiModel} onChange={(e) => setGeminiModel(e.target.value)} className="field-g" />
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <span className="mb-1.5 block">{fr ? "Budget de tokens en entrée" : "Input token budget"} (1000–16000)</span>
            <input type="number" min={1000} max={16000} step={100} value={inputBudget} onChange={(e) => setInputBudget(Number(e.target.value))} className="field-g" />
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <span className="mb-1.5 block">{fr ? "Tokens de sortie max" : "Max output tokens"} (128–2000)</span>
            <input type="number" min={128} max={2000} step={16} value={outputTokens} onChange={(e) => setOutputTokens(Number(e.target.value))} className="field-g" />
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900">
            <span className="mb-1.5 block">{fr ? "Seuil de confiance du moteur local" : "Local-engine confidence threshold"} (0.3–0.95)</span>
            <input type="number" min={0.3} max={0.95} step={0.01} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} className="field-g" />
          </label>
          <label className="block text-[12.5px] font-semibold text-ink-900 md:col-span-2">
            <span className="mb-1.5 block">{fr ? "Instructions supplémentaires approuvées (ajoutées au prompt système)" : "Approved extra instructions (appended to the system prompt)"}</span>
            <textarea rows={3} value={extraInstructions} onChange={(e) => setExtraInstructions(e.target.value)} maxLength={800} className="field-g" />
          </label>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" onClick={saveConfig} className="btn-g btn-signal-g btn-sm-g">
            <Save size={13} aria-hidden /> {fr ? "Enregistrer" : "Save"}
          </button>
          <p className="text-[11.5px] text-slatex-500">
            {fr
              ? "Les clés API restent dans l'environnement serveur (jamais affichées ici)."
              : "API keys stay in the server environment (never displayed here)."}
          </p>
        </div>
      </div>

      {/* Knowledge base */}
      <div className="card-g overflow-hidden">
        <div className="flex items-center justify-between border-b border-line-200 px-5 py-3.5">
          <h3 className="font-heading text-[15px] font-semibold text-ink-900">
            {fr ? "Base de connaissances" : "Knowledge base"} ({data.knowledge.length})
          </h3>
          <button type="button" onClick={() => { setEditingKb(null); setNewKb({ slug: "", intent: "custom", locale: fr ? "fr" : "en", triggers: "", answer: "" }); }} className="btn-g btn-outline-g btn-sm-g">
            <Plus size={13} aria-hidden /> {fr ? "Ajouter" : "Add"}
          </button>
        </div>

        {newKb ? (
          <form
            className="space-y-3 border-b border-line-200 bg-mist-50 px-5 py-4"
            onSubmit={(e) => {
              e.preventDefault();
              void kbAction({
                action: "kb.create",
                slug: newKb.slug,
                intent: newKb.intent,
                locale: newKb.locale,
                triggers: newKb.triggers.split(/[,\n]/).map((t) => t.trim()).filter(Boolean),
                answer: newKb.answer,
              });
            }}
          >
            <div className="grid gap-3 md:grid-cols-4">
              <input required placeholder="slug" value={newKb.slug} onChange={(e) => setNewKb({ ...newKb, slug: e.target.value })} className="field-g" />
              <select value={newKb.intent} onChange={(e) => setNewKb({ ...newKb, intent: e.target.value })} className="field-g">
                {["greeting", "about", "mission", "services", "sessions", "limitations", "contact", "nav", "faq", "custom"].map((i) => (
                  <option key={i} value={i}>{i}</option>
                ))}
              </select>
              <select value={newKb.locale} onChange={(e) => setNewKb({ ...newKb, locale: e.target.value })} className="field-g">
                <option value="en">EN</option>
                <option value="fr">FR</option>
              </select>
              <input required placeholder={fr ? "déclencheurs (virgules)" : "triggers (comma-separated)"} value={newKb.triggers} onChange={(e) => setNewKb({ ...newKb, triggers: e.target.value })} className="field-g" />
            </div>
            <textarea required rows={3} placeholder={fr ? "Réponse approuvée" : "Approved answer"} value={newKb.answer} onChange={(e) => setNewKb({ ...newKb, answer: e.target.value })} className="field-g" />
            <div className="flex gap-2">
              <button type="submit" className="btn-g btn-signal-g btn-sm-g">{fr ? "Créer" : "Create"}</button>
              <button type="button" onClick={() => setNewKb(null)} className="btn-g btn-ghost-g btn-sm-g">{fr ? "Annuler" : "Cancel"}</button>
            </div>
          </form>
        ) : null}

        <div className="max-h-96 overflow-y-auto scroll-g divide-y divide-line-200">
          {data.knowledge.map((k) => (
            <div key={k.id} className="px-5 py-3">
              {editingKb?.id === k.id ? (
                <div className="space-y-2.5">
                  <input
                    value={editingKb.triggers.join(", ")}
                    onChange={(e) => setEditingKb({ ...editingKb, triggers: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })}
                    className="field-g"
                    aria-label="triggers"
                  />
                  <textarea rows={3} value={editingKb.answer} onChange={(e) => setEditingKb({ ...editingKb, answer: e.target.value })} className="field-g" aria-label="answer" />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void kbAction({ action: "kb.update", id: k.id, triggers: editingKb.triggers, answer: editingKb.answer })}
                      className="btn-g btn-signal-g btn-sm-g"
                    >
                      {fr ? "Enregistrer" : "Save"}
                    </button>
                    <button type="button" onClick={() => setEditingKb(null)} className="btn-g btn-ghost-g btn-sm-g">
                      {fr ? "Annuler" : "Cancel"}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-ink-900">
                      {k.slug}
                      <span className="chip-g bg-mist-50 text-slatex-600">{k.intent}</span>
                      <span className="chip-g bg-mist-50 text-slatex-600">{k.locale.toUpperCase()}</span>
                      {!k.enabled ? <span className="chip-g bg-[#c18708]/10 text-[#8a6104]">{fr ? "désactivé" : "disabled"}</span> : null}
                    </p>
                    <p className="mt-1 line-clamp-2 text-[12.5px] text-slatex-600">{k.answer}</p>
                    <p className="mt-1 text-[11px] text-slatex-400">
                      {k.triggers.slice(0, 5).join(" · ")} — {k.hits} {fr ? "utilisations" : "hits"}
                    </p>
                  </div>
                  <div className="flex gap-1.5">
                    <button type="button" onClick={() => setEditingKb(k)} className="btn-g btn-ghost-g btn-sm-g">
                      {fr ? "Modifier" : "Edit"}
                    </button>
                    <button type="button" onClick={() => void kbAction({ action: "kb.update", id: k.id, enabled: !k.enabled })} className="btn-g btn-ghost-g btn-sm-g">
                      {k.enabled ? fr ? "Désactiver" : "Disable" : fr ? "Activer" : "Enable"}
                    </button>
                    <button type="button" onClick={() => void kbAction({ action: "kb.delete", id: k.id })} className="btn-g btn-ghost-g btn-sm-g !text-[#a52222]" aria-label={fr ? "Supprimer" : "Delete"}>
                      <Trash2 size={13} aria-hidden />
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Retention */}
      <div className="card-g flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <h3 className="font-heading text-[14px] font-semibold text-ink-900">{fr ? "Rétention des conversations" : "Conversation retention"}</h3>
          <p className="mt-1 text-[12px] text-slatex-600">
            {fr
              ? "Supprime les conversations inactives depuis plus de 30 jours (messages compris)."
              : "Deletes conversations inactive for more than 30 days (messages included)."}
          </p>
        </div>
        <button type="button" onClick={() => void purgeConversations()} className="btn-g btn-outline-g btn-sm-g">
          <Trash2 size={13} aria-hidden /> {fr ? "Purger (>30 j)" : "Purge (>30 days)"}
        </button>
      </div>
    </div>
  );
}
