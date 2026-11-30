/**
 * Oskie local intelligence engine — the first processing layer.
 * Language detection, money-lost guidance, KB matching with confidence
 * scoring and simple follow-ups. Mirrors deploy/lws/chatbot/_local.php.
 *
 * The gateway calls `answerLocally` before any AI provider; a confident
 * local answer costs zero API tokens. Returns null when confidence is
 * below the configured threshold — the gateway then escalates to Groq /
 * Gemini and, if all providers fail, to the deterministic corpus guidance.
 */

import { searchCorpus, matchKb, recordKbHit, type KbEntry } from "./knowledge";
import type { GroundingSource, Locale, LocalEngineResult } from "./types";

/* ---------------- language detection ---------------- */

const FR_MARKERS = new Set([
  "le", "la", "les", "des", "une", "un", "du", "est", "que", "qui", "quoi",
  "comment", "pourquoi", "quand", "où", "ou", "dans", "avec", "pour", "je",
  "tu", "vous", "nous", "mon", "ma", "mes", "ce", "cette", "ces", "c'est",
  "arnaque", "escroquerie", "escroc", "argent", "virement", "merci",
  "bonjour", "salut", "bonsoir", "s'il", "vous-plait", "svp", "faux",
  "numero", "numéro", "message", "paiement", "payer", "recu",
]);

const EN_MARKERS = new Set([
  "the", "is", "are", "was", "were", "what", "how", "why", "when", "where",
  "who", "can", "you", "your", "me", "my", "this", "that", "these", "those",
  "scam", "scammer", "money", "transfer", "payment", "pay", "hello", "hi",
  "thanks", "thank", "please", "help", "should", "would", "could", "does",
  "did", "have", "has", "about", "there", "they", "them",
]);

export function detectLanguage(text: string, fallback: Locale = "en"): Locale {
  const t = text.toLowerCase();
  if (/[àâçéèêëîïôùûüœ]/i.test(t)) return "fr";
  const words = t.replace(/[^a-zà-ÿ'\s]/g, " ").trim().split(/\s+/).filter(Boolean);
  let fr = 0;
  let en = 0;
  for (const w of words) {
    if (FR_MARKERS.has(w)) fr++;
    if (EN_MARKERS.has(w)) en++;
  }
  if (fr > en) return "fr";
  if (en > fr) return "en";
  return fallback;
}

/* ---------------- follow-ups + intents ---------------- */

function isFollowup(text: string): boolean {
  const t = text.trim();
  if (t.length > 80) return false;
  return /^(yes|yeah|yep|ok|okay|oui|ouais|d'accord|daccord|bien sur|bien sûr|more|tell me more|continue|go on|plus|encore|continuez|davantage)\b/i.test(t);
}

const KB_INTENTS = new Set([
  "greeting", "thanks", "about", "mission", "services", "sessions", "limitations", "contact", "nav",
]);

export function detectIntent(text: string, kbIntent?: string | null): string {
  if (kbIntent && KB_INTENTS.has(kbIntent)) return kbIntent;
  const verbEn = /\b(sent|paid|transfer(?:red)?|wired|lost)\b/i.test(text);
  // No trailing \b for French verbs: accented characters don't form
  // ASCII word boundaries, so substring matching is used instead.
  const verbFr = /(envoyé|envoyee|versé|verse|payé|paye|viré|vire|perdu|perdre|transféré|transfere)/iu.test(text);
  const money = /(money|funds|payment|argent|somme|paiement|euros?|dollars?|fcfa|xaf|francs)/iu.test(text);
  if ((verbEn || verbFr) && money) {
    return "money-lost";
  }
  return "general";
}

/* ---------------- money-lost guidance ---------------- */

function moneyLostGuidance(locale: Locale): string {
  if (locale === "fr") {
    return "Si vous avez déjà envoyé de l'argent, agissez vite :\n"
      + "1. Contactez immédiatement votre banque ou votre opérateur de mobile money par son canal officiel pour signaler la transaction et tenter un rappel (chargeback ou opposition).\n"
      + "2. Changez les mots de passe que vous avez pu partager et sécurisez vos comptes (activez la double authentification).\n"
      + "3. Conservez toutes les preuves : captures d'écran, numéros, reçus, identités des contacts.\n"
      + "4. Signalez aux autorités compétentes et sur la page Signaler une arnaque de ce site — cela aide GLOPROFAS à alerter les autres.\n"
      + "Attention : ne payez jamais de frais pour « récupérer » des fonds — c'est souvent une seconde arnaque. GLOPROFAS ne mène pas d'enquêtes et ne peut pas récupérer les fonds, mais l'éducation et le signalement protègent la communauté.";
  }
  return "If you already sent money, act fast:\n"
    + "1. Contact your bank or mobile-money provider immediately through its official channel to report the transaction and request a reversal or chargeback.\n"
    + "2. Change any passwords you may have shared and secure your accounts (turn on two-factor authentication).\n"
    + "3. Keep all evidence: screenshots, numbers, receipts, the contact's identity.\n"
    + "4. Report to the competent authorities and on this site's Report a Scam page — it helps GLOPROFAS warn others.\n"
    + "Warning: never pay a fee to 'recover' funds — that is usually a second scam. GLOPROFAS does not conduct investigations and cannot recover funds, but education and reporting protect the community.";
}

/* ---------------- deterministic corpus guidance (fallback layer) ---------------- */

/**
 * Deterministic guidance used when every AI provider is unavailable.
 * `top` is the strongest published-corpus hit for the message, if any.
 */
export function corpusGuidance(
  locale: Locale,
  top?: { title: string; text: string }
): string {
  if (locale === "fr") {
    const parts = ["Voici ce que dit l'accompagnement GLOPROFAS :"];
    if (top) {
      parts.push(`\n${top.title} — ${top.text.slice(0, 260)}`);
    } else {
      parts.push("\nLa plupart des arnaques suivent le même schéma : un contact inattendu, une pression pour agir vite, une demande de paiement ou de code, puis le silence. Faites une pause et vérifiez par un canal officiel que vous connaissez déjà.");
    }
    parts.push("\nVous pouvez signaler ce qui s'est passé de manière confidentielle sur la page Signaler une arnaque. Ceci est un accompagnement éducatif général, pas un conseil juridique ou financier.");
    return parts.join(" ");
  }
  const parts = ["Here is what GLOPROFAS guidance says:"];
  if (top) {
    parts.push(`\n${top.title} — ${top.text.slice(0, 260)}`);
  } else {
    parts.push("\nMost scams follow the same pattern: an unexpected contact, engineered pressure to act fast, a payment or code request, then silence. Pause before acting and verify through an official channel you already know.");
  }
  parts.push("\nYou can report what happened confidentially on the Report a Scam page. This is general educational guidance, not legal or financial advice.");
  return parts.join(" ");
}

/* ---------------- the local engine ---------------- */

export interface LocalEngineInput {
  message: string;
  locale: Locale;
  kb: KbEntry[];
  previousAssistant?: string | null;
}

/**
 * Try to answer entirely locally. Returns null when confidence is below
 * the threshold — the gateway then escalates to an AI provider.
 */
export async function answerLocally(
  input: LocalEngineInput,
  threshold: number
): Promise<LocalEngineResult | null> {
  const { message, locale, kb, previousAssistant } = input;

  // 1) Money-lost situations always get the responsible local guidance.
  const verbEn = /\b(sent|paid|transfer(?:red)?|wired|lost)\b/i.test(message);
  const verbFr = /(envoyé|envoyee|versé|verse|payé|paye|viré|vire|perdu|perdre|transféré|transfere)/iu.test(message);
  const money = /(money|funds|payment|argent|somme|paiement|euros?|dollars?|fcfa|xaf|francs)/iu.test(message);
  if ((verbEn || verbFr) && money) {
    const strong = searchCorpus(message).slice(0, 2);
    const sources: GroundingSource[] = strong.map((h) => ({ title: h.title, href: h.href }));
    return {
      answer: moneyLostGuidance(locale),
      intent: "money-lost",
      confidence: 0.97,
      sources,
    };
  }

  // 2) KB match with strong trigger confidence.
  const match = matchKb(message, locale, kb);
  if (match && match.score >= 0.8) {
    const sources: GroundingSource[] = searchCorpus(message)
      .slice(0, 2)
      .map((h) => ({ title: h.title, href: h.href }));
    await recordKbHit(match.entry.slug);
    return {
      answer: match.entry.answer,
      intent: detectIntent(message, match.entry.intent),
      confidence: Math.min(0.98, 0.8 + match.score * 0.18),
      sources,
    };
  }

  // 3) Simple follow-ups invite specifics when a previous answer exists.
  if (isFollowup(message) && previousAssistant) {
    return {
      answer: locale === "fr"
        ? "Bien sûr — pour que je puisse vous aider au mieux : s'agit-il d'un message reçu, d'une offre reçue, d'un paiement déjà effectué ou d'une autre situation ? Décrivez-la en une phrase et je vous indiquerai les signes d'alerte et les prochaines étapes."
        : "Of course — to help you best: is this about a message you received, an offer, a payment you already made, or another situation? Describe it in one sentence and I'll walk you through the warning signs and next steps.",
      intent: "general",
      confidence: 0.7,
      sources: [],
    };
  }

  // 4) Below threshold — escalate to a provider.
  if (!match || match.score < threshold) return null;

  const sources: GroundingSource[] = searchCorpus(message)
    .slice(0, 2)
    .map((h) => ({ title: h.title, href: h.href }));
  await recordKbHit(match.entry.slug);
  return {
    answer: match.entry.answer,
    intent: detectIntent(message, match.entry.intent),
    confidence: match.score,
    sources,
  };
}
