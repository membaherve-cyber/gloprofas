<?php
/**
 * Google Gemini provider adapter (LWS PHP layer) — v1beta
 * generateContent over cURL. Same internal interface as the Groq adapter
 * so the frontend never needs to know which provider produced a response.
 * Mirrors providers/gemini.ts.
 */

declare(strict_types=1);

/**
 * @param array{apiKey:string, baseUrl:string, model:string, systemPrompt:string, summary:string, history:array, question:string, maxOutputTokens:int, timeoutMs:int} $p
 * @return array{ok:bool, text?:string, usage?:array, errorKind?:string, errorCode?:string, httpStatus?:int, latencyMs:int}
 */
function chatbot_call_gemini(array $p): array {
    $started = (int) (microtime(true) * 1000);

    $base = rtrim($p['baseUrl'], '/');
    $url = $base . '/v1beta/models/' . rawurlencode($p['model']) . ':generateContent';

    $systemParts = [$p['systemPrompt']];
    if ($p['summary'] !== '') {
        $systemParts[] = 'Conversation so far (summary): ' . $p['summary'];
    }

    $contents = [];
    foreach ($p['history'] as $t) {
        $contents[] = [
            'role' => $t['role'] === 'assistant' ? 'model' : 'user',
            'parts' => [['text' => (string) $t['content']]],
        ];
    }
    $contents[] = ['role' => 'user', 'parts' => [['text' => $p['question']]]];

    $body = json_encode([
        'systemInstruction' => ['parts' => [['text' => implode("\n\n", $systemParts)]]],
        'contents' => $contents,
        'generationConfig' => [
            'maxOutputTokens' => $p['maxOutputTokens'],
            'temperature' => 0.4,
        ],
    ], JSON_UNESCAPED_UNICODE);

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
            'x-goog-api-key: ' . $p['apiKey'],
        ],
        CURLOPT_TIMEOUT_MS => $p['timeoutMs'],
        CURLOPT_CONNECTTIMEOUT_MS => (int) min(8000, $p['timeoutMs']),
        CURLOPT_NOSIGNAL => 1,
        CURLOPT_SSL_VERIFYPEER => true,
    ]);

    $raw = curl_exec($ch);
    $errNo = curl_errno($ch);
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
    $text = '';
    if (is_array($json)) {
        $parts = $json['candidates'][0]['content']['parts'] ?? null;
        if (is_array($parts)) {
            foreach ($parts as $part) {
                $text .= (string) ($part['text'] ?? '');
            }
        }
    }
    $text = trim($text);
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
    if (is_array($json) && isset($json['usageMetadata']) && is_array($json['usageMetadata'])) {
        $usage = [
            'promptTokens' => (int) ($json['usageMetadata']['promptTokenCount'] ?? 0),
            'completionTokens' => (int) ($json['usageMetadata']['candidatesTokenCount'] ?? 0),
            'totalTokens' => (int) ($json['usageMetadata']['totalTokenCount'] ?? 0),
        ];
    }

    return [
        'ok' => true,
        'text' => $text,
        'usage' => $usage,
        'latencyMs' => $latency,
    ];
}
