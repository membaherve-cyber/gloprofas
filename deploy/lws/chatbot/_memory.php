<?php
/**
 * Oskie conversation memory (LWS PHP layer) — visitor-isolated
 * conversations stored as JSON files with a rolling summary and a
 * sliding message window. Secrets are scrubbed before persistence.
 */

declare(strict_types=1);

/* ---------------- sentence utilities ---------------- */

function chatbot_split_sentences(string $text): array {
    $text = trim((string) preg_replace('/\s+/u', ' ', $text));
    if ($text === '') return [];
    // Split after sentence enders followed by whitespace + capital/digit/quote/paren.
    $parts = preg_split('/(?<=[.!?\x{2026}])\s+(?=[A-ZÀ-Ý0-9«"\'(])/u', $text) ?: [];
    $out = [];
    foreach ($parts as $p) {
        $p = trim($p);
        if (mb_len($p) > 8) $out[] = $p;
    }
    return $out;
}

/** Rolling extractive summary — zero API tokens (mirrors rollSummary()). */
function chatbot_roll_summary(string $previousSummary, array $turns, int $maxSentences): string {
    $combined = $previousSummary;
    foreach ($turns as $t) {
        $combined .= ' ' . ($t['role'] === 'user' ? 'Visitor asked: ' : 'Assistant: ') . $t['content'];
    }
    $sentences = chatbot_split_sentences($combined);
    if (count($sentences) === 0) return $previousSummary;
    $picked = [$sentences[0]];
    if ($maxSentences > 1) {
        $tail = array_slice($sentences, -($maxSentences - 1));
        foreach ($tail as $s) {
            if (!in_array($s, $picked, true)) $picked[] = $s;
        }
    }
    return mb_substr(implode(' ', array_slice($picked, 0, $maxSentences)), 0, 420);
}

/* ---------------- conversation lifecycle ---------------- */

function chatbot_generate_id(): string {
    $bytes = random_bytes(12);
    return 'c' . bin2hex($bytes);
}

/**
 * Load this visitor's active conversation or create one.
 * TTL-expired conversations are closed first.
 *
 * @return array{id:string, locale:string, summary:string, status:string}
 */
function chatbot_get_or_create_conversation(string $visitorKey, ?string $conversationId, string $locale, int $ttlHours): array {
    chatbot_expire_old_conversations($ttlHours);

    if ($conversationId !== null) {
        $conv = chatbot_conv_load($conversationId);
        if ($conv !== null && ($conv['visitorKey'] ?? '') === $visitorKey) {
            $expired = (time() - (int) ($conv['lastAt'] ?? 0)) > $ttlHours * 3600;
            if (($conv['status'] ?? '') === 'active' && !$expired) {
                return [
                    'id' => (string) $conv['id'],
                    'locale' => ($conv['locale'] ?? 'en') === 'fr' ? 'fr' : 'en',
                    'summary' => (string) ($conv['summary'] ?? ''),
                    'status' => 'active',
                ];
            }
        }
    }

    // Reuse the visitor's still-active conversation when the id was lost.
    $active = chatbot_find_active_for_visitor($visitorKey);
    if ($active !== null && (time() - (int) ($active['lastAt'] ?? 0)) <= $ttlHours * 3600) {
        return [
            'id' => (string) $active['id'],
            'locale' => ($active['locale'] ?? 'en') === 'fr' ? 'fr' : 'en',
            'summary' => (string) ($active['summary'] ?? ''),
            'status' => 'active',
        ];
    }

    $now = time();
    $new = [
        'id' => chatbot_generate_id(),
        'visitorKey' => $visitorKey,
        'locale' => $locale,
        'summary' => '',
        'status' => 'active',
        'messageCount' => 0,
        'createdAt' => $now,
        'lastAt' => $now,
        'messages' => [],
    ];
    chatbot_conv_save($new);
    return ['id' => $new['id'], 'locale' => $locale, 'summary' => '', 'status' => 'active'];
}

/** Close a conversation (visitor reset). True when it belonged to this visitor. */
function chatbot_close_conversation(string $visitorKey, string $conversationId): bool {
    $conv = chatbot_conv_load($conversationId);
    if ($conv === null || ($conv['visitorKey'] ?? '') !== $visitorKey) return false;
    $conv['status'] = 'closed';
    chatbot_conv_save($conv);
    return true;
}

/** Recent messages (sliding-window input), oldest first. */
function chatbot_recent_messages(string $conversationId, int $window): array {
    $conv = chatbot_conv_load($conversationId);
    if ($conv === null) return [];
    $messages = $conv['messages'] ?? [];
    if (!is_array($messages)) return [];
    return array_slice($messages, -$window);
}

/** The last assistant message (for follow-up handling). */
function chatbot_previous_assistant(string $conversationId): ?string {
    $messages = chatbot_recent_messages($conversationId, 1);
    foreach ($messages as $m) {
        if (($m['role'] ?? '') === 'assistant') return (string) $m['content'];
    }
    return null;
}

/**
 * Persist the exchange (secrets scrubbed), refresh the rolling summary
 * and bump counters.
 *
 * @param array{content:string, engine:string, model?:?string, sources:array, latencyMs:int} $assistant
 */
function chatbot_append_exchange(string $conversationId, string $locale, string $userText, array $assistant, int $summarySentences): void {
    $conv = chatbot_conv_load($conversationId);
    if ($conv === null) return;

    $now = time();
    $conv['messages'][] = [
        'role' => 'user',
        'content' => mb_substr(chatbot_scrub_secrets($userText), 0, 4000),
        'engine' => 'local',
        'at' => $now,
    ];
    $conv['messages'][] = [
        'role' => 'assistant',
        'content' => mb_substr(chatbot_scrub_secrets($assistant['content']), 0, 6000),
        'engine' => $assistant['engine'],
        'model' => $assistant['model'] ?? null,
        'sources' => $assistant['sources'],
        'latencyMs' => (int) $assistant['latencyMs'],
        'at' => $now,
    ];

    $turns = array_map(
        static fn($m) => ['role' => (string) $m['role'], 'content' => (string) $m['content']],
        array_slice($conv['messages'], -8)
    );
    $conv['summary'] = chatbot_roll_summary((string) ($conv['summary'] ?? ''), $turns, $summarySentences);
    $conv['locale'] = $locale;
    $conv['messageCount'] = (int) ($conv['messageCount'] ?? 0) + 2;
    $conv['lastAt'] = $now;
    chatbot_conv_save($conv);
}
