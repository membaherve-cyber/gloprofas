<?php
/**
 * Oskie quota manager (LWS PHP layer) — provider-agnostic request/token
 * accounting with a safety buffer below configured limits, capture of
 * provider rate-limit headers when available and a persisted usage
 * event log. Mirrors quota.ts.
 */

declare(strict_types=1);

function chatbot_quota_file(): string {
    return chatbot_dir() . '/quota.json';
}

function chatbot_today(): string {
    return gmdate('Y-m-d');
}

/** Provider rate-limit headers observed on the last response (file-backed). */
function chatbot_observe_rate_headers(string $provider, ?array $headers): void {
    if ($headers === null) return;
    chatbot_update_json(chatbot_dir() . '/observed.json', function (array $data) use ($provider, $headers) {
        $data[$provider] = [
            'remainingRequests' => $headers['remainingRequests'] ?? null,
            'remainingTokens' => $headers['remainingTokens'] ?? null,
            'at' => time(),
        ];
        return $data;
    });
}

function chatbot_observed_remaining(string $provider): ?array {
    static $cache = null;
    if ($cache === null) {
        $cache = chatbot_read_json(chatbot_dir() . '/observed.json') ?? [];
    }
    if (!isset($cache[$provider]) || !is_array($cache[$provider])) return null;
    $obs = $cache[$provider];
    if ((int) ($obs['at'] ?? 0) < time() - 60) return null;
    return $obs;
}

/** Record a completed provider call in all counters + the usage event log. */
function chatbot_record_provider_usage(string $provider, string $model, string $intent, ?array $usage, int $estimatedInputTokens, bool $success, ?string $errorCode, int $latencyMs): void {
    $tokens = 0;
    if (is_array($usage)) {
        $tokens = (int) ($usage['totalTokens'] ?? 0);
        if ($tokens === 0) {
            $tokens = (int) ($usage['promptTokens'] ?? 0) + (int) ($usage['completionTokens'] ?? 0);
        }
    }
    if ($tokens === 0) $tokens = $estimatedInputTokens;

    $today = chatbot_today();
    $file = chatbot_quota_file();
    chatbot_update_json($file, function (array $data) use ($provider, $tokens, $today) {
        $now = time();
        $minute = $data[$provider]['minute'] ?? null;
        if (!is_array($minute) || $now - (int) ($minute['startedAt'] ?? 0) >= 60) {
            $minute = ['requests' => 0, 'tokens' => 0, 'startedAt' => $now];
        }
        $minute['requests'] = (int) $minute['requests'] + 1;
        $minute['tokens'] = (int) $minute['tokens'] + $tokens;

        $day = $data[$provider]['days'][$today] ?? null;
        if (!is_array($day)) $day = ['requests' => 0, 'tokens' => 0, 'startedAt' => $now];
        $day['requests'] = (int) $day['requests'] + 1;
        $day['tokens'] = (int) $day['tokens'] + $tokens;

        $data[$provider]['minute'] = $minute;
        $data[$provider]['days'][$today] = $day;
        // Keep only the last 8 day buckets.
        if (isset($data[$provider]['days']) && is_array($data[$provider]['days']) && count($data[$provider]['days']) > 8) {
            krsort($data[$provider]['days']);
            $data[$provider]['days'] = array_slice($data[$provider]['days'], 0, 8, true);
        }
        return $data;
    });

    chatbot_record_usage_event([
        'provider' => $provider,
        'model' => $model,
        'intent' => $intent,
        'promptTokens' => is_array($usage) ? (int) ($usage['promptTokens'] ?? 0) : 0,
        'completionTokens' => is_array($usage) ? (int) ($usage['completionTokens'] ?? 0) : 0,
        'totalTokens' => $tokens,
        'cachedTokens' => is_array($usage) ? (int) ($usage['cachedTokens'] ?? 0) : 0,
        'success' => $success,
        'errorCode' => $errorCode,
        'latencyMs' => $latencyMs,
        'day' => $today,
        'at' => time(),
    ]);

    // Provider-observed near-exhaustion blocks the minute window immediately.
    $obs = chatbot_observed_remaining($provider);
    if ($obs !== null) {
        $rem = (int) ($obs['remainingRequests'] ?? PHP_INT_MAX);
        if ($rem <= 1) chatbot_mark_minute_exhausted($provider);
    }
}

function chatbot_mark_minute_exhausted(string $provider): void {
    chatbot_update_json(chatbot_quota_file(), function (array $data) use ($provider) {
        $data[$provider]['minute'] = ['requests' => PHP_INT_MAX, 'tokens' => PHP_INT_MAX, 'startedAt' => time()];
        return $data;
    });
}

/** Daily quota exhaustion (e.g. after a provider 429) — stop hammering for the day. */
function chatbot_mark_daily_exhausted(string $provider): void {
    $today = chatbot_today();
    chatbot_update_json(chatbot_quota_file(), function (array $data) use ($provider, $today) {
        $data[$provider]['days'][$today] = ['requests' => PHP_INT_MAX, 'tokens' => PHP_INT_MAX, 'startedAt' => time()];
        return $data;
    });
}

/**
 * Whether a provider call with estimatedTokens fits inside the configured
 * quotas minus the safety buffer. Provider-observed headers take priority.
 *
 * @return array{ok:bool, reason:?string}
 */
function chatbot_can_use_provider(string $provider, int $estimatedTokens, array $quotas, int $safetyBufferPct): array {
    $data = chatbot_read_json(chatbot_quota_file()) ?? [];
    $p = is_array($data[$provider] ?? null) ? $data[$provider] : [];

    $now = time();
    $minute = is_array($p['minute'] ?? null) ? $p['minute'] : ['requests' => 0, 'tokens' => 0, 'startedAt' => $now];
    if ($now - (int) $minute['startedAt'] >= 60) $minute = ['requests' => 0, 'tokens' => 0, 'startedAt' => $now];

    $today = chatbot_today();
    $day = ['requests' => 0, 'tokens' => 0];
    if (isset($p['days'][$today]) && is_array($p['days'][$today])) $day = $p['days'][$today];

    $buffer = max(0, min(50, $safetyBufferPct)) / 100;
    $effRpm = (int) floor($quotas['rpm'] * (1 - $buffer));
    $effTpm = (int) floor($quotas['tpm'] * (1 - $buffer));
    $effRpd = (int) floor($quotas['rpd'] * (1 - $buffer));
    $effTpd = (int) floor($quotas['tpd'] * (1 - $buffer));

    $reason = null;
    if ((int) $minute['requests'] >= $effRpm) $reason = 'rpm';
    elseif ((int) $minute['tokens'] + $estimatedTokens > $effTpm) $reason = 'tpm';
    elseif ((int) $day['requests'] >= $effRpd) $reason = 'rpd';
    elseif ((int) $day['tokens'] + $estimatedTokens > $effTpd) $reason = 'tpd';

    if ($reason === null) {
        $obs = chatbot_observed_remaining($provider);
        if ($obs !== null) {
            $remReq = $obs['remainingRequests'] ?? null;
            $remTok = $obs['remainingTokens'] ?? null;
            if (is_int($remReq) && $remReq <= 1) $reason = 'provider_remaining_requests';
            if ($reason === null && is_int($remTok) && $remTok < $estimatedTokens + 64) {
                $reason = 'provider_remaining_tokens';
            }
        }
    }

    return ['ok' => $reason === null, 'reason' => $reason];
}

/** Record a fully local answer (zero provider tokens). */
function chatbot_record_local_usage(string $engine, string $intent, int $latencyMs): void {
    chatbot_record_usage_event([
        'provider' => $engine,
        'model' => '',
        'intent' => $intent,
        'promptTokens' => 0,
        'completionTokens' => 0,
        'totalTokens' => 0,
        'cachedTokens' => 0,
        'success' => true,
        'errorCode' => null,
        'latencyMs' => $latencyMs,
        'day' => chatbot_today(),
        'at' => time(),
    ]);
}
