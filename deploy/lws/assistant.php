<?php
/**
 * POST /api/assistant — Oskie, the GLOPROFAS hybrid AI assistant
 * (LWS PHP layer).
 *
 * Thin controller over the chatbot engine in chatbot/:
 * local intelligence engine first, then Groq (model fallback chain),
 * then Gemini, then a deterministic grounded fallback. Visitor-isolated
 * conversation memory, token optimisation, quota management and a
 * circuit breaker all run server-side. Response contract (identical to
 * the Next.js route):
 *   { answer, engine, sources: [{title, href}], conversationId, locale }
 * Body { reset: true } closes the conversation without storing a message.
 */

require_once __DIR__ . '/chatbot/_bootstrap.php';
require_once __DIR__ . '/chatbot/_storage.php';
require_once __DIR__ . '/chatbot/_security.php';
require_once __DIR__ . '/chatbot/_kb.php';
require_once __DIR__ . '/chatbot/_corpus.php';
require_once __DIR__ . '/chatbot/_local.php';
require_once __DIR__ . '/chatbot/_memory.php';
require_once __DIR__ . '/chatbot/_optimizer.php';
require_once __DIR__ . '/chatbot/_quota.php';
require_once __DIR__ . '/chatbot/_groq.php';
require_once __DIR__ . '/chatbot/_gemini.php';
require_once __DIR__ . '/chatbot/_gateway.php';

rate_limit('assistant', 30, 3600);

$body = json_body() ?? [];

/* Dedicated reset action — closes the conversation, no message stored. */
if (($body['reset'] ?? null) === true) {
    $closed = chatbot_reset($body['visitorId'] ?? null, $body['conversationId'] ?? null);
    json_out(['reset' => true, 'closed' => $closed]);
}

$outcome = chatbot_run([
    'message' => $body['message'] ?? null,
    'locale' => $body['locale'] ?? null,
    'visitorId' => $body['visitorId'] ?? null,
    'conversationId' => $body['conversationId'] ?? null,
]);

if ($outcome['ok'] !== true) {
    if ($outcome['error'] === 'validation') {
        bad_request($outcome['fields'] ?? []);
    }
    server_error();
}

json_out([
    'answer' => $outcome['result']['answer'],
    'engine' => $outcome['result']['engine'],
    'sources' => $outcome['result']['sources'],
    'conversationId' => $outcome['conversationId'],
    'locale' => $outcome['result']['locale'],
]);
