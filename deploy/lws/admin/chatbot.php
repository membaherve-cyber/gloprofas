<?php
/**
 * Admin chatbot API stub (shared-hosting deployment).
 *
 * The full admin panel (including Oskie chatbot management: usage stats,
 * provider health, configuration and the knowledge base) runs against
 * the Next.js backend on the development/Vercel deployment. On LWS
 * shared hosting there is no Node.js runtime or admin database, so this
 * endpoint responds like every other admin route — unauthorised — and
 * the admin UI shows its authentication error instead of breaking.
 * Configuration and knowledge-base edits made in the dev admin are
 * carried to this layer by chatbot-config.json / chatbot-kb.json in the
 * deployment bundle.
 */
require_once dirname(__DIR__) . '/_lib.php';

http_response_code(401);
header('Content-Type: application/json; charset=utf-8');
echo json_encode(['error' => 'unauthorized']);
