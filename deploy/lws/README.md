# Deploying GLOPROFAS to LWS shared hosting (gloprofas.org)

The production site runs on LWS shared hosting (Apache + PHP 8, no Node.js).
The Next.js app is deployed as a static export with a PHP API layer that
faithfully ports the public Next.js API routes.

## Architecture

| Layer | Local (dev) | Production (LWS) |
|---|---|---|
| Frontend | `next dev` :3000 | Static export (`out/`) served by Apache |
| Public forms | `/api/*` Next.js routes + Prisma/SQLite | `htdocs/api/*.php` + JSONL storage in `htdocs/gloprofas-private/` |
| Resource Centre reads | `/api/resources/*` Next.js routes + Prisma/SQLite | `htdocs/api/resources/*.php` + `resources-data.json` read model |
| Scam Checker | `src/lib/server/scam-checker.ts` | `api/check.php` (ported engine, same data via `api-data.json`) |
| Oskie chatbot | `/api/assistant` + `src/lib/server/chatbot/*` (Prisma memory, Groq→Gemini gateway) | `api/assistant.php` + `api/chatbot/*` (same hybrid pipeline, file-based storage in `gloprofas-private/chatbot/`) |
| Admin panel | Full (DB-backed, includes Oskie management) | Stubs returning 401 — admin stays on the dev/Vercel deployment |

## Files

- `*.php` — API endpoints (ports of `src/app/api/*`)
- `chatbot/` — Oskie hybrid AI chatbot engine (PHP 8, cURL):
  `_bootstrap.php` (config + key resolution), `_storage.php` (private
  file storage), `_security.php` (sanitisation, injection resistance),
  `_kb.php` (knowledge base), `_corpus.php` (grounding corpus search),
  `_local.php` (local intelligence engine), `_memory.php` (conversation
  memory + rolling summary), `_optimizer.php` (token budget + dedup),
  `_quota.php` (quota manager), `_groq.php` / `_gemini.php` (provider
  adapters), `_gateway.php` (routing, failover, circuit breaker)
- `_resources.php` — Resource Centre read model (loads `resources-data.json`,
  projections shared by the `resources/*.php` endpoints)
- `api-data.json` — checker indicators, warning signs, article summaries,
  alerts and the assistant grounding corpus
- `resources-data.json` — full articles / checklists / videos / reporting
  directory read model (exactly what `getResourceStore()` serves)
- `chatbot-kb.json` — the Oskie knowledge base exported from the dev
  admin (22+ bilingual entries; replaces the bundled seed)
- `chatbot-config.json` — chatbot configuration exported from the dev
  admin (models, budgets, quotas — no secrets)
- Regenerate all data files with:
  `bun scripts/export-hosting-data.ts deploy/lws/api-data.json deploy/lws/resources-data.json`
- `htaccess.conf` — the web-root `.htaccess` (API rewrites, SPA fallback,
  caching, security headers)
- `extract.php` — one-time zip extractor used during deployment
- `router-test.php` — local test router: run the whole stack with
  `php -S 127.0.0.1:8088 router-test.php` inside the assembled web root

## Oskie chatbot on LWS — provider keys

The chatbot works out of the box with the local intelligence engine and
the deterministic fallback (zero API calls). To activate the external
providers, create `gloprofas-private/chatbot/keys.json` (already
deny-protected, outside the web root path when possible) with:

```json
{ "groq": "gsk_...", "gemini": "AIza..." }
```

or set the `GROQ_API_KEY` / `GEMINI_API_KEY` server environment variables
in the LWS panel. Never place keys in files inside the web root and never
commit them to Git.

The staged redeploy package (`public/lws-redeploy-7f3a9c1e/site.zip`, see
Redeploy below) ships a `gloprofas-private/chatbot/keys.json` so the
providers activate on extraction; rotate the keys by re-uploading that
one file or by setting the env vars in the panel (env takes precedence).
Auth failures (401/403) trip the circuit breaker and fall back to the
local engine — dead keys never break the chatbot.

## Redeploy procedure

1. Build the static site (isolated copy so the dev server is untouched):
   copy the project without `node_modules`/`.next`, remove `src/app/api`,
   set `output: "export"` in `next.config.ts`, then `next build` → `out/`.
2. Regenerate `api-data.json` AND `resources-data.json` (command above) —
   this also regenerates `chatbot-kb.json` and `chatbot-config.json`.
3. Assemble: `out/` + `api/` (PHP files + data) + `.htaccess` → zip.
4. Upload the zip to `htdocs/` via SFTP (`ssh glopr2913305@gloprofas.org`,
   same password as the main FTP account — see LWS panel → Comptes FTP).
5. Upload a one-time `extract.php` (see git history for the pattern), call
   it once with its secret key, then confirm both files are gone.
6. Verify: `https://gloprofas.org/`, `POST /api/check`, `POST /api/newsletter`,
   `GET /api/resources/overview`, `GET /api/resources/articles`,
   `GET /api/resources/directory?summary=1`, `GET /api/resources/videos`,
   `GET /api/resources/checklists`, `POST /api/assistant` (greeting → local
   engine; complex question → Groq or Gemini when keys are configured).

## Data & security notes

- Submissions are stored as JSONL in `htdocs/gloprofas-private/submissions/`
  (outside would be preferable, but the account chroot root is read-only).
  The directory is blocked by `.htaccess` `Require all denied` (verified 403).
- Chatbot conversations, quota counters, circuit-breaker health, the dedup
  cache and usage events live in `htdocs/gloprofas-private/chatbot/`
  (deny-protected; secrets are scrubbed before storage; visitor identifiers
  are hashed).
- Rate limiting is file-based (`ratelimit.json`) and mirrors the TS limits.
- `_lib.php`, `chatbot/_*.php` and `*.json` are blocked from web access
  via `.htaccess`.
- The admin panel intentionally returns 401 on LWS; use the dev/Vercel
  deployment for content management (including chatbot configuration and
  the knowledge base — redeploy carries them over via the exported JSON).
- LWS edge (Varnish/Anubis) occasionally stripped POST bodies for a short
  window right after deployment; if forms fail with validation errors
  immediately after a redeploy, retest a minute later.
