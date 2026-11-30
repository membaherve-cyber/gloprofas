<?php
/**
 * Oskie AI gateway (LWS PHP layer) — provider-independent orchestration.
 *
 * Routing per request:
 *   1. sanitise + detect language + assess injection
 *   2. load visitor-isolated conversation memory
 *   3. duplicate check (same conversation, short window)
 *   4. LOCAL intelligence engine (zero API tokens when confident)
 *   5. Groq — model fallback chain, circuit-breaker aware
 *   6. Gemini — secondary provider, circuit-breaker aware
 *   7. deterministic local fallback (always available)
 *
 * The circuit breaker (closed/open/half-open) is file-backed so it
 * survives requests on shared hosting; backoff uses full jitter.
 */

declare(strict_types=1);

/* ---------------- circuit breaker ---------------- */

function chatbot_health_file(): string {
    return chatbot_dir() . '/health.json';
}

function chatbot_breaker_init(string $provider, array $opts): array {
    $data = chatbot_read_json(chatbot_health_file()) ?? [];
    if (!isset($data[$provider]) || !is_array($data[$provider])) {
        $data[$provider] = [
            'state' => 'closed',
            'consecutiveFailures' => 0,
            'openedAt' => 0,
            'cooldownMs' => (int) ($opts['cooldownSec'] * 1000),
        ];
        chatbot_write_json(chatbot_health_file(), $data);
    }
    return $data[$provider];
}

/** null = allowed; true = open (blocked). */
function chatbot_breaker_allows(string $provider, array $opts): bool {
    $b = chatbot_breaker_init($provider, $opts);
    if ($b['state'] === 'closed') return true;
    if ($b['state'] === 'open') {
        if ((time() * 1000) - (int) $b['openedAt'] >= (int) $b['cooldownMs']) {
            // half-open: allow a single probe.
            chatbot_update_json(chatbot_health_file(), function (array $data) use ($provider) {
                if (isset($data[$provider])) $data[$provider]['state'] = 'half-open';
                return $data;
            });
            return true;
        }
        return false;
    }
    return true; // half-open
}

function chatbot_breaker_success(string $provider, array $opts): void {
    chatbot_update_json(chatbot_health_file(), function (array $data) use ($provider, $opts) {
        $data[$provider] = [
            'state' => 'closed',
            'consecutiveFailures' => 0,
            'openedAt' => 0,
            'cooldownMs' => (int) ($opts['cooldownSec'] * 1000),
        ];
        return $data;
    });
}

function chatbot_breaker_failure(string $provider, array $opts): void {
    chatbot_update_json(chatbot_health_file(), function (array $data) use ($provider, $opts) {
        $b = $data[$provider] ?? ['state' => 'closed', 'consecutiveFailures' => 0, 'openedAt' => 0, 'cooldownMs' => (int) ($opts['cooldownSec'] * 1000)];
        $b['consecutiveFailures'] = (int) ($b['consecutiveFailures'] ?? 0) + 1;
        if ($b['consecutiveFailures'] >= (int) $opts['failureThreshold']) {
            $b['state'] = 'open';
            $b['openedAt'] = time() * 1000;
            $b['cooldownMs'] = min((int) $b['cooldownMs'] * 2, (int) $opts['maxCooldownSec'] * 1000);
        }
        $data[$provider] = $b;
        return $data;
    });
}

function chatbot_breaker_states(): array {
    return chatbot_read_json(chatbot_health_file()) ?? [];
}

/* ---------------- backoff with full jitter ---------------- */

function chatbot_backoff_delay_ms(int $attempt, int $baseMs = 500, int $maxMs = 4000): int {
    $exp = min($baseMs * (2 ** $attempt), $maxMs);
    return (int) ($exp / 2 + random_int(0, (int) ($exp / 2)));
}

/* ---------------- gateway ---------------- */

/**
 * @return array{ok:true, result:array{answer:string, engine:string, model:?string, sources:array, intent:string, locale:string}, conversationId:string, duplicate:bool}
 *     |array{ok:false, error:string, fields?:array}
 */
function chatbot_run(array $req): array {
    $config = chatbot_config();
    $limits = $config['limits'];

    $message = chatbot_sanitize_user_text($req['message'] ?? null, (int) $limits['messageMaxChars']);
    $locale = (($req['locale'] ?? '') === 'fr') ? 'fr' : 'en';
    if (mb_len($message) < 2) {
        return ['ok' => false, 'error' => 'validation', 'fields' => ['message' => 'too_short']];
    }

    $visitorId = chatbot_valid_visitor_id($req['visitorId'] ?? null);
    if ($visitorId === null) {
        return ['ok' => false, 'error' => 'validation', 'fields' => ['visitorId' => 'invalid']];
    }
    $visitorKey = chatbot_visitor_key($visitorId);

    $conversationId = null;
    if (is_string($req['conversationId'] ?? null)
        && mb_len($req['conversationId']) >= 10 && mb_len($req['conversationId']) <= 64) {
        $conversationId = $req['conversationId'];
    }

    $conversation = chatbot_get_or_create_conversation(
        $visitorKey, $conversationId, $locale, (int) $limits['conversationTtlHours']
    );

    // Detected language: message first, then conversation, then hint.
    $detected = chatbot_detect_language($message, $conversation['locale'] !== '' ? $conversation['locale'] : $locale);

    $started = (int) (microtime(true) * 1000);

    // Duplicate check — same conversation only.
    $dup = chatbot_find_duplicate($conversation['id'], $message, (int) $limits['dedupeWindowSec']);
    if ($dup !== null) {
        return [
            'ok' => true,
            'duplicate' => true,
            'conversationId' => $conversation['id'],
            'result' => [
                'answer' => $dup['answer'],
                'engine' => in_array($dup['engine'], ['groq', 'gemini', 'fallback'], true) ? $dup['engine'] : 'local',
                'model' => null,
                'sources' => $dup['sources'],
                'intent' => 'duplicate',
                'locale' => $detected,
            ],
        ];
    }

    // Local intelligence engine — the first processing layer.
    $kb = chatbot_load_kb();
    $previousAssistant = chatbot_previous_assistant($conversation['id']);
    $local = chatbot_answer_locally(
        $message, $detected, $kb, $previousAssistant,
        (float) $limits['localConfidenceThreshold']
    );

    if ($local !== null) {
        $latency = (int) (microtime(true) * 1000) - $started;
        chatbot_record_local_usage('local', (string) $local['intent'], $latency);
        chatbot_remember_answer($conversation['id'], $message, (string) $local['answer'], $local['sources'], 'local');
        chatbot_append_exchange($conversation['id'], $detected, $message, [
            'content' => (string) $local['answer'],
            'engine' => 'local',
            'model' => null,
            'sources' => $local['sources'],
            'latencyMs' => $latency,
        ], (int) $limits['summarySentences']);
        return [
            'ok' => true,
            'duplicate' => false,
            'conversationId' => $conversation['id'],
            'result' => [
                'answer' => (string) $local['answer'],
                'engine' => 'local',
                'model' => null,
                'sources' => $local['sources'],
                'intent' => (string) $local['intent'],
                'locale' => $detected,
            ],
        ];
    }

    /* ------- AI providers (local confidence insufficient) ------- */

    $corpus = chatbot_search_corpus($message);
    $grounding = chatbot_grounding_block($corpus);
    $sources = [];
    foreach (array_slice($corpus, 0, 3) as $h) {
        $sources[] = ['title' => $h['title'], 'href' => $h['href']];
    }

    $history = array_map(
        static fn($m) => ['role' => (string) $m['role'], 'content' => (string) $m['content']],
        chatbot_recent_messages($conversation['id'], (int) $limits['historyWindow'])
    );

    $systemPrompt = chatbot_system_prompt_base();
    if (($config['extraInstructions'] ?? '') !== '') {
        $systemPrompt .= "\n" . $config['extraInstructions'];
    }

    $prompt = chatbot_build_prompt(
        $systemPrompt, $grounding, (string) $conversation['summary'], $history,
        chatbot_wrap_user_content($message), (int) $limits['inputTokenBudget']
    );

    $intent = chatbot_detect_intent($message);
    $cbOpts = $config['circuitBreaker'];
    $estimated = (int) $prompt['estimatedInputTokens'] + (int) $limits['outputMaxTokens'];

    $success = null;   // ['engine'=>, 'model'=>, 'result'=>]
    $failureCodes = [];

    /* ---- Groq (primary, model fallback chain) ---- */
    $groqCfg = $config['providers']['groq'];
    $groqKey = chatbot_groq_key();
    if ($success === null && $groqCfg['enabled'] && $groqKey !== null && chatbot_breaker_allows('groq', $cbOpts)) {
        $admission = chatbot_can_use_provider('groq', $estimated, $config['quotas']['groq'], (int) $config['quotas']['safetyBufferPct']);
        if ($admission['ok']) {
            $lastResult = null;
            foreach ($groqCfg['models'] as $model) {
                $modelAdmission = chatbot_can_use_provider('groq', $estimated, $config['quotas']['groq'], (int) $config['quotas']['safetyBufferPct']);
                if (!$modelAdmission['ok']) {
                    if ($modelAdmission['reason'] === 'rpd' || $modelAdmission['reason'] === 'tpd') {
                        chatbot_mark_daily_exhausted('groq');
                    }
                    break;
                }
                $attempt = 0;
                while ($attempt <= (int) $groqCfg['maxRetries']) {
                    $result = chatbot_call_groq([
                        'apiKey' => $groqKey,
                        'baseUrl' => (string) $groqCfg['baseUrl'],
                        'model' => (string) $model,
                        'systemPrompt' => $prompt['systemPrompt'],
                        'summary' => $prompt['summary'],
                        'history' => $prompt['history'],
                        'question' => $prompt['currentQuestion'],
                        'maxOutputTokens' => (int) $limits['outputMaxTokens'],
                        'timeoutMs' => (int) $groqCfg['timeoutMs'],
                    ]);
                    if (isset($result['rateHeaders']) && is_array($result['rateHeaders'])) {
                        chatbot_observe_rate_headers('groq', $result['rateHeaders']);
                    }

                    if ($result['ok']) {
                        chatbot_record_provider_usage('groq', (string) $model, $intent, $result['usage'] ?? null, (int) $prompt['estimatedInputTokens'], true, null, (int) $result['latencyMs']);
                        chatbot_breaker_success('groq', $cbOpts);
                        $success = ['engine' => 'groq', 'model' => (string) $model, 'result' => $result];
                        break 2;
                    }

                    chatbot_record_provider_usage('groq', (string) $model, $intent, $result['usage'] ?? null, (int) $prompt['estimatedInputTokens'], false, (string) ($result['errorCode'] ?? 'error'), (int) $result['latencyMs']);

                    // Hard errors: never retry within the provider.
                    if (($result['errorKind'] ?? '') === 'auth') {
                        chatbot_breaker_failure('groq', $cbOpts);
                        $failureCodes[] = 'groq:' . ($result['errorCode'] ?? 'auth');
                        break 2;
                    }
                    if (($result['errorKind'] ?? '') === 'rate') {
                        chatbot_mark_daily_exhausted('groq');
                        chatbot_breaker_failure('groq', $cbOpts);
                        $failureCodes[] = 'groq:' . ($result['errorCode'] ?? 'rate');
                        break 2;
                    }

                    $lastResult = $result;
                    $attempt++;
                    if ($attempt <= (int) $groqCfg['maxRetries']) {
                        usleep(chatbot_backoff_delay_ms($attempt) * 1000);
                    }
                }
                // transient/invalid on this model → try the next model in the chain
            }
            if ($success === null) {
                if ($lastResult !== null) {
                    chatbot_breaker_failure('groq', $cbOpts);
                    $failureCodes[] = 'groq:' . ($lastResult['errorCode'] ?? 'error');
                } else {
                    $failureCodes[] = 'groq:unavailable';
                }
            }
        } else {
            if ($admission['reason'] === 'rpd' || $admission['reason'] === 'tpd') {
                chatbot_mark_daily_exhausted('groq');
            }
            $failureCodes[] = 'groq:quota_' . $admission['reason'];
        }
    } elseif ($success === null && $groqCfg['enabled'] && $groqKey === null) {
        $failureCodes[] = 'groq:no_key';
    }

    /* ---- Gemini (secondary) ---- */
    $geminiCfg = $config['providers']['gemini'];
    $geminiKey = chatbot_gemini_key();
    if ($success === null && $geminiCfg['enabled'] && $geminiKey !== null && chatbot_breaker_allows('gemini', $cbOpts)) {
        $admission = chatbot_can_use_provider('gemini', $estimated, $config['quotas']['gemini'], (int) $config['quotas']['safetyBufferPct']);
        if ($admission['ok']) {
            $attempt = 0;
            $lastResult = null;
            while ($attempt <= (int) $geminiCfg['maxRetries']) {
                $result = chatbot_call_gemini([
                    'apiKey' => $geminiKey,
                    'baseUrl' => (string) $geminiCfg['baseUrl'],
                    'model' => (string) $geminiCfg['model'],
                    'systemPrompt' => $prompt['systemPrompt'],
                    'summary' => $prompt['summary'],
                    'history' => $prompt['history'],
                    'question' => $prompt['currentQuestion'],
                    'maxOutputTokens' => (int) $limits['outputMaxTokens'],
                    'timeoutMs' => (int) $geminiCfg['timeoutMs'],
                ]);

                if ($result['ok']) {
                    chatbot_record_provider_usage('gemini', (string) $geminiCfg['model'], $intent, $result['usage'] ?? null, (int) $prompt['estimatedInputTokens'], true, null, (int) $result['latencyMs']);
                    chatbot_breaker_success('gemini', $cbOpts);
                    $success = ['engine' => 'gemini', 'model' => (string) $geminiCfg['model'], 'result' => $result];
                    break;
                }

                chatbot_record_provider_usage('gemini', (string) $geminiCfg['model'], $intent, $result['usage'] ?? null, (int) $prompt['estimatedInputTokens'], false, (string) ($result['errorCode'] ?? 'error'), (int) $result['latencyMs']);

                if (in_array(($result['errorKind'] ?? ''), ['auth', 'rate'], true)) {
                    chatbot_breaker_failure('gemini', $cbOpts);
                    if (($result['errorKind'] ?? '') === 'rate') chatbot_mark_daily_exhausted('gemini');
                    $failureCodes[] = 'gemini:' . ($result['errorCode'] ?? 'error');
                    break;
                }

                $lastResult = $result;
                $attempt++;
                if ($attempt <= (int) $geminiCfg['maxRetries']) {
                    usleep(chatbot_backoff_delay_ms($attempt) * 1000);
                }
            }
            if ($success === null && $lastResult !== null && !in_array('gemini:' . ($lastResult['errorCode'] ?? 'error'), $failureCodes, true)) {
                chatbot_breaker_failure('gemini', $cbOpts);
                $failureCodes[] = 'gemini:' . ($lastResult['errorCode'] ?? 'error');
            }
        } else {
            if ($admission['reason'] === 'rpd' || $admission['reason'] === 'tpd') {
                chatbot_mark_daily_exhausted('gemini');
            }
            $failureCodes[] = 'gemini:quota_' . $admission['reason'];
        }
    } elseif ($success === null && $geminiCfg['enabled'] && $geminiKey === null) {
        $failureCodes[] = 'gemini:no_key';
    }

    /* ------- response assembly ------- */

    if ($success !== null) {
        $answer = (string) $success['result']['text'];
        $engine = $success['engine'];
        $model = $success['model'];
    } else {
        $answer = chatbot_corpus_guidance($detected, $corpus[0] ?? null);
        $engine = 'fallback';
        $model = null;
    }

    $latency = (int) (microtime(true) * 1000) - $started;

    chatbot_remember_answer($conversation['id'], $message, $answer, $sources, $engine);
    chatbot_append_exchange($conversation['id'], $detected, $message, [
        'content' => $answer,
        'engine' => $engine,
        'model' => $model,
        'sources' => $sources,
        'latencyMs' => $latency,
    ], (int) $limits['summarySentences']);

    if ($engine === 'fallback') {
        chatbot_record_local_usage('fallback', $intent, $latency);
    }

    return [
        'ok' => true,
        'duplicate' => false,
        'conversationId' => $conversation['id'],
        'result' => [
            'answer' => $answer,
            'engine' => $engine,
            'model' => $model,
            'sources' => $sources,
            'intent' => $intent,
            'locale' => $detected,
        ],
    ];
}

/** Reset action: close the conversation (visitor-initiated). */
function chatbot_reset($visitorId, $conversationId): bool {
    $vid = chatbot_valid_visitor_id($visitorId);
    if ($vid === null || !is_string($conversationId) || mb_len($conversationId) < 10) {
        return false;
    }
    chatbot_clear_dedupe_for($conversationId);
    return chatbot_close_conversation(chatbot_visitor_key($vid), $conversationId);
}
