<?php
/**
 * Oskie corpus search (LWS PHP layer) — token-overlap scoring over the
 * published GLOPROFAS corpus (api-data.json assistant bundle) plus the
 * grounding block builder for provider calls. Ports searchCorpus().
 */

declare(strict_types=1);

/**
 * @return array<int, array{title:string, href:string, text:string, score:int}>
 */
function chatbot_search_corpus(string $query): array {
    $bundle = load_bundle();
    $c = $bundle['assistant'] ?? [];
    if (!is_array($c)) return [];

    $tokens = [];
    foreach (explode(' ', chatbot_normalise($query)) as $t) {
        $t = trim($t);
        if (strlen($t) > 3 && !in_array($t, $tokens, true) && count($tokens) < 8) $tokens[] = $t;
    }
    if (count($tokens) === 0) return [];

    $score = function (string $hay) use ($tokens): int {
        $s = 0;
        foreach ($tokens as $t) if ($t !== '' && strpos($hay, $t) !== false) $s++;
        return $s;
    };

    $hits = [];

    foreach (($c['categories'] ?? []) as $cat) {
        $hay = chatbot_normalise(
            pick($cat['title'] ?? [], 'en') . ' ' . pick($cat['title'] ?? [], 'fr') . ' '
            . pick($cat['summary'] ?? [], 'en') . ' ' . pick($cat['summary'] ?? [], 'fr') . ' '
            . pick($cat['definition'] ?? [], 'en')
        );
        $s = $score($hay);
        if ($s > 0) {
            $hits[] = ['score' => $s, 'hit' => [
                'title' => pick($cat['title'] ?? [], 'en'),
                'href' => '/scams/' . (string) ($cat['slug'] ?? ''),
                'text' => trim(pick($cat['summary'] ?? [], 'en') . ' ' . pick($cat['definition'] ?? [], 'en')),
            ]];
        }
    }
    foreach (($c['alerts'] ?? []) as $a) {
        $hay = chatbot_normalise(
            pick($a['title'] ?? [], 'en') . ' ' . pick($a['title'] ?? [], 'fr') . ' '
            . pick($a['summary'] ?? [], 'en') . ' ' . pick($a['summary'] ?? [], 'fr') . ' '
            . (string) ($a['country'] ?? '')
        );
        $s = $score($hay);
        if ($s > 0) {
            $actionLines = array_slice(preg_split('/\r\n|\r|\n/', pick($a['actions'] ?? [], 'en')) ?: [], 0, 2);
            $hits[] = ['score' => $s, 'hit' => [
                'title' => pick($a['title'] ?? [], 'en'),
                'href' => '/alerts/' . (string) ($a['id'] ?? ''),
                'text' => trim(pick($a['summary'] ?? [], 'en') . ' Recommended: ' . implode(' ', $actionLines)),
            ]];
        }
    }
    foreach (($c['resources'] ?? []) as $r) {
        $hay = chatbot_normalise(
            pick($r['title'] ?? [], 'en') . ' ' . pick($r['title'] ?? [], 'fr') . ' '
            . pick($r['description'] ?? [], 'en') . ' ' . pick($r['description'] ?? [], 'fr')
        );
        $s = $score($hay);
        if ($s > 0) {
            $hits[] = ['score' => $s, 'hit' => [
                'title' => pick($r['title'] ?? [], 'en'),
                'href' => '/resources',
                'text' => pick($r['description'] ?? [], 'en'),
            ]];
        }
    }
    foreach (($c['articles'] ?? []) as $a) {
        $hay = chatbot_normalise(
            pick($a['title'] ?? [], 'en') . ' ' . pick($a['title'] ?? [], 'fr') . ' '
            . pick($a['summary'] ?? [], 'en') . ' ' . pick($a['summary'] ?? [], 'fr') . ' '
            . pick($a['what'] ?? [], 'en') . ' ' . pick($a['what'] ?? [], 'fr')
        );
        $s = $score($hay);
        if ($s > 0) {
            $hits[] = ['score' => $s, 'hit' => [
                'title' => pick($a['title'] ?? [], 'en'),
                'href' => '/resources/practical-tools/' . (string) ($a['slug'] ?? ''),
                'text' => trim(pick($a['summary'] ?? [], 'en') . ' ' . pick($a['what'] ?? [], 'en')),
            ]];
        }
    }

    usort($hits, static fn($x, $y) => $y['score'] <=> $x['score']);
    return array_slice(array_column($hits, 'hit'), 0, 4);
}

/** Grounding block for provider calls (cite titles). */
function chatbot_grounding_block(array $hits, int $maxChars = 1200): string {
    $usable = array_slice($hits, 0, 4);
    if (count($usable) === 0) return '';
    $lines = [];
    $i = 0;
    foreach ($usable as $h) {
        $i++;
        $lines[] = "[$i] {$h['title']} ({$h['href']}): " . mb_substr($h['text'], 0, 300);
    }
    $block = "\n\nGLOPROFAS CONTEXT BLOCKS (cite titles when used):\n" . implode("\n", $lines);
    return mb_substr($block, 0, $maxChars);
}
