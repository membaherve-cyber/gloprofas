<?php
/**
 * Oskie chatbot private storage (LWS layer) — file-based persistence in
 * the account's protected private directory, mirroring the Prisma models
 * of the dev deployment: conversations, usage events, quota counters,
 * circuit-breaker health and the dedup cache. All writes are flocked.
 */

declare(strict_types=1);

/** Chatbot private directory (inside gloprofas-private/, deny-protected). */
function chatbot_dir(): string {
    static $dir = null;
    if ($dir !== null) return $dir;
    $base = data_dir();
    $dir = $base . '/chatbot';
    if (!is_dir($dir)) @mkdir($dir, 0770, true);
    $convs = $dir . '/convs';
    if (!is_dir($convs)) @mkdir($convs, 0770, true);
    return $dir;
}

/* ---------------- atomic JSON read/write ---------------- */

function chatbot_read_json(string $file): ?array {
    if (!is_file($file)) return null;
    $fp = fopen($file, 'r');
    if ($fp === false) return null;
    flock($fp, LOCK_SH);
    $raw = stream_get_contents($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
    if (!is_string($raw) || $raw === '') return null;
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : null;
}

function chatbot_write_json(string $file, array $data): bool {
    $fp = fopen($file, 'c+');
    if ($fp === false) return false;
    flock($fp, LOCK_EX);
    ftruncate($fp, 0);
    rewind($fp);
    fwrite($fp, json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    fflush($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
    return true;
}

/** Update a JSON file under an exclusive lock (read-modify-write callback). */
function chatbot_update_json(string $file, callable $fn): ?array {
    $fp = fopen($file, 'c+');
    if ($fp === false) return null;
    flock($fp, LOCK_EX);
    $raw = stream_get_contents($fp);
    $data = [];
    if (is_string($raw) && $raw !== '') {
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) $data = $decoded;
    }
    $data = $fn($data);
    ftruncate($fp, 0);
    rewind($fp);
    fwrite($fp, json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    fflush($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
    return $data;
}

/** Append one record to a JSONL file with an exclusive lock. */
function chatbot_append_jsonl(string $file, array $record): void {
    $fp = fopen($file, 'a');
    if ($fp === false) return;
    flock($fp, LOCK_EX);
    fwrite($fp, json_encode($record, JSON_UNESCAPED_UNICODE) . "\n");
    fflush($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
}

/* ---------------- conversation storage ---------------- */

function chatbot_conv_path(string $id): string {
    return chatbot_dir() . '/convs/' . preg_replace('/[^a-zA-Z0-9_-]/', '', $id) . '.json';
}

function chatbot_conv_load(string $id): ?array {
    $data = chatbot_read_json(chatbot_conv_path($id));
    return is_array($data) ? $data : null;
}

function chatbot_conv_save(array $conv): void {
    // Cap stored messages at the last 40 to keep files small.
    if (isset($conv['messages']) && is_array($conv['messages']) && count($conv['messages']) > 40) {
        $conv['messages'] = array_slice($conv['messages'], -40);
    }
    chatbot_write_json(chatbot_conv_path((string) $conv['id']), $conv);
}

/** Find this visitor's most recent still-active conversation. */
function chatbot_find_active_for_visitor(string $visitorKey): ?array {
    $dir = chatbot_dir() . '/convs';
    $best = null;
    $files = glob($dir . '/*.json') ?: [];
    foreach ($files as $f) {
        $conv = chatbot_read_json($f);
        if (!is_array($conv)) continue;
        if (($conv['visitorKey'] ?? '') !== $visitorKey) continue;
        if (($conv['status'] ?? '') !== 'active') continue;
        if ($best === null || ($conv['lastAt'] ?? 0) > ($best['lastAt'] ?? 0)) $best = $conv;
    }
    return $best;
}

/** Close conversations older than the TTL (housekeeping, best effort). */
function chatbot_expire_old_conversations(int $ttlHours): void {
    $dir = chatbot_dir() . '/convs';
    $cutoff = time() - $ttlHours * 3600;
    $files = glob($dir . '/*.json') ?: [];
    foreach ($files as $f) {
        $conv = chatbot_read_json($f);
        if (!is_array($conv)) continue;
        if (($conv['status'] ?? '') !== 'active') continue;
        if ((int) ($conv['lastAt'] ?? 0) < $cutoff) {
            $conv['status'] = 'closed';
            chatbot_write_json($f, $conv);
        }
    }
}

/** Delete conversations (and their files) inactive since the cutoff. */
function chatbot_purge_conversations_older_than(int $days): int {
    $dir = chatbot_dir() . '/convs';
    $cutoff = time() - $days * 86400;
    $deleted = 0;
    $files = glob($dir . '/*.json') ?: [];
    foreach ($files as $f) {
        $conv = chatbot_read_json($f);
        if (!is_array($conv)) { @unlink($f); $deleted++; continue; }
        if ((int) ($conv['lastAt'] ?? 0) < $cutoff) {
            @unlink($f);
            $deleted++;
        }
    }
    return $deleted;
}

/* ---------------- usage events (analytics) ---------------- */

function chatbot_record_usage_event(array $event): void {
    chatbot_append_jsonl(chatbot_dir() . '/usage.jsonl', $event);
}

function chatbot_usage_events(int $limit = 500): array {
    $file = chatbot_dir() . '/usage.jsonl';
    if (!is_file($file)) return [];
    $lines = file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [];
    if (count($lines) > $limit) $lines = array_slice($lines, -$limit);
    $out = [];
    foreach ($lines as $line) {
        $rec = json_decode($line, true);
        if (is_array($rec)) $out[] = $rec;
    }
    return $out;
}
