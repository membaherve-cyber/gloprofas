<?php
/**
 * Oskie local intelligence engine (LWS PHP layer) — the first processing
 * layer. Language detection, money-lost guidance, KB matching with
 * confidence scoring and simple follow-ups. Mirrors local-engine.ts.
 */

declare(strict_types=1);

/* ---------------- language detection ---------------- */

function chatbot_fr_markers(): array {
    return ['le','la','les','des','une','un','du','est','que','qui','quoi',
        'comment','pourquoi','quand','où','ou','dans','avec','pour','je',
        'tu','vous','nous','mon','ma','mes','ce','cette','ces',"c'est",
        'arnaque','escroquerie','escroc','argent','virement','merci',
        'bonjour','salut','bonsoir',"s'il",'vous-plait','svp','faux',
        'numero','numéro','message','paiement','payer','recu'];
}

function chatbot_en_markers(): array {
    return ['the','is','are','was','were','what','how','why','when','where',
        'who','can','you','your','me','my','this','that','these','those',
        'scam','scammer','money','transfer','payment','pay','hello','hi',
        'thanks','thank','please','help','should','would','could','does',
        'did','have','has','about','there','they','them'];
}

function chatbot_detect_language(string $text, string $fallback = 'en'): string {
    $t = lower($text);
    if (preg_match('/[àâçéèêëîïôùûüœ]/i', $t)) return 'fr';
    $words = preg_split('/[\s]+/', trim((string) preg_replace("/[^a-zà-ÿ'\\s]/u", ' ', $t)) ?: '') ?: [];
    $fr = 0; $en = 0;
    foreach ($words as $w) {
        if (in_array($w, chatbot_fr_markers(), true)) $fr++;
        if (in_array($w, chatbot_en_markers(), true)) $en++;
    }
    if ($fr > $en) return 'fr';
    if ($en > $fr) return 'en';
    return $fallback;
}

/* ---------------- follow-ups + intents ---------------- */

function chatbot_is_followup(string $text): bool {
    $t = trim($text);
    if (mb_len($t) > 80) return false;
    return (bool) preg_match('/^(yes|yeah|yep|ok|okay|oui|ouais|d\'accord|daccord|bien sur|bien sûr|more|tell me more|continue|go on|plus|encore|continuez|davantage)\b/i', $t);
}

function chatbot_detect_intent(string $text, ?string $kbIntent = null): string {
    static $kbIntents = ['greeting','thanks','about','mission','services','sessions','limitations','contact','nav'];
    if ($kbIntent !== null && in_array($kbIntent, $kbIntents, true)) return $kbIntent;
    $t = lower($text);
    $verbEn = preg_match('/\b(sent|paid|transfer(?:red)?|wired|lost)\b/i', $t) === 1;
    $verbFr = preg_match('/(envoyé|envoyee|versé|verse|payé|paye|viré|vire|perdu|perdre|transféré|transfere)/iu', $t) === 1;
    $money = preg_match('/(money|funds|payment|argent|somme|paiement|euros?|dollars?|fcfa|xaf|francs)/iu', $t) === 1;
    if (($verbEn || $verbFr) && $money) {
        return 'money-lost';
    }
    return 'general';
}

/* ---------------- money-lost guidance ---------------- */

function chatbot_money_lost_guidance(string $locale): string {
    if ($locale === 'fr') {
        return "Si vous avez déjà envoyé de l'argent, agissez vite :\n"
            . "1. Contactez immédiatement votre banque ou votre opérateur de mobile money par son canal officiel pour signaler la transaction et tenter un rappel (chargeback ou opposition).\n"
            . "2. Changez les mots de passe que vous avez pu partager et sécurisez vos comptes (activez la double authentification).\n"
            . "3. Conservez toutes les preuves : captures d'écran, numéros, reçus, identités des contacts.\n"
            . "4. Signalez aux autorités compétentes et sur la page Signaler une arnaque de ce site — cela aide GLOPROFAS à alerter les autres.\n"
            . "Attention : ne payez jamais de frais pour « récupérer » des fonds — c'est souvent une seconde arnaque. GLOPROFAS ne mène pas d'enquêtes et ne peut pas récupérer les fonds, mais l'éducation et le signalement protègent la communauté.";
    }
    return "If you already sent money, act fast:\n"
        . "1. Contact your bank or mobile-money provider immediately through its official channel to report the transaction and request a reversal or chargeback.\n"
        . "2. Change any passwords you may have shared and secure your accounts (turn on two-factor authentication).\n"
        . "3. Keep all evidence: screenshots, numbers, receipts, the contact's identity.\n"
        . "4. Report to the competent authorities and on this site's Report a Scam page — it helps GLOPROFAS warn others.\n"
        . "Warning: never pay a fee to 'recover' funds — that is usually a second scam. GLOPROFAS does not conduct investigations and cannot recover funds, but education and reporting protect the community.";
}

/* ---------------- deterministic corpus guidance (fallback layer) ---------------- */

function chatbot_corpus_guidance(string $locale, ?array $top): string {
    if ($locale === 'fr') {
        $parts = ["Voici ce que dit l'accompagnement GLOPROFAS :"];
        if ($top !== null) {
            $parts[] = "\n" . $top['title'] . ' — ' . mb_substr($top['text'], 0, 260);
        } else {
            $parts[] = "\nLa plupart des arnaques suivent le même schéma : un contact inattendu, une pression pour agir vite, une demande de paiement ou de code, puis le silence. Faites une pause et vérifiez par un canal officiel que vous connaissez déjà.";
        }
        $parts[] = "\nVous pouvez signaler ce qui s'est passé de manière confidentielle sur la page Signaler une arnaque. Ceci est un accompagnement éducatif général, pas un conseil juridique ou financier.";
        return implode(' ', $parts);
    }
    $parts = ['Here is what GLOPROFAS guidance says:'];
    if ($top !== null) {
        $parts[] = "\n" . $top['title'] . ' — ' . mb_substr($top['text'], 0, 260);
    } else {
        $parts[] = "\nMost scams follow the same pattern: an unexpected contact, engineered pressure to act fast, a payment or code request, then silence. Pause before acting and verify through an official channel you already know.";
    }
    $parts[] = "\nYou can report what happened confidentially on the Report a Scam page. This is general educational guidance, not legal or financial advice.";
    return implode(' ', $parts);
}

/* ---------------- the local engine ---------------- */

/**
 * Try to answer entirely locally. Returns null when confidence is below
 * the threshold — the gateway then escalates to an AI provider.
 *
 * @return array{answer:string, intent:string, confidence:float, sources:array}|null
 */
function chatbot_answer_locally(string $message, string $locale, array $kb, ?string $previousAssistant, float $threshold): ?array {
    // 1) Money-lost situations always get the responsible local guidance.
    // No trailing \b for French verbs: accented characters don't form
    // ASCII word boundaries, so substring matching is used instead.
    $verbEn = preg_match('/\b(sent|paid|transfer(?:red)?|wired|lost)\b/i', $message) === 1;
    $verbFr = preg_match('/(envoyé|envoyee|versé|verse|payé|paye|viré|vire|perdu|perdre|transféré|transfere)/iu', $message) === 1;
    $money = preg_match('/(money|funds|payment|argent|somme|paiement|euros?|dollars?|fcfa|xaf|francs)/iu', $message) === 1;
    if (($verbEn || $verbFr) && $money) {
        $strong = array_slice(chatbot_search_corpus($message), 0, 2);
        $sources = array_map(static fn($h) => ['title' => $h['title'], 'href' => $h['href']], $strong);
        return [
            'answer' => chatbot_money_lost_guidance($locale),
            'intent' => 'money-lost',
            'confidence' => 0.97,
            'sources' => $sources,
        ];
    }

    // 2) KB match with strong trigger confidence.
    $match = chatbot_match_kb($message, $locale, $kb);
    if ($match !== null && $match['score'] >= 0.8) {
        $sources = [];
        foreach (array_slice(chatbot_search_corpus($message), 0, 2) as $h) {
            $sources[] = ['title' => $h['title'], 'href' => $h['href']];
        }
        return [
            'answer' => (string) $match['entry']['answer'],
            'intent' => chatbot_detect_intent($message, (string) $match['entry']['intent']),
            'confidence' => min(0.98, 0.8 + $match['score'] * 0.18),
            'sources' => $sources,
        ];
    }

    // 3) Simple follow-ups invite specifics when a previous answer exists.
    if (chatbot_is_followup($message) && $previousAssistant !== null && $previousAssistant !== '') {
        return [
            'answer' => $locale === 'fr'
                ? "Bien sûr — pour que je puisse vous aider au mieux : s'agit-il d'un message reçu, d'une offre reçue, d'un paiement déjà effectué ou d'une autre situation ? Décrivez-la en une phrase et je vous indiquerai les signes d'alerte et les prochaines étapes."
                : "Of course — to help you best: is this about a message you received, an offer, a payment you already made, or another situation? Describe it in one sentence and I'll walk you through the warning signs and next steps.",
            'intent' => 'general',
            'confidence' => 0.7,
            'sources' => [],
        ];
    }

    // 4) Below threshold — escalate to a provider.
    if ($match === null || $match['score'] < $threshold) return null;

    $sources = [];
    foreach (array_slice(chatbot_search_corpus($message), 0, 2) as $h) {
        $sources[] = ['title' => $h['title'], 'href' => $h['href']];
    }
    return [
        'answer' => (string) $match['entry']['answer'],
        'intent' => chatbot_detect_intent($message, (string) $match['entry']['intent']),
        'confidence' => $match['score'],
        'sources' => $sources,
    ];
}
