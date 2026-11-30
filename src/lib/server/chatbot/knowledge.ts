/**
 * Oskie knowledge retrieval — DB-backed knowledge base merged with the
 * published GLOPROFAS corpus (scam categories, alerts, resources, articles).
 * Bilingual (EN/FR); token-overlap scoring like the site's other engines.
 */

import { db } from "@/lib/db";
import { ZITE_CONTENT } from "@/lib/content/zite-data";
import { ARTICLES } from "@/lib/content/resource-centre";
import type { GroundingSource, Locale } from "./types";

/* ---------------- normalisation ---------------- */

export function normalise(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ");
}

interface ScoredHit extends GroundingSource {
  score: number;
  text: string;
}

/* ---------------- corpus search (ported from the original route) ---------------- */

export function searchCorpus(query: string): ScoredHit[] {
  const tokens = normalise(query)
    .split(/\s+/)
    .filter((t) => t.length > 3)
    .slice(0, 8);
  if (tokens.length === 0) return [];

  const hits: ScoredHit[] = [];

  for (const c of ZITE_CONTENT.categories) {
    const hay = normalise(
      `${c.title.en} ${c.title.fr} ${c.summary.en} ${c.summary.fr} ${c.content.en}`
    );
    const score = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
    if (score > 0) {
      hits.push({
        title: c.title.en,
        href: `/scams/${c.slug}`,
        text: `${c.summary.en} ${c.parsedContent.en.definition}`,
        score,
      });
    }
  }
  for (const a of ZITE_CONTENT.alerts) {
    const hay = normalise(
      `${a.title.en} ${a.title.fr} ${a.summary.en} ${a.summary.fr} ${a.country}`
    );
    const score = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
    if (score > 0) {
      hits.push({
        title: a.title.en,
        href: `/alerts/${a.id}`,
        text: `${a.summary.en} Recommended: ${a.actions.en.split("\n").slice(0, 2).join(" ")}`,
        score,
      });
    }
  }
  for (const r of ZITE_CONTENT.resources) {
    const hay = normalise(
      `${r.title.en} ${r.title.fr} ${r.description.en} ${r.description.fr}`
    );
    const score = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
    if (score > 0) {
      hits.push({ title: r.title.en, href: "/resources", text: r.description.en, score });
    }
  }
  for (const a of ARTICLES) {
    const hay = normalise(
      `${a.title.en} ${a.title.fr} ${a.summary.en} ${a.summary.fr} ${a.what.en} ${a.what.fr}`
    );
    const score = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
    if (score > 0) {
      hits.push({
        title: a.title.en,
        href: `/resources/practical-tools/${a.slug}`,
        text: `${a.summary.en} ${a.what.en}`,
        score,
      });
    }
  }

  return hits.sort((x, y) => y.score - x.score).slice(0, 4);
}

/* ---------------- knowledge base (DB, editable from admin) ---------------- */

export interface KbEntry {
  slug: string;
  intent: string;
  locale: Locale;
  triggers: string[];
  answer: string;
  enabled: boolean;
  priority: number;
  hits: number;
}

/** The bundled seed knowledge base — approved organisational facts. */
export const KB_SEED: KbEntry[] = [
  {
    slug: "greeting-en",
    intent: "greeting",
    locale: "en",
    triggers: ["hello", "hi", "hey", "good morning", "good afternoon", "good evening", "hi oskie", "hello oskie"],
    answer:
      "Hello! I'm Oskie, the GLOPROFAS AI assistant. I can help you understand scams, check suspicious messages, stay safe online and find GLOPROFAS resources. How can I help you today?",
    enabled: true,
    priority: 100,
    hits: 0,
  },
  {
    slug: "greeting-fr",
    intent: "greeting",
    locale: "fr",
    triggers: ["bonjour", "salut", "bonsoir", "coucou", "bjr", "slt", "bonjour oskie", "salut oskie"],
    answer:
      "Bonjour ! Je suis Oskie, l'assistant IA de GLOPROFAS. Je peux vous aider à comprendre les arnaques, à examiner des messages suspects, à rester en sécurité en ligne et à trouver les ressources GLOPROFAS. Comment puis-je vous aider aujourd'hui ?",
    enabled: true,
    priority: 100,
    hits: 0,
  },
  {
    slug: "thanks-en",
    intent: "thanks",
    locale: "en",
    triggers: ["thank you", "thanks", "thx", "thank you very much", "great thanks", "ok thanks"],
    answer:
      "You're welcome. Stay alert and feel free to come back any time — I'm here to help you check messages, offers and situations before you act on them.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "thanks-fr",
    intent: "thanks",
    locale: "fr",
    triggers: ["merci", "merci beaucoup", "c'est gentil", "ok merci", "mrc"],
    answer:
      "Avec plaisir. Restez vigilant et revenez quand vous voulez — je suis là pour vous aider à vérifier messages, offres et situations avant d'agir.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "about-en",
    intent: "about",
    locale: "en",
    triggers: ["what is gloprofas", "who are you", "who is gloprofas", "what do you do", "about gloprofas", "present yourself", "what is this website", "what is this site"],
    answer:
      "GLOPROFAS (Global Programme for the Fight Against Scams) is an independent, not-for-profit initiative focused on anti-scam awareness and fraud prevention for Cameroon, Africa and international audiences. We publish free educational resources, practical checklists, awareness sessions and reporting guidance. I'm Oskie, the GLOPROFAS AI assistant — I answer questions about scams, prevention and where to find help.",
    enabled: true,
    priority: 100,
    hits: 0,
  },
  {
    slug: "about-fr",
    intent: "about",
    locale: "fr",
    triggers: ["c'est quoi gloprofas", "qu'est-ce que gloprofas", "qui etes-vous", "qui êtes-vous", "qui etes tu", "qui es-tu", "presente-toi", "présente-toi", "c'est quoi ce site"],
    answer:
      "GLOPROFAS (Global Programme for the Fight Against Scams) est une initiative indépendante à but non lucratif dédiée à la sensibilisation contre les arnaques et à la prévention de la fraude, pour le Cameroun, l'Afrique et les publics internationaux. Nous publions des ressources éducatives gratuites, des listes de contrôle pratiques, des séances de sensibilisation et des orientations pour signaler. Je suis Oskie, l'assistant IA de GLOPROFAS — je réponds aux questions sur les arnaques, la prévention et l'aide disponible.",
    enabled: true,
    priority: 100,
    hits: 0,
  },
  {
    slug: "mission-en",
    intent: "mission",
    locale: "en",
    triggers: ["what is your mission", "mission", "your goals", "objective", "why does gloprofas exist", "purpose"],
    answer:
      "Our mission is to reduce the human and financial cost of scams through free public education: helping people recognise the warning signs of fraud, verify offers before paying, secure their accounts, and report incidents to the right channels. We focus on prevention and awareness — not investigations.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "mission-fr",
    intent: "mission",
    locale: "fr",
    triggers: ["quelle est votre mission", "mission", "votre objectif", "vos objectifs", "pourquoi gloprofas"],
    answer:
      "Notre mission est de réduire le coût humain et financier des arnaques par l'éducation publique gratuite : aider chacun à reconnaître les signes d'alerte de la fraude, à vérifier une offre avant de payer, à sécuriser ses comptes et à signaler les incidents aux bons canaux. Nous nous concentrons sur la prévention et la sensibilisation — pas sur les enquêtes.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "services-en",
    intent: "services",
    locale: "en",
    triggers: ["what services do you offer", "services", "what do you offer", "workshops", "training", "formations", "can you help businesses", "support", "help"],
    answer:
      "GLOPROFAS offers free awareness and education activities: public awareness sessions, educational articles, scam-type guides, practical checklists, videos, a scam-message checker and reporting guidance. Sessions are educational — we don't investigate individual cases or certify platforms.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "services-fr",
    intent: "services",
    locale: "fr",
    triggers: ["quels services", "vos services", "services proposes", "services proposés", "ateliers", "formations", "accompagnement", "aide", "sensibilisation"],
    answer:
      "GLOPROFAS propose des activités gratuites de sensibilisation et d'éducation : séances de sensibilisation publiques, articles éducatifs, guides des types d'arnaques, listes de contrôle pratiques, vidéos, un vérificateur de messages suspects et des orientations pour signaler. Les séances sont éducatives — nous n'enquêtons pas sur des cas individuels et ne certifions aucune plateforme.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "sessions-en",
    intent: "sessions",
    locale: "en",
    triggers: ["awareness session", "sessions", "public sessions", "are sessions free", "how much do sessions cost", "session price", "attend a session", "join a session", "book a session"],
    answer:
      "Public awareness sessions are free of charge. They cover the most common scam patterns, how to verify offers, and what to do if something goes wrong. Keep an eye on the site's Activities page for upcoming sessions — we never ask for payment to attend.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "sessions-fr",
    intent: "sessions",
    locale: "fr",
    triggers: ["seance", "séance", "seances", "séances", "session", "sessions", "gratuit", "combien coute", "combien coûte", "participer", "assister"],
    answer:
      "Les séances de sensibilisation publiques sont gratuites. Elles couvrent les schémas d'arnaques les plus courants, comment vérifier une offre et quoi faire en cas de problème. Consultez la page Activités du site pour les prochaines séances — nous ne demandons jamais de paiement pour y participer.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "limitations-en",
    intent: "limitations",
    locale: "en",
    triggers: ["can you investigate", "investigate my case", "do you investigate", "can you recover my money", "recover funds", "get my money back", "can you certify", "is this company legitimate", "certify a business", "can gloprofas help me recover", "guarantee"],
    answer:
      "I need to be clear about what GLOPROFAS can and cannot do: we provide education and awareness only. We do not conduct investigations, we cannot recover lost funds, we cannot guarantee any outcome, and we do not certify individuals, companies or platforms as legitimate. If you lost money: contact your bank or mobile-money provider immediately through its official channel, keep all evidence, and report to the competent authorities — you can also file a confidential report on our Report a Scam page so we can track scam patterns and warn others.",
    enabled: true,
    priority: 100,
    hits: 0,
  },
  {
    slug: "limitations-fr",
    intent: "limitations",
    locale: "fr",
    triggers: ["pouvez-vous enquete", "pouvez-vous enquêter", "enqueter", "enquêter", "recuperer mon argent", "récupérer mon argent", "recuperer les fonds", "certifier", "cette entreprise est-elle fiable", "garantie", "recouvrer"],
    answer:
      "Je dois être clair sur ce que GLOPROFAS peut et ne peut pas faire : nous fournissons uniquement de l'éducation et de la sensibilisation. Nous ne menons pas d'enquêtes, nous ne pouvons pas récupérer les fonds perdus, nous ne pouvons garantir aucun résultat et nous ne certifions personne — ni individus, ni entreprises, ni plateformes. Si vous avez perdu de l'argent : contactez immédiatement votre banque ou votre opérateur de mobile money par son canal officiel, conservez toutes les preuves et signalez aux autorités compétentes — vous pouvez aussi déposer un signalement confidentiel sur notre page Signaler une arnaque afin que nous suivions les schémas d'arnaques et alertions les autres.",
    enabled: true,
    priority: 100,
    hits: 0,
  },
  {
    slug: "contact-en",
    intent: "contact",
    locale: "en",
    triggers: ["how can i contact you", "contact", "contact details", "email address", "phone number", "how to reach you", "reach gloprofas", "call you"],
    answer:
      "The best way to reach the GLOPROFAS team is through the Contact page on this website — it has the official contact form and the current ways to reach us. Please don't share passwords, PINs or one-time codes with anyone, including me.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "contact-fr",
    intent: "contact",
    locale: "fr",
    triggers: ["comment vous contacter", "contact", "coordonnees", "coordonnées", "adresse email", "numero de telephone", "numéro de téléphone", "vous joindre", "appeler"],
    answer:
      "Le meilleur moyen de contacter l'équipe GLOPROFAS est la page Contact de ce site — elle contient le formulaire officiel et les moyens actuels de nous joindre. Ne partagez jamais vos mots de passe, codes PIN ou codes à usage unique avec quiconque, moi y compris.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "nav-report-en",
    intent: "nav",
    locale: "en",
    triggers: ["how do i report a scam", "report a scam", "where to report", "report page", "file a report", "signal a scam", "report fraud", "signaler"],
    answer:
      "You can file a confidential report on the Report a Scam page of this website. Describe what happened, attach any evidence you have, and you'll receive a reference number. Reporting helps GLOPROFAS track scam patterns and warn the community. For urgent financial matters, also contact your bank immediately.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "nav-report-fr",
    intent: "nav",
    locale: "fr",
    triggers: ["comment signaler", "signaler une arnaque", "signaler une escroquerie", "ou signaler", "où signaler", "page de signalement", "deposer un signalement", "déposer un signalement", "portefeuille perdu"],
    answer:
      "Vous pouvez déposer un signalement confidentiel sur la page Signaler une arnaque de ce site. Décrivez ce qui s'est passé, joignez vos preuves, et vous recevrez un numéro de référence. Le signalement aide GLOPROFAS à suivre les schémas d'arnaques et à alerter la communauté. En cas d'urgence financière, contactez aussi immédiatement votre banque.",
    enabled: true,
    priority: 95,
    hits: 0,
  },
  {
    slug: "nav-resources-en",
    intent: "nav",
    locale: "en",
    triggers: ["where are your resources", "checklists", "articles", "videos", "resource centre", "resource center", "guides", "where can i learn more", "documentation"],
    answer:
      "The Resource Centre has everything: practical guides by scam type, downloadable checklists (banking, mobile money, online shopping, identity theft and more), awareness videos and a reporting directory by country. You'll also find the scam-message checker under Check a Message.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "nav-resources-fr",
    intent: "nav",
    locale: "fr",
    triggers: ["ou trouver vos ressources", "où trouver vos ressources", "listes de controle", "listes de contrôle", "articles", "videos", "vidéos", "centre de ressources", "guides", "apprendre", "documentation"],
    answer:
      "Le Centre de ressources contient tout : des guides pratiques par type d'arnaque, des listes de contrôle téléchargeables (banque, mobile money, achats en ligne, vol d'identité et plus), des vidéos de sensibilisation et un répertoire de signalement par pays. Vous trouverez aussi le vérificateur de messages suspects dans la section Vérifier un message.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "nav-checker-en",
    intent: "nav",
    locale: "en",
    triggers: ["check a message", "message checker", "verify a message", "check this message", "scam checker", "is this message a scam", "check an offer"],
    answer:
      "Use the Check a Message page: paste the suspicious message or offer you received and the checker will analyse it against known scam indicators and warning signs. If you'd rather, you can also paste it here and I'll walk you through the warning signs.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
  {
    slug: "nav-checker-fr",
    intent: "nav",
    locale: "fr",
    triggers: ["verifier un message", "vérifier un message", "verificateur", "vérificateur", "ce message est-il une arnaque", "analyser un message", "examiner un message"],
    answer:
      "Utilisez la page Vérifier un message : collez le message ou l'offre suspect que vous avez reçu et le vérificateur l'analysera selon les indicateurs d'arnaques connus et les signes d'alerte. Vous pouvez aussi le coller ici et je vous expliquerai les signes d'alerte.",
    enabled: true,
    priority: 90,
    hits: 0,
  },
];

/** Idempotent seed of the knowledge base + config singleton. */
export async function ensureKbSeed(): Promise<void> {
  try {
    const count = await db.chatbotKnowledge.count();
    if (count === 0) {
      await db.chatbotKnowledge.createMany({
        data: KB_SEED.map((e) => ({
          slug: e.slug,
          intent: e.intent,
          locale: e.locale,
          triggers: JSON.stringify(e.triggers),
          answer: e.answer,
          enabled: e.enabled,
          priority: e.priority,
        })),
      });
    }
  } catch {
    /* DB unavailable — corpus + defaults still serve */
  }
}

function rowToEntry(r: {
  slug: string;
  intent: string;
  locale: string;
  triggers: string;
  answer: string;
  enabled: boolean;
  priority: number;
  hits: number;
}): KbEntry | null {
  let triggers: unknown;
  try {
    triggers = JSON.parse(r.triggers);
  } catch {
    triggers = [];
  }
  if (!Array.isArray(triggers)) return null;
  return {
    slug: r.slug,
    intent: r.intent,
    locale: r.locale === "fr" ? "fr" : "en",
    triggers: triggers.filter((t): t is string => typeof t === "string"),
    answer: r.answer,
    enabled: r.enabled,
    priority: r.priority,
    hits: r.hits,
  };
}

/** Load all enabled KB entries (with graceful DB-unavailable fallback). */
export async function loadKb(): Promise<KbEntry[]> {
  try {
    const rows = await db.chatbotKnowledge.findMany({ where: { enabled: true } });
    return rows.map(rowToEntry).filter((e): e is KbEntry => e !== null);
  } catch {
    return KB_SEED;
  }
}

/**
 * Match a query against KB entries for a locale. Returns the best entry with
 * a normalised score (0..1): exact trigger substring match counts fully,
 * token overlap scales with coverage of the trigger's words.
 */
export function matchKb(
  query: string,
  locale: Locale,
  kb: KbEntry[]
): { entry: KbEntry; score: number } | null {
  const q = normalise(query);
  if (!q) return null;
  let best: { entry: KbEntry; score: number; trigLen: number } | null = null;

  for (const e of kb) {
    if (e.locale !== locale || !e.enabled || e.triggers.length === 0) continue;
    let score = 0;
    let trigLen = 0;
    for (const trig of e.triggers) {
      const t = normalise(trig);
      if (!t) continue;
      let s = 0;
      if (q === t) {
        s = 1;
      } else if (q.includes(t) && t.length >= 4) {
        s = 0.92;
      } else if (t.includes(q) && q.length >= 6) {
        s = 0.8;
      } else {
        // token coverage: fraction of trigger tokens present as whole words
        // in the query. Word-level equality — substring matching would let
        // "they" match the trigger "hey" (observed false positive).
        const tTokens = t.split(/\s+/).filter((w) => w.length > 2);
        if (tTokens.length > 0) {
          const qWords = new Set(q.split(/\s+/));
          const covered =
            tTokens.filter((w) => qWords.has(w)).length / tTokens.length;
          if (covered >= 0.8) s = covered * 0.75;
        }
      }
      // Same score → keep the longer (more specific) trigger.
      if (s > score || (s === score && t.length > trigLen)) {
        score = s;
        trigLen = t.length;
      }
    }
    if (
      score > 0 &&
      (!best ||
        score > best.score ||
        (score === best.score &&
          (trigLen > best.trigLen ||
            (trigLen === best.trigLen && e.priority > best.entry.priority))))
    ) {
      best = { entry: e, score, trigLen };
    }
  }
  return best ? { entry: best.entry, score: best.score } : null;
}

/** Count an KB hit (best effort). */
export async function recordKbHit(slug: string): Promise<void> {
  try {
    await db.chatbotKnowledge.update({
      where: { slug },
      data: { hits: { increment: 1 } },
    });
  } catch {
    /* non-critical */
  }
}

/** Grounding block string for the AI providers (cites sources). */
export function groundingBlock(hits: GroundingSource[], maxChars = 1200): string {
  const usable = hits.slice(0, 4);
  if (usable.length === 0) return "";
  const lines = usable.map(
    (h, i) => `[${i + 1}] ${h.title} (${h.href}): ${"text" in h ? (h as ScoredHit).text.slice(0, 300) : ""}`
  );
  const block = `\n\nGLOPROFAS CONTEXT BLOCKS (cite titles when used):\n${lines.join("\n")}`;
  return block.slice(0, maxChars);
}
