<?php
/**
 * Groq provider adapter (LWS PHP layer) — OpenAI-compatible chat
 * completions over cURL with timeouts, rate-limit header capture and
 * error classification. One call per invocation; retries and failover
 * are decided by the gateway. Mirrors providers/groq.ts.
 */

declare(strict_types=1);

/**
 * @param array{apiKey:string, baseUrl:string, model:string, systemPrompt:string, summary:string, history:array, question:string, maxOutputTokens:int, timeoutMs:int} $p
 * @return array{ok:bool, text?:string, usage?:array, rateHeaders?:array, errorKind?:string, errorCode?:string, httpStatus?:int, latencyMs:int}
 */
function chatbot_call_groq(array $p): array {
    $started = (int) (microtime(true) * 1000);

    // Stable prompt first (provider-side caching friendly), then context.
    $messages = [['role' => 'system', 'content' => $p['systemPrompt']]];
    if ($p['summary'] !== '') {
        $messages[] = ['role' => 'system', 'content' => 'Conversation so far (summary): ' . $p['summary']];
    }
    foreach ($p['history'] as $t) {
        $messages[] = ['role' => (string) $t['role'], 'content' => (string) $t['content']];
    }
    $messages[] = ['role' => 'user', 'content' => $p['question']];

    $url = rtrim($p['baseUrl'], '/') . '/chat/completions';
    $body = json_encode([
        'model' => $p['model'],
        'messages' => $messages,
        'max_completion_tokens' => $p['maxOutputTokens'],
        'temperature' => 0.6,
        'stream' => false,
    ], JSON_UNESCAPED_UNICODE);

    $rateHeaders = [];
    $ch = curl_init($url);
    if ($ch === false) {
        return ['ok' => false, 'errorKind' => 'network', 'errorCode' => 'curl_init', 'latencyMs' => 0];
    }
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => [
            'Content-Type: application/json',
            'Authorization: Bearer ' . $p['apiKey'],
        ],
        CURLOPT_TIMEOUT_MS => $p['timeoutMs'],
        CURLOPT_CONNECTTIMEOUT_MS => (int) min(8000, $p['timeoutMs']),
        CURLOPT_NOSIGNAL => 1,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_HEADERFUNCTION => function ($ch, string $header) use (&$rateHeaders) {
            $len = strlen($header);
            $parts = explode(':', strtolower($header), 2);
            if (count($parts) === 2) {
                $name = trim($parts[0]);
                $value = trim($parts[1]);
                if ($name === 'x-ratelimit-remaining-requests') $rateHeaders['remainingRequests'] = (int) $value;
                if ($name === 'x-ratelimit-remaining-tokens') $rateHeaders['remainingTokens'] = (int) $value;
                if ($name === 'x-ratelimit-reset-requests') $rateHeaders['resetRequestsMs'] = (int) $value;
                if ($name === 'x-ratelimit-reset-tokens') $rateHeaders['resetTokensMs'] = (int) $value;
            }
            return $len;
        },
    ]);

    $raw = curl_exec($ch);
    $errNo = curl_errno($ch);
    $errMsg = curl_error($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    $latency = (int) (microtime(true) * 1000) - $started;

    if ($raw === false || $errNo !== 0) {
        $timeout = in_array($errNo, [CURLE_OPERATION_TIMEDOUT, CURLE_OPERATION_TIMEOUTED], true);
        return [
            'ok' => false,
            'errorKind' => $timeout ? 'transient' : 'network',
            'errorCode' => $timeout ? 'timeout' : 'network_' . $errNo,
            'latencyMs' => $latency,
        ];
    }

    if ($status >= 400) {
        $kind = 'invalid';
        if ($status === 401 || $status === 403) $kind = 'auth';
        elseif ($status === 429) $kind = 'rate';
        elseif ($status >= 500) $kind = 'transient';
        return [
            'ok' => false,
            'errorKind' => $kind,
            'errorCode' => 'http_' . $status,
            'httpStatus' => $status,
            'latencyMs' => $latency,
        ];
    }

    $json = json_decode((string) $raw, true);
    $text = is_array($json)
        ? trim((string) ($json['choices'][0]['message']['content'] ?? ''))
        : '';
    if ($text === '') {
        return [
            'ok' => false,
            'errorKind' => 'invalid',
            'errorCode' => 'empty_response',
            'httpStatus' => $status,
            'latencyMs' => $latency,
        ];
    }

    $usage = null;
    if (is_array($json) && isset($json['usage']) && is_array($json['usage'])) {
        $usage = [
            'promptTokens' => (int) ($json['usage']['prompt_tokens'] ?? 0),
            'completionTokens' => (int) ($json['usage']['completion_tokens'] ?? 0),
            'totalTokens' => (int) ($json['usage']['total_tokens'] ?? 0),
        ];
    }

    return [
        'ok' => true,
        'text' => $text,
        'usage' => $usage,
        'rateHeaders' => count($rateHeaders) > 0 ? $rateHeaders : null,
        'latencyMs' => $latency,
    ];
}
