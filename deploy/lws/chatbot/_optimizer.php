<?php
/**
 * Oskie token optimisation middleware (LWS PHP layer) — input budget
 * with graceful context reduction and short-window deduplication
 * (same conversation only). Mirrors optimizer.ts.
 */

declare(strict_types=1);

/** Rough token estimate (~4 chars/token) for budgeting only. */
function chatbot_estimate_tokens(string $text): int {
    return (int) ceil(mb_len($text) / 4);
}

/**
 * Assemble the request inside the input token budget.
 * Never dropped: current question + system prompt. Dropped in order:
 * oldest history, then the rolling summary.
 *
 * @return array{systemPrompt:string, history:array, summary:string, currentQuestion:string, estimatedInputTokens:int, reduced:bool}
 */
function chatbot_build_prompt(string $systemPrompt, string $grounding, string $summary, array $history, string $question, int $inputTokenBudget): array {
    $questionTokens = chatbot_estimate_tokens($question);
    $systemTokens = chatbot_estimate_tokens($systemPrompt);
    $groundingTokens = chatbot_estimate_tokens($grounding);

    $budget = $inputTokenBudget - $questionTokens - $systemTokens - $groundingTokens - 16;
    $reduced = false;

    // Fit history (most recent first, drop the oldest when needed).
    $kept = [];
    for ($i = count($history) - 1; $i >= 0; $i--) {
        $t = chatbot_estimate_tokens((string) $history[$i]['content']);
        if ($budget - $t >= 0) {
            array_unshift($kept, $history[$i]);
            $budget -= $t;
        } else {
            $reduced = true;
        }
    }

    // The summary is optional context — drop it entirely if it doesn't fit.
    $summaryTokens = chatbot_estimate_tokens($summary);
    if ($summaryTokens > 0 && $budget - $summaryTokens < 0) {
        $summary = '';
        $reduced = true;
    }

    $historyTokens = 0;
    foreach ($kept as $t) $historyTokens += chatbot_estimate_tokens((string) $t['content']);

    return [
        'systemPrompt' => $systemPrompt,
        'history' => $kept,
        'summary' => $summary,
        'currentQuestion' => $question,
        'estimatedInputTokens' => $systemTokens + $groundingTokens + chatbot_estimate_tokens($summary) + $historyTokens + $questionTokens,
        'reduced' => $reduced,
    ];
}

/* ---------------- request deduplication (same conversation only) ---------------- */

function chatbot_normalise_question(string $text): string {
    $t = lower($text);
    $t = (string) preg_replace('/[^a-z0-9à-ÿ\s]/u', ' ', $t);
    return (string) preg_replace('/\s+/u', ' ', trim($t));
}

function chatbot_dedupe_file(): string {
    return chatbot_dir() . '/dedup.json';
}

/**
 * Identical repeated question inside the SAME conversation within the
 * window returns the cached answer (no provider call). Never shared
 * across conversations or visitors.
 *
 * @return array{answer:string, sources:array, engine:string}|null
 */
function chatbot_find_duplicate(string $conversationId, string $question, int $windowSec): ?array {
    $nq = chatbot_normalise_question($question);
    if (mb_len($nq) < 2) return null;
    $file = chatbot_dedupe_file();
    $data = chatbot_read_json($file) ?? [];
    $key = $conversationId . ':' . $nq;
    if (!isset($data[$key]) || !is_array($data[$key])) return null;
    $rec = $data[$key];
    if ((int) ($rec['at'] ?? 0) < time() - $windowSec) return null;
    return [
        'answer' => (string) ($rec['answer'] ?? ''),
        'sources' => is_array($rec['sources'] ?? null) ? $rec['sources'] : [],
        'engine' => (string) ($rec['engine'] ?? 'local'),
    ];
}

function chatbot_remember_answer(string $conversationId, string $question, string $answer, array $sources, string $engine): void {
    $nq = chatbot_normalise_question($question);
    if (mb_len($nq) < 2) return;
    $key = $conversationId . ':' . $nq;
    chatbot_update_json(chatbot_dedupe_file(), function (array $data) use ($key, $answer, $sources, $engine) {
        // Sweep expired entries opportunistically.
        $cutoff = time() - 120;
        foreach ($data as $k => $r) {
            if (is_array($r) && (int) ($r['at'] ?? 0) < $cutoff) unset($data[$k]);
        }
        if (count($data) > 400) $data = [];
        $data[$key] = ['answer' => $answer, 'sources' => $sources, 'engine' => $engine, 'at' => time()];
        return $data;
    });
}

function chatbot_clear_dedupe_for(string $conversationId): void {
    $file = chatbot_dedupe_file();
    if (!is_file($file)) return;
    chatbot_update_json($file, function (array $data) use ($conversationId) {
        $prefix = $conversationId . ':';
        foreach (array_keys($data) as $k) {
            if (is_string($k) && str_starts_with($k, $prefix)) unset($data[$k]);
        }
        return $data;
    });
}
