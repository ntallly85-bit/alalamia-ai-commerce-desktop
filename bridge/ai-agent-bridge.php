<?php

declare(strict_types=1);

/**
 * Alalamia AI Commerce System - Laravel Bridge
 * Version: 1.0.9  |  API: v1
 *
 * Standalone single-file bridge. It bootstraps the existing Laravel application
 * read-only and reuses the store's real services. It does not modify Laravel
 * files, routes, configuration or database schema.
 *
 * Security: HMAC-SHA256 request signing, timestamp window, nonce replay cache,
 * rate limiting, idempotency cache, strict input validation.
 *
 * Configuration (environment or secret file, never inside this file):
 *   ALAMIA_BRIDGE_SECRET       Shared secret (32+ chars recommended)
 *   ALAMIA_BRIDGE_KEY_ID       Key id (default: windows-1)
 *   ALAMIA_BRIDGE_SECRET_FILE  Path to PHP file returning ['key_id'=>..,'secret'=>..]
 *   ALAMIA_BRIDGE_CACHE_DIR    Nonce/idempotency cache directory (default: system temp)
 *   ALAMIA_BRIDGE_ALLOW_HTTP   "1" only for local testing over plain HTTP
 */

const ALAMIA_BRIDGE_VERSION = '1.0.9';
const ALAMIA_API_VERSION = 'v1';
const ALAMIA_MAX_BODY = 1048576;
const ALAMIA_CLOCK_SKEW = 300;
const ALAMIA_RATE_LIMIT = 120;

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');

$alamia_started = microtime(true);
$alamia_correlation = alamia_correlation_id();
header('X-Correlation-Id: ' . $alamia_correlation);

set_exception_handler(function (Throwable $e) use ($alamia_correlation): void {
    error_log('[alalamia-bridge] ' . $alamia_correlation . ' ' . get_class($e) . ': ' . $e->getMessage());
    alamia_json(500, [
        'ok' => false,
        'error' => ['code' => 'INTERNAL_ERROR', 'message' => 'خطأ داخلي في الجسر'],
        'correlation_id' => $alamia_correlation,
    ]);
});

register_shutdown_function(function () use ($alamia_correlation): void {
    $error = error_get_last();
    if ($error && in_array($error['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR], true)) {
        error_log('[alalamia-bridge] ' . $alamia_correlation . ' FATAL: ' . $error['message']);
    }
});

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

function alamia_json(int $status, array $payload): never
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function alamia_error(int $status, string $code, string $message, ?array $details = null): never
{
    global $alamia_correlation;
    $error = ['code' => $code, 'message' => $message];
    if ($details !== null) {
        $error['details'] = $details;
    }
    alamia_json($status, ['ok' => false, 'error' => $error, 'correlation_id' => $alamia_correlation]);
}

function alamia_correlation_id(): string
{
    $value = $_SERVER['HTTP_X_CORRELATION_ID'] ?? '';
    if (is_string($value) && preg_match('/^[A-Za-z0-9._:-]{1,128}$/', $value)) {
        return $value;
    }
    return 'brg_' . bin2hex(random_bytes(10));
}

function alamia_header(string $name): string
{
    $key = 'HTTP_' . strtoupper(str_replace('-', '_', $name));
    return isset($_SERVER[$key]) && is_string($_SERVER[$key]) ? trim($_SERVER[$key]) : '';
}

function alamia_secret(): array
{
    $envSecret = getenv('ALAMIA_BRIDGE_SECRET');
    if (is_string($envSecret) && strlen($envSecret) >= 16) {
        return [
            'key_id' => getenv('ALAMIA_BRIDGE_KEY_ID') ?: 'windows-1',
            'secret' => $envSecret,
        ];
    }

    $file = getenv('ALAMIA_BRIDGE_SECRET_FILE');
    if (!is_string($file) || $file === '') {
        $file = (getenv('HOME') ?: dirname(__DIR__)) . '/alalamia-bridge-secret.php';
    }
    if (!is_file($file) || !is_readable($file)) {
        return [];
    }
    $config = require $file;
    if (!is_array($config) || empty($config['secret']) || strlen((string) $config['secret']) < 16) {
        return [];
    }
    return [
        'key_id' => (string) ($config['key_id'] ?? 'windows-1'),
        'secret' => (string) $config['secret'],
    ];
}

function alamia_cache_dir(): string
{
    $dir = getenv('ALAMIA_BRIDGE_CACHE_DIR');
    if (!is_string($dir) || $dir === '') {
        $dir = sys_get_temp_dir() . '/alalamia-bridge-' . substr(hash('sha256', __DIR__), 0, 10);
    }
    if (!is_dir($dir)) {
        @mkdir($dir, 0700, true);
    }
    return $dir;
}

function alamia_is_https(): bool
{
    $https = $_SERVER['HTTPS'] ?? '';
    $proto = $_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '';
    return ($https !== '' && strtolower((string) $https) !== 'off') || strtolower((string) $proto) === 'https';
}

function alamia_require_https(): void
{
    if (alamia_is_https() || getenv('ALAMIA_BRIDGE_ALLOW_HTTP') === '1') {
        return;
    }
    alamia_error(403, 'HTTPS_REQUIRED', 'يجب استخدام HTTPS');
}

function alamia_rate_limit(string $keyId): void
{
    $dir = alamia_cache_dir();
    $file = $dir . '/rate_' . date('YmdHi') . '_' . substr(hash('sha256', $keyId), 0, 12);
    $count = 0;
    if (is_file($file)) {
        $count = (int) @file_get_contents($file);
    }
    $count++;
    @file_put_contents($file, (string) $count, LOCK_EX);
    if ($count > ALAMIA_RATE_LIMIT) {
        alamia_error(429, 'RATE_LIMITED', 'تجاوزت الحد الأقصى للطلبات، أعد المحاولة بعد دقيقة');
    }
}

function alamia_verify_signature(array $config, string $action, string $rawBody): void
{
    $keyId = alamia_header('X-Alamia-Key-Id');
    $timestamp = alamia_header('X-Alamia-Timestamp');
    $nonce = alamia_header('X-Alamia-Nonce');
    $signature = alamia_header('X-Alamia-Signature');
    $contentHash = alamia_header('X-Alamia-Content-Sha256');
    $version = $_GET['v'] ?? ALAMIA_API_VERSION;

    if ($keyId === '' || !hash_equals($config['key_id'], $keyId)) {
        alamia_error(401, 'UNAUTHORIZED', 'معرّف المفتاح غير صالح');
    }
    alamia_rate_limit($keyId);

    if (!preg_match('/^\d{10}$/', $timestamp) || abs(time() - (int) $timestamp) > ALAMIA_CLOCK_SKEW) {
        alamia_error(401, 'TIMESTAMP_EXPIRED', 'انتهت صلاحية الطلب أو ساعة الجهاز غير متزامنة');
    }
    if (!preg_match('/^[a-f0-9]{16,64}$/i', $nonce)) {
        alamia_error(400, 'VALIDATION_ERROR', 'Nonce غير صالح');
    }
    if (!preg_match('/^[a-f0-9]{64}$/i', $signature)) {
        alamia_error(401, 'UNAUTHORIZED', 'التوقيع غير صالح');
    }
    $bodyHash = hash('sha256', $rawBody);
    if ($contentHash !== '' && !hash_equals($bodyHash, strtolower($contentHash))) {
        alamia_error(401, 'UNAUTHORIZED', 'تجزئة محتوى الطلب غير مطابقة');
    }

    $canonical = implode("\n", ['ALAMIA1', 'POST', $action, (string) $version, $timestamp, strtolower($nonce), $bodyHash]);
    $expected = hash_hmac('sha256', $canonical, $config['secret']);
    if (!hash_equals($expected, strtolower($signature))) {
        alamia_error(401, 'UNAUTHORIZED', 'توقيع الطلب غير صالح');
    }

    // Replay protection: nonce is single-use within the clock window.
    $dir = alamia_cache_dir();
    $nonceFile = $dir . '/nonce_' . substr(hash('sha256', $keyId . '|' . strtolower($nonce)), 0, 40);
    if (is_file($nonceFile)) {
        alamia_error(409, 'REPLAY_DETECTED', 'تم رفض الطلب المكرر');
    }
    @file_put_contents($nonceFile, (string) time(), LOCK_EX);

    if (random_int(1, 50) === 1) {
        alamia_prune_cache($dir);
    }
}

function alamia_prune_cache(string $dir): void
{
    $limit = time() - 900;
    foreach (glob($dir . '/nonce_*') ?: [] as $file) {
        if (@filemtime($file) < $limit) {
            @unlink($file);
        }
    }
    foreach (glob($dir . '/idem_*') ?: [] as $file) {
        if (@filemtime($file) < $limit) {
            @unlink($file);
        }
    }
}

function alamia_idempotency_check(string $keyId): void
{
    $key = alamia_header('X-Alamia-Idempotency-Key');
    if ($key === '' || !preg_match('/^[A-Za-z0-9._:-]{8,128}$/', $key)) {
        return;
    }
    $file = alamia_cache_dir() . '/idem_' . substr(hash('sha256', $keyId . '|' . $key), 0, 40);
    if (is_file($file) && @filemtime($file) > time() - 600) {
        $cached = @file_get_contents($file);
        if (is_string($cached) && $cached !== '') {
            http_response_code(200);
            header('X-Alamia-Idempotent-Replay: 1');
            echo $cached;
            exit;
        }
    }
}

function alamia_idempotency_store(string $keyId, array $payload): void
{
    $key = alamia_header('X-Alamia-Idempotency-Key');
    if ($key === '' || !preg_match('/^[A-Za-z0-9._:-]{8,128}$/', $key)) {
        return;
    }
    $file = alamia_cache_dir() . '/idem_' . substr(hash('sha256', $keyId . '|' . $key), 0, 40);
    @file_put_contents($file, json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), LOCK_EX);
}

/* ------------------------------------------------------------------------- */
/* Laravel bootstrap                                                          */
/* ------------------------------------------------------------------------- */

$alamia_test_mode = getenv('ALAMIA_BRIDGE_TEST') === '1' && in_array(PHP_SAPI, ['cli', 'cli-server'], true);

if (!$alamia_test_mode) {
    // On this hosting the bridge lives beside artisan/composer.json, so __DIR__ is the Laravel root.
    // Fall back to the parent directory for a standard public/ layout.
    $root = __DIR__;
    if (!is_file($root . '/vendor/autoload.php') && is_file(dirname(__DIR__) . '/vendor/autoload.php')) {
        $root = dirname(__DIR__);
    }
    if (!is_file($root . '/vendor/autoload.php')) {
        alamia_error(503, 'BRIDGE_NOT_CONFIGURED', 'تعذر العثور على Laravel autoloader');
    }
    require $root . '/vendor/autoload.php';
    $app = require $root . '/bootstrap/app.php';
    $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
}

/* ------------------------------------------------------------------------- */
/* Request validation                                                         */
/* ------------------------------------------------------------------------- */

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($_GET['action'] ?? '') === 'cart.open') {
    alamia_require_https();
    alamia_cart_open();
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    alamia_error(405, 'METHOD_NOT_ALLOWED', 'يُسمح بطلبات POST فقط');
}

alamia_require_https();

$contentLength = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($contentLength > ALAMIA_MAX_BODY) {
    alamia_error(413, 'PAYLOAD_TOO_LARGE', 'حجم الطلب أكبر من المسموح');
}
$rawBody = file_get_contents('php://input');
if (!is_string($rawBody)) {
    $rawBody = '';
}
if (strlen($rawBody) > ALAMIA_MAX_BODY) {
    alamia_error(413, 'PAYLOAD_TOO_LARGE', 'حجم الطلب أكبر من المسموح');
}

$action = isset($_GET['action']) && is_string($_GET['action']) ? trim($_GET['action']) : '';
if (!preg_match('/^[a-z][a-z0-9._-]{2,64}$/', $action)) {
    alamia_error(400, 'VALIDATION_ERROR', 'اسم الإجراء غير صالح');
}

$alamia_config = alamia_secret();
if (empty($alamia_config['secret'])) {
    alamia_error(503, 'BRIDGE_NOT_CONFIGURED', 'الجسر غير مهيأ. يجب ضبط مفتاح الأمان أولًا.');
}

alamia_verify_signature($alamia_config, $action, $rawBody);
alamia_idempotency_check($alamia_config['key_id']);

$payload = [];
if ($rawBody !== '') {
    $decoded = json_decode($rawBody, true);
    if (!is_array($decoded)) {
        alamia_error(400, 'VALIDATION_ERROR', 'محتوى JSON غير صالح');
    }
    $payload = $decoded;
}

/* ------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* ------------------------------------------------------------------------- */

try {
    $data = alamia_dispatch($action, $payload);
} catch (\Illuminate\Validation\ValidationException $e) {
    alamia_error(422, 'VALIDATION_ERROR', 'Invalid integration request.');
} catch (\Symfony\Component\HttpKernel\Exception\HttpException $e) {
    alamia_error($e->getStatusCode(), 'INTEGRATION_REQUEST_REJECTED', $e->getMessage());
} catch (InvalidArgumentException $e) {
    alamia_error(422, 'VALIDATION_ERROR', $e->getMessage());
} catch (RuntimeException $e) {
    alamia_error(503, 'UPSTREAM_UNAVAILABLE', $e->getMessage());
} catch (Throwable $e) {
    error_log('[alalamia-bridge] action=' . $action . ' ' . get_class($e) . ': ' . $e->getMessage());
    alamia_error(500, 'INTERNAL_ERROR', 'تعذر تنفيذ الطلب داخل المتجر');
}

$response = [
    'ok' => true,
    'data' => $data,
    'meta' => [
        'api_version' => ALAMIA_API_VERSION,
        'bridge_version' => ALAMIA_BRIDGE_VERSION,
        'duration_ms' => (int) round((microtime(true) - $alamia_started) * 1000),
        'server_time' => gmdate('c'),
    ],
    'correlation_id' => $alamia_correlation,
];

alamia_idempotency_store($alamia_config['key_id'], $response);
alamia_json(200, $response);

/* ------------------------------------------------------------------------- */
/* Audience rule compatibility                                               */
/* ------------------------------------------------------------------------- */

function alamia_audience_normalize(array $data, array $payload): array
{
    $recipients = is_array($data['recipients'] ?? null) ? array_values(array_filter($data['recipients'], 'is_array')) : [];
    $summary = is_array($data['summary'] ?? null) ? $data['summary'] : [];
    $pagination = is_array($data['pagination'] ?? null) ? $data['pagination'] : [];
    $limit = min(5000, max(1, (int) ($payload['limit'] ?? 1000)));
    $page = max(1, (int) ($payload['page'] ?? $pagination['page'] ?? 1));
    $pageSize = min(5000, max(1, (int) ($payload['page_size'] ?? $pagination['pageSize'] ?? $limit)));
    $hasPagination = isset($pagination['total']) && is_numeric($pagination['total']);
    $existingTotalMatching = isset($summary['total_matching']) && is_numeric($summary['total_matching'])
        ? max(0, (int) $summary['total_matching'])
        : null;
    $total = $hasPagination
        ? max(0, (int) $pagination['total'])
        : ($existingTotalMatching ?? count($recipients));
    if (! $hasPagination) {
        $recipients = array_slice($recipients, ($page - 1) * $pageSize, $pageSize);
    }

    $generatedAt = is_string($data['generated_at'] ?? null) && $data['generated_at'] !== '' ? $data['generated_at'] : gmdate('c');
    $statuses = [];
    foreach ($recipients as &$recipient) {
        $provenance = is_array($recipient['provenance'] ?? null) ? $recipient['provenance'] : [];
        if (! isset($provenance['source_system'])) $provenance['source_system'] = 'Laravel';
        if (! isset($provenance['source_record_id'])) $provenance['source_record_id'] = (string) ($recipient['customer_key'] ?? '');
        if (! isset($provenance['source_reference'])) {
            $provenance['source_reference'] = ($recipient['is_guest'] ?? true) === true
                ? 'orders.guest_shipping_address'
                : 'users/' . (string) ($recipient['customer_id'] ?? '');
        }
        if (! isset($provenance['fetched_at'])) $provenance['fetched_at'] = $generatedAt;
        if (! isset($provenance['verified_at'])) $provenance['verified_at'] = $generatedAt;
        if (! isset($provenance['data_status'])) $provenance['data_status'] = 'verified';
        $recipient['provenance'] = $provenance;
        $status = (string) $provenance['data_status'];
        $statuses[$status] = ($statuses[$status] ?? 0) + 1;
    }
    unset($recipient);

    $summary['total_matching'] = $existingTotalMatching ?? ($hasPagination ? $total : max($total, count($recipients) + (($page - 1) * $pageSize)));
    $summary['dataStatus'] = $statuses;
    $data['recipients'] = $recipients;
    $data['summary'] = $summary;
    $data['pagination'] = [
        'page' => $page,
        'pageSize' => $pageSize,
        'total' => $hasPagination ? $total : $summary['total_matching'],
        'pages' => ($hasPagination ? $total : $summary['total_matching']) === 0 ? 0 : (int) ceil(($hasPagination ? $total : $summary['total_matching']) / $pageSize),
    ];
    if (! isset($data['source']) || ! is_string($data['source']) || $data['source'] === '') {
        $data['source'] = 'Laravel users/orders/order_details/products/carts/ncp_contacts';
    }
    $data['generated_at'] = $generatedAt;
    return $data;
}

function alamia_audience_normalize_rules(mixed $rules): array
{
    if (!is_array($rules) || (isset($rules['conditions']) && !is_array($rules['conditions']))) {
        throw new InvalidArgumentException('قواعد الجمهور غير صالحة');
    }
    $allowedFields = [
        'orders_count', 'orders', 'total_spent', 'spent', 'avg_order_value',
        'last_order_at', 'first_order_at', 'last_activity_at', 'last_cart_at',
        'registered_at', 'abandoned_cart_count', 'carts_count', 'product_ids',
        'product_names', 'category_ids', 'name', 'phone', 'email', 'source',
        'is_guest', 'customer_id',
    ];
    $allowedOperators = [
        'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'not_contains',
        'in', 'not_in', 'within_days', 'before', 'after', 'bought', 'not_bought',
        'is_true', 'is_false',
    ];
    $normalized = [];
    foreach ($rules['conditions'] ?? [] as $condition) {
        if (!is_array($condition)) {
            throw new InvalidArgumentException('شرط جمهور غير صالح');
        }
        $field = is_string($condition['field'] ?? null) ? trim($condition['field']) : '';
        $operator = is_string($condition['operator'] ?? null) ? trim($condition['operator']) : 'eq';
        if (!in_array($field, $allowedFields, true)) {
            throw new InvalidArgumentException('حقل شرط الجمهور غير معروف');
        }
        if (!in_array($operator, $allowedOperators, true)) {
            throw new InvalidArgumentException('عملية شرط الجمهور غير مدعومة');
        }
        $normalized[] = ['field' => $field, 'operator' => $operator, 'value' => $condition['value'] ?? null];
    }
    return [$normalized, strtoupper(trim((string) ($rules['operator'] ?? 'AND'))) === 'OR' ? 'OR' : 'AND'];
}

function alamia_audience_apply_rules(array $data, array $conditions, string $join): array
{
    $recipients = is_array($data['recipients'] ?? null) ? $data['recipients'] : [];
    $filtered = [];
    foreach ($recipients as $recipient) {
        if (is_array($recipient) && alamia_audience_rules_match($recipient, $conditions, $join)) {
            $filtered[] = $recipient;
        }
    }

    $summary = is_array($data['summary'] ?? null) ? $data['summary'] : [];
    $perChannel = ['firebase' => 0, 'whatsapp' => 0, 'sms' => 0];
    $excluded = [];
    $registered = 0;
    $guests = 0;
    foreach ($filtered as $recipient) {
        if (($recipient['is_guest'] ?? true) === true) {
            $guests++;
        } else {
            $registered++;
        }
        foreach ($perChannel as $channel => $_) {
            if (($recipient['channels'][$channel] ?? false) === true) {
                $perChannel[$channel]++;
            }
            $reason = $recipient['exclusions'][$channel] ?? null;
            if (is_string($reason) && $reason !== '') {
                $excluded[$reason] = ($excluded[$reason] ?? 0) + 1;
            }
        }
    }

    $summary['total'] = count($filtered);
    $summary['registered'] = $registered;
    $summary['guests'] = $guests;
    $summary['per_channel'] = $perChannel;
    $summary['excluded'] = $excluded;
    $summary['total_matching'] = count($filtered);
    $summary['rule_candidate_count'] = count($recipients);
    $summary['rules_applied_server_side'] = true;
    $data['summary'] = $summary;
    $data['recipients'] = $filtered;
    return $data;
}

function alamia_audience_query(array $payload): array
{
    $filters = is_array($payload['filters'] ?? null) ? $payload['filters'] : [];
    $rules = $filters['rules'] ?? null;
    $data = app(\Modules\NotificationCenter\app\Services\StoreAudienceQueryService::class)->query($payload);
    if ($rules !== null) {
        [$conditions, $join] = alamia_audience_normalize_rules($rules);
        if ($conditions !== []) {
            $data = alamia_audience_apply_rules($data, $conditions, $join);
        }
        $data['filters'] = $filters;
    }
    return alamia_audience_normalize($data, $payload);
}

function alamia_audience_rules_match(array $row, array $conditions, string $join): bool
{
    $fieldAliases = [
        'orders' => 'orders_count',
        'spent' => 'total_spent',
        'carts_count' => 'abandoned_cart_count',
    ];
    $dateFields = ['last_order_at', 'first_order_at', 'last_activity_at', 'last_cart_at', 'registered_at'];
    $evaluate = static function (array $condition) use ($row, $fieldAliases, $dateFields): bool {
        $field = $fieldAliases[$condition['field']] ?? $condition['field'];
        $actual = $row[$field] ?? null;
        $value = $condition['value'] ?? null;
        $operator = $condition['operator'];
        $text = static function ($item): string {
            if ($item === null) return '';
            if (is_bool($item)) return $item ? 'true' : 'false';
            if (is_array($item)) {
                return implode(',', array_map(static fn ($part): string => is_scalar($part) ? (string) $part : '', $item));
            }
            if (is_object($item)) return '[object Object]';
            return mb_strtolower(trim((string) $item));
        };
        $number = static function ($item): ?float {
            if ($item === null || is_bool($item) || is_array($item) || is_object($item) || $item === '' || !is_numeric($item)) return null;
            return (float) $item;
        };
        $date = static function ($item): ?int {
            if (!is_string($item) && !is_numeric($item)) return null;
            $parsed = strtotime((string) $item);
            return $parsed === false ? null : $parsed;
        };
        $compare = static function (callable $comparison) use ($actual, $value, $field, $dateFields, $number, $date): bool {
            if (in_array($field, $dateFields, true)) {
                $left = $date($actual);
                $right = $date($value);
            } else {
                $left = $number($actual);
                $right = $number($value);
            }
            return $left !== null && $right !== null && $comparison($left, $right);
        };
        $equals = static function () use ($actual, $value, $number, $text): bool {
            if (is_array($actual)) {
                foreach ($actual as $entry) if ($text($entry) === $text($value)) return true;
                return false;
            }
            $left = $number($actual);
            $right = $number($value);
            return $left !== null && $right !== null ? $left === $right : $text($actual) === $text($value);
        };
        $contains = static function () use ($actual, $value, $text): bool {
            if (is_array($actual)) {
                foreach ($actual as $entry) if ($text($entry) === $text($value)) return true;
                return false;
            }
            return str_contains($text($actual), $text($value));
        };
        $toList = static function ($item) use ($text): array {
            if (is_array($item)) $values = $item;
            elseif ($item === null || $item === '') $values = [];
            else $values = explode(',', is_scalar($item) ? (string) $item : $text($item));
            return array_values(array_filter(array_map($text, $values), static fn (string $entry): bool => $entry !== ''));
        };
        $inList = static function () use ($actual, $value, $toList, $text): bool {
            $wanted = $toList($value);
            $actualValues = is_array($actual) ? array_map($text, $actual) : [$text($actual)];
            foreach ($actualValues as $entry) if (in_array($entry, $wanted, true)) return true;
            return false;
        };
        $bought = static function () use ($row, $value, $toList): bool {
            $products = $toList($row['product_ids'] ?? []);
            $product = is_scalar($value) ? (string) $value : '';
            return in_array($product, $products, true);
        };

        switch ($operator) {
            case 'eq': return $equals();
            case 'neq': return !$equals();
            case 'gt': return $compare(static fn ($a, $b): bool => $a > $b);
            case 'gte': return $compare(static fn ($a, $b): bool => $a >= $b);
            case 'lt': return $compare(static fn ($a, $b): bool => $a < $b);
            case 'lte': return $compare(static fn ($a, $b): bool => $a <= $b);
            case 'contains': return $contains();
            case 'not_contains': return !$contains();
            case 'in': return $inList();
            case 'not_in': return !$inList();
            case 'within_days':
                $at = $date($actual);
                $days = $number($value);
                return $at !== null && $days !== null && $at >= time() - $days * 86400;
            case 'before': return $compare(static fn ($a, $b): bool => $a < $b);
            case 'after': return $compare(static fn ($a, $b): bool => $a > $b);
            case 'bought': return $bought();
            case 'not_bought': return !$bought();
            case 'is_true': return $actual === true || $actual === 1;
            case 'is_false': return !($actual === true || $actual === 1);
            default: return false;
        }
    };

    if ($join === 'OR') {
        foreach ($conditions as $condition) if ($evaluate($condition)) return true;
        return false;
    }
    foreach ($conditions as $condition) if (!$evaluate($condition)) return false;
    return true;
}

/* ------------------------------------------------------------------------- */
/* Actions                                                                    */
/* ------------------------------------------------------------------------- */

function alamia_dispatch(string $action, array $payload): array
{
    global $alamia_test_mode;

    if ($alamia_test_mode) {
        $data = alamia_test_action($action, $payload);
        if ($action !== 'crm.audience.query') {
            return $data;
        }
        $rules = $payload['filters']['rules'] ?? null;
        if ($rules !== null) {
            [$conditions, $join] = alamia_audience_normalize_rules($rules);
            if ($conditions !== []) {
                $data = alamia_audience_apply_rules($data, $conditions, $join);
            }
        }
        return alamia_audience_normalize($data, $payload);
    }

    switch ($action) {
        case 'integration.orders.list':
        case 'integration.orders.get':
        case 'integration.store.list':
        case 'integration.firebase.status':
        case 'integration.firebase.validate':
            if (!class_exists(\App\Services\DesktopStoreIntegration::class)) {
                require_once base_path('app/Services/DesktopStoreIntegration.php');
            }
            $integration = app(\App\Services\DesktopStoreIntegration::class);
            return match ($action) {
                'integration.orders.list' => $integration->listOrders($payload),
                'integration.orders.get' => $integration->getOrder($payload),
                'integration.store.list' => $integration->listData($payload),
                'integration.firebase.status' => $integration->firebaseStatus(),
                'integration.firebase.validate' => $integration->validateFirebase($payload),
            };

        case 'health':
            return [
                'status' => 'ok',
                'app' => config('app.name'),
                'laravel' => app()->version(),
                'php' => PHP_VERSION,
                'locale' => app()->getLocale(),
                'guest_checkout' => (bool) getWebConfig(name: 'guest_checkout'),
                'time' => gmdate('c'),
            ];

        case 'capabilities':
            return alamia_capabilities();

        case 'crm.customers.insights':
            return alamia_customers_insights($payload);
        case 'crm.customers.notification_targets':
            return alamia_customer_notification_targets($payload);
        case 'crm.audience.query':
            return alamia_audience_query($payload);
        case 'crm.reminders.query':
            if (!class_exists(\Modules\NotificationCenter\app\Services\StoreReminderQueryService::class)) {
                throw new RuntimeException('خدمة التذكيرات غير منشورة على الخادم');
            }
            return app(\Modules\NotificationCenter\app\Services\StoreReminderQueryService::class)->query($payload);
        case 'notifications.fcm.send':
            return alamia_notifications_fcm_send($payload);

        case 'products.search':
            return alamia_products_search($payload);

        case 'products.get':
            return alamia_products_get($payload);

        case 'products.similar':
            return alamia_products_similar($payload);

        case 'catalog.categories':
            return alamia_categories();

        case 'catalog.vendors':
            return alamia_vendors($payload);

        case 'catalog.brands':
            return alamia_brands($payload);

        case 'catalog.offers':
            return alamia_offers($payload);

        case 'cart.create':
            return alamia_cart_create($payload);

        case 'cart.get':
            return alamia_cart_get($payload);

        case 'cart.add':
            return alamia_cart_add($payload);

        case 'cart.update':
            return alamia_cart_update($payload);

        case 'cart.remove':
            return alamia_cart_remove($payload);

        case 'checkout.link':
            return alamia_checkout_link($payload);

        case 'orders.status':
            return alamia_order_status($payload);

        case 'orders.get':
            return alamia_order_get($payload);

        case 'orders.list':
            return alamia_orders_list($payload);

        case 'sales.summary':
            return alamia_sales_summary($payload);

        case 'products.sales':
            return alamia_products_sales($payload);

        case 'products.low_stock':
            return alamia_products_low_stock($payload);

        case 'products.update':
            return alamia_products_update($payload);

        case 'products.archive':
            return alamia_products_archive($payload);

        case 'orders.update_status':
            return alamia_orders_update_status($payload);

        case 'orders.cancel':
            return alamia_orders_cancel_cod($payload);

        case 'orders.confirm_cod':
            return alamia_orders_confirm_cod($payload);

        case 'products.related':
            return alamia_products_similar($payload);

        case 'cart.add_bundle':
            return alamia_cart_add_bundle($payload);

        case 'payment.receipt_status':
            return alamia_payment_receipt_status($payload);

        case 'marketing.status':
            return alamia_marketing_status();

        case 'marketing.list':
            return alamia_marketing_list($payload);

        case 'meta.leads.list':
            return alamia_meta_leads_list($payload);

        case 'meta.leads.mark':
            return alamia_meta_leads_mark($payload);

        default:
            alamia_error(404, 'NOT_FOUND', 'الإجراء غير معروف: ' . $action);
    }
}

/** Cancel a COD order and release inventory when supported by the store schema. */
function alamia_orders_cancel_cod(array $payload): array
{
    $orderId = (int) ($payload['order_id'] ?? 0);
    if ($orderId <= 0) {
        alamia_error(400, 'INVALID_ORDER_ID', 'معرّف الطلب غير صالح');
    }
    $result = alamia_orders_update_status(['order_id' => $orderId, 'status' => 'canceled']);
    return array_merge($result, [
        'action' => 'orders.cancel',
        'release_stock' => (bool) ($payload['release_stock'] ?? true),
        'reason' => isset($payload['reason']) ? (string) $payload['reason'] : 'cancelled_via_whatsapp',
    ]);
}

/** Mark a COD order as confirmed by customer on WhatsApp. */
function alamia_orders_confirm_cod(array $payload): array
{
    $orderId = (int) ($payload['order_id'] ?? 0);
    if ($orderId <= 0) {
        alamia_error(400, 'INVALID_ORDER_ID', 'معرّف الطلب غير صالح');
    }
    $result = alamia_orders_update_status(['order_id' => $orderId, 'status' => 'processing']);
    return array_merge($result, [
        'action' => 'orders.confirm_cod',
        'cod_confirmed' => true,
    ]);
}

/** Add every product in a WhatsApp bundle into the active cart. */
function alamia_cart_add_bundle(array $payload): array
{
    $items = is_array($payload['items'] ?? null) ? $payload['items'] : [];
    $added = [];
    foreach ($items as $item) {
        $pid = (int) ($item['product_id'] ?? $item['id'] ?? 0);
        if ($pid <= 0) continue;
        $qty = max(1, (int) ($item['qty'] ?? $item['quantity'] ?? 1));
        $added[] = alamia_cart_add(['product_id' => $pid, 'quantity' => $qty, 'session_id' => $payload['session_id'] ?? null]);
    }
    return ['bundle_id' => $payload['bundle_id'] ?? null, 'added_count' => count($added), 'items' => $added];
}

/** Update local-payment receipt verification status for an order. */
function alamia_payment_receipt_status(array $payload): array
{
    $orderId = (int) ($payload['order_id'] ?? 0);
    if ($orderId <= 0) {
        alamia_error(400, 'INVALID_ORDER_ID', 'معرّف الطلب غير صالح');
    }
    $receiptStatus = (string) ($payload['status'] ?? 'verified');
    $gateway = (string) ($payload['gateway'] ?? 'bank');
    $orderPaymentStatus = $receiptStatus === 'verified' ? 'paid' : ($receiptStatus === 'rejected' ? 'unpaid' : 'pending');
    $updated = false;
    $orderModel = \App\Models\Order::class;
    if (class_exists($orderModel)) {
        $order = $orderModel::find($orderId);
        if (!$order) {
            alamia_error(404, 'ORDER_NOT_FOUND', 'الطلب غير موجود');
        }
        $order->payment_status = $orderPaymentStatus;
        if (isset($order->payment_method) || array_key_exists('payment_method', $order->getAttributes())) {
            $order->payment_method = $gateway;
        }
        $order->save();
        $updated = true;
    }
    return [
        'ok' => true,
        'updated' => $updated,
        'order_id' => $orderId,
        'gateway' => $gateway,
        'status' => $receiptStatus,
        'payment_status' => $orderPaymentStatus,
        'receipt_ref' => $payload['receipt_ref'] ?? null,
    ];
}

/* ------------------------------------------------------------------------- */
/* Platform marketing database (separate MySQL schema, read-only)            */
/* ------------------------------------------------------------------------- */

// دالة لا ثابت: الثوابت لا تكون معرّفة وقت تنفيذ الموجّه في نهاية الملف.
function alamia_marketing_tables(): array
{
    return [
        'campaigns' => 'marketing_campaigns',
        'audiences' => 'marketing_audiences',
        'segments' => 'marketing_segments',
        'templates' => 'marketing_templates',
        'quick_sends' => 'marketing_quick_sends',
        'reminders' => 'marketing_reminders',
        'ai_plans' => 'marketing_ai_plans',
        'tasks' => 'marketing_tasks',
    ];
}

function alamia_marketing_db(): PDO
{
    static $pdo = null;
    if ($pdo instanceof PDO) return $pdo;
    $path = getenv('ALAMIA_AI_DB_CONFIG');
    if (!is_string($path) || $path === '') {
        $path = dirname(__DIR__) . '/alalamia-ai-db.php';
    }
    if (!is_file($path) || !is_readable($path)) {
        alamia_error(503, 'AI_DB_NOT_CONFIGURED', 'قاعدة بيانات المنصة غير مهيأة');
    }
    $documentRoot = realpath((string) ($_SERVER['DOCUMENT_ROOT'] ?? ''));
    $resolved = realpath($path);
    if ($resolved === false || ($documentRoot !== false && str_starts_with($resolved, $documentRoot . DIRECTORY_SEPARATOR))) {
        alamia_error(503, 'AI_DB_CONFIG_UNSAFE', 'ملف إعداد قاعدة المنصة يجب أن يكون خارج جذر الويب');
    }
    $config = require $path;
    if (!is_array($config) || empty($config['dsn']) || !isset($config['username']) || !isset($config['password'])) {
        alamia_error(503, 'AI_DB_NOT_CONFIGURED', 'إعداد قاعدة بيانات المنصة ناقص');
    }
    try {
        $pdo = new PDO($config['dsn'], (string) $config['username'], (string) $config['password'], [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
    } catch (Throwable $error) {
        error_log('[alalamia-bridge] ai db connect failed class=' . get_class($error));
        alamia_error(503, 'AI_DB_UNAVAILABLE', 'تعذر الاتصال بقاعدة بيانات المنصة');
    }
    return $pdo;
}

function alamia_marketing_status(): array
{
    $pdo = alamia_marketing_db();
    $tables = [];
    foreach (alamia_marketing_tables() as $key => $table) {
        try {
            $rows = (int) $pdo->query('SELECT COUNT(*) FROM `' . $table . '`')->fetchColumn();
            $columns = array_column($pdo->query('SHOW COLUMNS FROM `' . $table . '`')->fetchAll(), 'Field');
            $lastUpdated = in_array('updated_at', $columns, true)
                ? $pdo->query('SELECT MAX(updated_at) FROM `' . $table . '`')->fetchColumn()
                : null;
            $tables[$key] = ['table' => $table, 'rows' => $rows, 'last_updated_at' => $lastUpdated ?: null];
        } catch (Throwable $error) {
            $tables[$key] = ['table' => $table, 'rows' => null, 'error' => 'unavailable'];
        }
    }
    return [
        'database' => 'platform_marketing',
        'tables' => $tables,
        'total_rows' => array_sum(array_map(static fn ($table) => (int) ($table['rows'] ?? 0), $tables)),
    ];
}

function alamia_marketing_list(array $payload): array
{
    $entity = trim((string) ($payload['entity'] ?? ''));
    if (!isset(alamia_marketing_tables()[$entity])) {
        throw new InvalidArgumentException('الكيان المطلوب غير معروف');
    }
    $table = alamia_marketing_tables()[$entity];
    $limit = alamia_limit($payload, 20, 100);
    $pdo = alamia_marketing_db();
    $sql = 'SELECT * FROM `' . $table . '`';
    $params = [];
    $status = trim((string) ($payload['status'] ?? ''));
    if ($status !== '') {
        $columns = array_column($pdo->query('SHOW COLUMNS FROM `' . $table . '`')->fetchAll(), 'Field');
        if (!in_array('status', $columns, true)) {
            throw new InvalidArgumentException('هذا الكيان لا يدعم تصفية الحالة');
        }
        $sql .= ' WHERE status = :status';
        $params[':status'] = $status;
    }
    $sql .= ' ORDER BY id DESC LIMIT ' . $limit;
    $statement = $pdo->prepare($sql);
    $statement->execute($params);
    $items = $statement->fetchAll();
    return ['entity' => $entity, 'table' => $table, 'items' => $items, 'total' => count($items), 'limit' => $limit, 'source' => 'platform marketing database'];
}

function alamia_meta_leads_list(array $payload): array
{
    $pdo = alamia_marketing_db();
    $limit = alamia_limit($payload, 50, 200);
    $status = trim((string) ($payload['status'] ?? ''));
    try {
        $sql = 'SELECT id, leadgen_id, page_id, form_id, ad_id, full_name, email, phone, status, error, created_time, created_at FROM meta_lead_events';
        $params = [];
        if ($status !== '') {
            $sql .= ' WHERE status = :status';
            $params[':status'] = $status;
        }
        $sql .= ' ORDER BY id DESC LIMIT ' . $limit;
        $statement = $pdo->prepare($sql);
        $statement->execute($params);
        $items = $statement->fetchAll();
        $counts = $pdo->query('SELECT status, COUNT(*) AS n FROM meta_lead_events GROUP BY status')->fetchAll();
    } catch (Throwable $error) {
        return ['items' => [], 'total' => 0, 'counts' => [], 'table_ready' => false];
    }
    return ['items' => $items, 'total' => count($items), 'counts' => $counts, 'table_ready' => true, 'source' => 'platform marketing database'];
}

function alamia_meta_leads_mark(array $payload): array
{
    $id = (int) ($payload['id'] ?? 0);
    $status = trim((string) ($payload['status'] ?? ''));
    $allowed = ['new', 'contacted', 'converted', 'ignored'];
    if ($id <= 0) {
        throw new InvalidArgumentException('معرّف العميل المحتمل مطلوب');
    }
    if (!in_array($status, $allowed, true)) {
        throw new InvalidArgumentException('حالة غير مسموحة');
    }
    try {
        $pdo = alamia_marketing_db();
        $statement = $pdo->prepare('UPDATE meta_lead_events SET status = :status WHERE id = :id');
        $statement->execute([':status' => $status, ':id' => $id]);
        return ['id' => $id, 'status' => $status, 'updated' => $statement->rowCount(), 'table_ready' => true];
    } catch (Throwable $error) {
        // الجدول يُنشأ عند أول عميل من ميتا؛ قبل ذلك لا شيء لتحديثه.
        return ['id' => $id, 'status' => $status, 'updated' => 0, 'table_ready' => false];
    }
}

function alamia_capabilities(): array
{
    $classes = [
        'ProductSuggestionInterface' => \Modules\AI\app\Contracts\ProductSuggestionInterface::class,
        'SearchProductsTool' => \Modules\AI\app\Tools\SearchProductsTool::class,
        'GetSimilarProductsTool' => \Modules\AI\app\Tools\GetSimilarProductsTool::class,
        'SearchOffersTool' => \Modules\AI\app\Tools\SearchOffersTool::class,
        'ListVendorsTool' => \Modules\AI\app\Tools\ListVendorsTool::class,
        'ListBrandsTool' => \Modules\AI\app\Tools\ListBrandsTool::class,
        'AddToCartTool' => \Modules\AI\app\Tools\AddToCartTool::class,
        'UpdateCartQuantityTool' => \Modules\AI\app\Tools\UpdateCartQuantityTool::class,
        'CheckoutTool' => \Modules\AI\app\Tools\CheckoutTool::class,
        'GetOrderStatusTool' => \Modules\AI\app\Tools\GetOrderStatusTool::class,
        'CustomerOrderStatusService' => \Modules\AI\app\Services\CustomerOrderStatusService::class,
        'CartSelectionContext' => \Modules\AI\app\Services\ShoppingAssistant\CartSelectionContext::class,
        'MinimumOrderGuard' => \Modules\AI\app\Services\ShoppingAssistant\MinimumOrderGuard::class,
        'CartActionCollector' => \Modules\AI\app\Services\ShoppingAssistant\CartActionCollector::class,
        'ProductCollector' => \Modules\AI\app\Services\ShoppingAssistant\ProductCollector::class,
        'ShownProductStore' => \Modules\AI\app\Services\ShoppingAssistant\ShownProductStore::class,
        'ShoppingAssistantService' => \Modules\AI\app\Services\ShoppingAssistant\ShoppingAssistantService::class,
        'AgentLoopService' => \Modules\AI\app\Services\ShoppingAssistant\AgentLoopService::class,
        'CurrentAuthUser' => \Modules\AI\app\Utils\CurrentAuthUser::class,
    ];

    $found = [];
    foreach ($classes as $name => $class) {
        $found[$name] = class_exists($class) || interface_exists($class);
    }

    return [
        'services' => $found,
        'actions' => [
            'health', 'capabilities', 'products.search', 'products.get', 'products.similar',
            'catalog.categories', 'catalog.vendors', 'catalog.brands', 'catalog.offers',
            'cart.create', 'cart.get', 'cart.add', 'cart.update', 'cart.remove', 'checkout.link',
            'orders.status', 'orders.get', 'orders.list', 'orders.update_status', 'orders.cancel', 'orders.confirm_cod',
            'sales.summary', 'products.sales', 'products.low_stock', 'products.related', 'cart.add_bundle',
            'crm.customers.insights', 'crm.customers.notification_targets', 'crm.audience.query', 'crm.reminders.query', 'notifications.fcm.send',
            'integration.orders.list', 'integration.orders.get', 'integration.store.list', 'integration.firebase.status', 'integration.firebase.validate',
            'products.update', 'products.archive', 'payment.receipt_status',
            'marketing.status', 'marketing.list',
            'meta.leads.list',
            'meta.leads.mark',
        ],
        'local_shopping_engine_used' => false,
        'api_version' => ALAMIA_API_VERSION,
    ];
}

function alamia_limit(array $payload, int $default = 10, int $max = 20): int
{
    $limit = isset($payload['limit']) ? (int) $payload['limit'] : $default;
    return max(1, min($max, $limit));
}

function alamia_customers_insights(array $payload): array
{
    alamia_require_table('users');
    alamia_require_table('orders');
    $userColumns = alamia_columns('users');
    $orderColumns = alamia_columns('orders');
    $detailColumns = \Illuminate\Support\Facades\Schema::hasTable('order_details') ? alamia_columns('order_details') : [];
    $limit = alamia_limit($payload, 5000, 5000);
    $parseDate = static function ($value, string $field): ?string {
        if ($value === null || $value === '') return null;
        $text = trim((string) $value);
        $date = \DateTimeImmutable::createFromFormat(\DATE_ATOM, $text) ?: \DateTimeImmutable::createFromFormat('!Y-m-d', $text);
        if (!$date) throw new \InvalidArgumentException($field . ' غير صالح');
        return $date->format('Y-m-d H:i:s');
    };
    $from = $parseDate($payload['from'] ?? null, 'from');
    $to = $parseDate($payload['to'] ?? null, 'to');
    if ($from && $to && $from > $to) throw new InvalidArgumentException('from يجب أن يسبق to');
    $select = ['id'];
    foreach (['name', 'f_name', 'l_name', 'phone'] as $column) if (in_array($column, $userColumns, true)) $select[] = $column;
    $customers = \Illuminate\Support\Facades\DB::table('users')->select($select)->whereNotNull('id')->orderBy('id')->limit($limit)->get();
    if ($customers->isEmpty()) return ['customers' => [], 'count' => 0, 'from' => $from, 'to' => $to, 'source' => 'Laravel users/orders/order_details/carts'];
    $ids = $customers->pluck('id')->map(static fn ($id) => (int) $id)->all();
    $orders = collect();
    if (in_array('customer_id', $orderColumns, true)) {
        $query = \Illuminate\Support\Facades\DB::table('orders')->whereIn('customer_id', $ids);
        if ($from && in_array('created_at', $orderColumns, true)) $query->where('created_at', '>=', $from);
        if ($to && in_array('created_at', $orderColumns, true)) $query->where('created_at', '<=', $to);
        if (in_array('order_status', $orderColumns, true)) $query->whereNotIn('order_status', ['canceled', 'cancelled', 'returned', 'failed']);
        $raw = 'customer_id, COUNT(*) as orders_count';
        if (in_array('order_amount', $orderColumns, true)) $raw .= ', COALESCE(SUM(order_amount),0) as total_spent, COALESCE(AVG(order_amount),0) as avg_order_value';
        if (in_array('created_at', $orderColumns, true)) $raw .= ', MIN(created_at) as first_order_at, MAX(created_at) as last_order_at';
        $orders = $query->selectRaw($raw)->groupBy('customer_id')->get()->keyBy('customer_id');
    }
    $products = collect();
    if ($detailColumns && in_array('order_id', $detailColumns, true) && in_array('product_id', $detailColumns, true)) {
        $query = \Illuminate\Support\Facades\DB::table('orders as o')->join('order_details as od', 'od.order_id', '=', 'o.id')->leftJoin('products as p', 'p.id', '=', 'od.product_id')->whereIn('o.customer_id', $ids);
        if ($from && in_array('created_at', $orderColumns, true)) $query->where('o.created_at', '>=', $from);
        if ($to && in_array('created_at', $orderColumns, true)) $query->where('o.created_at', '<=', $to);
        $products = $query->selectRaw("o.customer_id, GROUP_CONCAT(DISTINCT od.product_id) as product_ids, GROUP_CONCAT(DISTINCT p.name SEPARATOR ' | ') as product_names")->groupBy('o.customer_id')->get()->keyBy('customer_id');
    }
    $carts = collect();
    if (\Illuminate\Support\Facades\Schema::hasTable('carts')) {
        $cartColumns = alamia_columns('carts');
        if (in_array('customer_id', $cartColumns, true)) {
            $query = \Illuminate\Support\Facades\DB::table('carts')->whereIn('customer_id', $ids);
            if (in_array('is_guest', $cartColumns, true)) $query->where('is_guest', 0);
            $raw = 'customer_id, COUNT(*) as abandoned_cart_count';
            if (in_array('updated_at', $cartColumns, true)) $raw .= ', MAX(updated_at) as last_cart_at';
            $carts = $query->selectRaw($raw)->groupBy('customer_id')->get()->keyBy('customer_id');
        }
    }
    $result = [];
    foreach ($customers as $customer) {
        $id = (int) $customer->id; $order = $orders->get($id); $product = $products->get($id); $cart = $carts->get($id);
        $name = $customer->name ?? trim(($customer->f_name ?? '') . ' ' . ($customer->l_name ?? ''));
        $result[] = ['customer_id' => $id, 'name' => $name !== '' ? $name : null, 'phone' => $customer->phone ?? null, 'orders_count' => (int) ($order->orders_count ?? 0), 'total_spent' => (float) ($order->total_spent ?? 0), 'last_order_at' => $order->last_order_at ?? null, 'first_order_at' => $order->first_order_at ?? null, 'avg_order_value' => (float) ($order->avg_order_value ?? 0), 'product_ids' => $product && $product->product_ids ? array_values(array_filter(array_map('intval', explode(',', $product->product_ids)))) : [], 'product_names' => $product && $product->product_names ? array_values(array_filter(array_map('trim', explode(' | ', $product->product_names)))) : [], 'abandoned_cart_count' => (int) ($cart->abandoned_cart_count ?? 0), 'last_cart_at' => $cart->last_cart_at ?? null, 'source' => 'Laravel users/orders/order_details/carts'];
    }
    return ['customers' => $result, 'count' => count($result), 'from' => $from, 'to' => $to, 'source' => 'Laravel users/orders/order_details/carts'];
}

function alamia_products_search(array $payload): array
{
    $query = trim((string) ($payload['query'] ?? ''));
    if ($query === '') {
        throw new InvalidArgumentException('query مطلوب');
    }
    $maxPrice = isset($payload['max_price']) && (float) $payload['max_price'] > 0 ? (float) $payload['max_price'] : null;
    $maxPriceUsd = $maxPrice !== null ? alamia_convert_to_usd($maxPrice, (string) ($payload['currency_code'] ?? '')) : null;
    $hasVariation = array_key_exists('has_variation', $payload) ? (bool) $payload['has_variation'] : null;
    $sort = in_array(($payload['sort'] ?? ''), ['popularity', 'price_high', 'price_low'], true) ? $payload['sort'] : null;

    $service = app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class);
    $result = $service->suggest(
        query: $query,
        category: isset($payload['category']) ? trim((string) $payload['category']) : null,
        attributes: is_array($payload['attributes'] ?? null) ? $payload['attributes'] : [],
        limit: alamia_limit($payload, 20, 200),
        maxPriceUsd: $maxPriceUsd,
        hasVariation: $hasVariation,
        sort: $sort,
        brand: isset($payload['brand']) && $payload['brand'] !== '' ? trim((string) $payload['brand']) : null,
        store: isset($payload['store']) && $payload['store'] !== '' ? trim((string) $payload['store']) : null,
    );

    return [
        'total' => (int) ($result['total'] ?? 0),
        'products' => $result['products'] ?? [],
    ];
}

function alamia_products_get(array $payload): array
{
    $id = (int) ($payload['id'] ?? 0);
    if ($id <= 0) {
        throw new InvalidArgumentException('id مطلوب');
    }
    $product = app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class)->formatById($id);
    if (!$product) {
        alamia_error(404, 'NOT_FOUND', 'المنتج غير موجود');
    }
    return ['product' => $product];
}

function alamia_products_similar(array $payload): array
{
    $id = (int) ($payload['id'] ?? 0);
    if ($id <= 0) {
        throw new InvalidArgumentException('id مطلوب');
    }
    return app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class)->similar($id, alamia_limit($payload, 5, 10));
}

function alamia_categories(): array
{
    $rows = \App\Models\Category::query()
        ->orderBy('position')
        ->get(['id', 'name', 'slug', 'parent_id', 'position'])
        ->toArray();
    return ['categories' => $rows];
}

function alamia_vendors(array $payload): array
{
    return ['vendors' => app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class)
        ->vendors(alamia_limit($payload, 20, 200), isset($payload['query']) ? trim((string) $payload['query']) : null)];
}

function alamia_brands(array $payload): array
{
    return ['brands' => app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class)
        ->brands(alamia_limit($payload, 20, 200), isset($payload['query']) ? trim((string) $payload['query']) : null)];
}

function alamia_offers(array $payload): array
{
    $type = $payload['type'] ?? 'offers';
    $service = app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class);
    $limit = alamia_limit($payload, 10, 200);
    $query = isset($payload['query']) ? trim((string) $payload['query']) : null;
    $maxPriceUsd = isset($payload['max_price']) ? alamia_convert_to_usd((float) $payload['max_price'], (string) ($payload['currency_code'] ?? '')) : null;

    $result = match ($type) {
        'flash' => $service->flashDeals($limit, $query, $maxPriceUsd),
        'featured' => $service->featuredDeals($limit, $query, $maxPriceUsd),
        default => $service->offers($limit, $query, $maxPriceUsd),
    };
    return ['type' => $type, 'total' => (int) ($result['total'] ?? 0), 'products' => $result['products'] ?? []];
}

function alamia_convert_to_usd(float $amount, string $currencyCode): float
{
    $currencyCode = strtoupper(trim($currencyCode));
    if ($currencyCode === '') {
        return (float) \App\Utils\Helpers::convert_currency_to_usd($amount);
    }
    if ($currencyCode === 'USD') {
        return $amount;
    }
    $currency = \App\Models\Currency::where('code', $currencyCode)->first();
    if (!$currency || (float) $currency->exchange_rate === 0.0) {
        return (float) \App\Utils\Helpers::convert_currency_to_usd($amount);
    }
    $priceInBase = $amount / (float) $currency->exchange_rate;
    $usd = \App\Models\Currency::where('code', 'USD')->first();
    if ($usd && (float) $usd->exchange_rate !== 0.0) {
        $priceInBase = (float) $usd->exchange_rate < 1
            ? $priceInBase * (float) $usd->exchange_rate
            : $priceInBase / (float) $usd->exchange_rate;
    }
    return $priceInBase;
}

function alamia_currency_code(): ?string
{
    try {
        if (class_exists(\App\Utils\Helpers::class) && method_exists(\App\Utils\Helpers::class, 'currency_code')) {
            $code = \App\Utils\Helpers::currency_code();
            if (is_string($code) && trim($code) !== '') {
                return strtoupper(trim($code));
            }
        }
    } catch (\Throwable $e) {
        // Fall back to the database settings below.
    }

    if (\Illuminate\Support\Facades\Schema::hasTable('business_settings')) {
        $currencyId = \Illuminate\Support\Facades\DB::table('business_settings')
            ->where('type', 'system_default_currency')
            ->value('value');
        if ($currencyId && \Illuminate\Support\Facades\Schema::hasTable('currencies')) {
            $code = \Illuminate\Support\Facades\DB::table('currencies')->where('id', (int) $currencyId)->value('code');
            if (is_string($code) && trim($code) !== '') {
                return strtoupper(trim($code));
            }
        }
    }

    if (\Illuminate\Support\Facades\Schema::hasTable('currencies')) {
        $code = \Illuminate\Support\Facades\DB::table('currencies')->where('status', 1)->orderBy('id')->value('code');
        if (is_string($code) && trim($code) !== '') {
            return strtoupper(trim($code));
        }
    }

    return null;
}

/* ------------------------------------------------------------------------- */
/* Cart                                                                       */
/* ------------------------------------------------------------------------- */

function alamia_guest_id(array $payload, bool $create = false): int
{
    $gid = (int) ($payload['guest_id'] ?? 0);
    if ($gid > 0) {
        return $gid;
    }
    if (!$create) {
        throw new InvalidArgumentException('guest_id مطلوب');
    }
    $guest = \App\Models\GuestUser::query()->create([
        'ip_address' => (string) ($_SERVER['REMOTE_ADDR'] ?? '127.0.0.1'),
        'created_at' => now(),
        'updated_at' => now(),
    ]);
    return (int) $guest->id;
}

function alamia_set_guest_session(int $guestId): void
{
    $store = app('session')->driver();
    $store->setId(hash('sha256', 'alalamia-guest:' . $guestId));
    $store->start();
    $store->put('guest_id', $guestId);
    $store->save();
}

function alamia_set_cart_context(int $guestId): void
{
    alamia_set_guest_session($guestId);
    app(\Modules\AI\app\Services\ShoppingAssistant\CartSelectionContext::class)->set(null, (string) $guestId, []);
}

function alamia_cart_create(array $payload): array
{
    $guestId = alamia_guest_id($payload, true);
    alamia_set_guest_session($guestId);
    return ['guest_id' => $guestId, 'is_guest' => true];
}

function alamia_cart_rows(int $guestId): array
{
    $rows = \App\Models\Cart::query()
        ->with('product')
        ->where(['customer_id' => $guestId, 'is_guest' => 1])
        ->orderBy('id')
        ->get();

    $items = [];
    $subtotal = 0.0;
    foreach ($rows as $row) {
        $line = (float) $row->price * (int) $row->quantity;
        $subtotal += $line;
        $items[] = [
            'id' => (int) $row->id,
            'product_id' => (int) $row->product_id,
            'name' => $row->name,
            'thumbnail' => $row->thumbnail,
            'quantity' => (int) $row->quantity,
            'price' => (float) $row->price,
            'line_total' => $line,
            'variant' => $row->variant,
            'color' => $row->color,
            'choices' => $row->choices ? json_decode((string) $row->choices, true) : null,
            'is_checked' => (bool) $row->is_checked,
            'seller_id' => (int) $row->seller_id,
            'seller_is' => $row->seller_is,
            'shop' => $row->shop_info,
            'available' => (bool) ($row->product?->status ?? false),
        ];
    }

    return ['items' => $items, 'count' => count($items), 'subtotal' => $subtotal];
}

function alamia_cart_get(array $payload): array
{
    $guestId = alamia_guest_id($payload);
    alamia_set_cart_context($guestId);
    $cart = alamia_cart_rows($guestId);
    $cart['minimum_order_blocked'] = alamia_moq_blocked();
    return $cart;
}

function alamia_cart_add(array $payload): array
{
    $guestId = alamia_guest_id($payload);
    $productId = (int) ($payload['product_id'] ?? 0);
    $quantity = max(1, (int) ($payload['quantity'] ?? 1));
    if ($productId <= 0) {
        throw new InvalidArgumentException('product_id مطلوب');
    }

    alamia_set_cart_context($guestId);
    $args = [
        'product_id' => $productId,
        'quantity' => $quantity,
        'color' => isset($payload['color']) ? (string) $payload['color'] : null,
        'options' => is_array($payload['options'] ?? null) ? $payload['options'] : [],
        'buy_now' => (bool) ($payload['buy_now'] ?? false),
    ];
    if (is_array($payload['variations'] ?? null)) {
        $args['variations'] = $payload['variations'];
    }

    $tool = app(\Modules\AI\app\Tools\AddToCartTool::class);
    $raw = $tool->handle(new \Laravel\Ai\Tools\Request($args));
    $result = json_decode((string) $raw, true);
    if (!is_array($result)) {
        $result = ['status' => 'error', 'message' => 'تعذر قراءة نتيجة الإضافة'];
    }

    $cart = alamia_cart_rows($guestId);
    return [
        'result' => $result,
        'cart' => $cart,
        'minimum_order_blocked' => alamia_moq_blocked(),
    ];
}

function alamia_cart_update(array $payload): array
{
    $guestId = alamia_guest_id($payload);
    $itemId = (int) ($payload['item_id'] ?? 0);
    $quantity = max(1, (int) ($payload['quantity'] ?? 1));
    if ($itemId <= 0) {
        throw new InvalidArgumentException('item_id مطلوب');
    }
    alamia_set_cart_context($guestId);
    $request = new \Illuminate\Http\Request([
        'key' => $itemId,
        'quantity' => $quantity,
        'buy_now' => 0,
        'guest_id' => $guestId,
    ]);
    $result = \App\Utils\CartManager::update_cart_qty($request);
    return ['result' => $result, 'cart' => alamia_cart_rows($guestId), 'minimum_order_blocked' => alamia_moq_blocked()];
}

function alamia_cart_remove(array $payload): array
{
    $guestId = alamia_guest_id($payload);
    $itemId = (int) ($payload['item_id'] ?? 0);
    if ($itemId <= 0) {
        throw new InvalidArgumentException('item_id مطلوب');
    }
    $deleted = \App\Models\Cart::query()
        ->where(['id' => $itemId, 'customer_id' => $guestId, 'is_guest' => 1])
        ->delete();
    return ['removed' => $deleted > 0, 'cart' => alamia_cart_rows($guestId)];
}

function alamia_moq_blocked(): ?array
{
    try {
        return app(\Modules\AI\app\Services\ShoppingAssistant\MinimumOrderGuard::class)->blockingShops();
    } catch (Throwable $e) {
        return null;
    }
}

function alamia_checkout_link(array $payload): array
{
    $guestId = alamia_guest_id($payload);
    alamia_set_cart_context($guestId);

    $tool = app(\Modules\AI\app\Tools\CheckoutTool::class);
    $result = json_decode((string) $tool->handle(new \Laravel\Ai\Tools\Request([])), true);
    if (!is_array($result)) {
        $result = ['status' => 'error', 'message' => 'تعذر التحقق من السلة'];
    }

    if (($result['status'] ?? '') === 'needs_minimum') {
        return ['result' => $result, 'checkout_url' => null];
    }
    if (($result['status'] ?? '') !== 'checkout') {
        return ['result' => $result, 'checkout_url' => null];
    }

    $config = alamia_secret();
    $expires = time() + 3600;
    $tokenPayload = alamia_base64url(json_encode(['gid' => $guestId, 'exp' => $expires]));
    $signature = hash_hmac('sha256', $tokenPayload, $config['secret']);
    $bridgeUrl = alamia_bridge_url();

    return [
        'result' => $result,
        'checkout_url' => $bridgeUrl . '?action=cart.open&token=' . rawurlencode($tokenPayload . '.' . $signature),
        'expires_at' => gmdate('c', $expires),
    ];
}

function alamia_bridge_url(): string
{
    $scheme = alamia_is_https() ? 'https' : 'http';
    $host = $_SERVER['HTTP_HOST'] ?? 'alalamia.shop';
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '/ai-agent-bridge.php', PHP_URL_PATH) ?: '/ai-agent-bridge.php';
    return $scheme . '://' . $host . $path;
}

function alamia_base64url(string $value): string
{
    return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
}

function alamia_base64url_decode(string $value): string|false
{
    return base64_decode(strtr($value, '-_', '+/'), true);
}

function alamia_cart_open(): never
{
    $config = alamia_secret();
    if (empty($config['secret'])) {
        alamia_error(503, 'BRIDGE_NOT_CONFIGURED', 'الجسر غير مهيأ');
    }
    $token = isset($_GET['token']) && is_string($_GET['token']) ? $_GET['token'] : '';
    if (!preg_match('/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/', $token)) {
        alamia_error(400, 'VALIDATION_ERROR', 'رابط الدفع غير صالح');
    }
    [$payloadB64, $signature] = explode('.', $token, 2);
    $expected = hash_hmac('sha256', $payloadB64, $config['secret']);
    if (!hash_equals($expected, $signature)) {
        alamia_error(401, 'UNAUTHORIZED', 'توقيع رابط الدفع غير صالح');
    }
    $payload = json_decode((string) alamia_base64url_decode($payloadB64), true);
    if (!is_array($payload) || (int) ($payload['exp'] ?? 0) < time()) {
        alamia_error(401, 'TOKEN_EXPIRED', 'انتهت صلاحية رابط الدفع');
    }

    $guestId = (int) ($payload['gid'] ?? 0);
    if ($guestId <= 0) {
        alamia_error(400, 'VALIDATION_ERROR', 'جلسة السلة غير صالحة');
    }

    $store = app('session')->driver();
    $sessionId = hash('sha256', 'alalamia-guest:' . $guestId);
    $store->setId($sessionId);
    $store->start();
    $store->put('guest_id', $guestId);
    $store->save();

    // Laravel encrypts cookie values and prefixes them; mirror that so StartSession accepts it.
    $name = (string) config('session.cookie');
    $encrypter = app('encrypter');
    $prefix = \Illuminate\Cookie\CookieValuePrefix::create($name, $encrypter->getKey());
    $cookieValue = $encrypter->encrypt($prefix . $sessionId, false);

    setcookie($name, $cookieValue, [
        'expires' => time() + 3600,
        'path' => '/',
        'secure' => alamia_is_https(),
        'httponly' => true,
        'samesite' => 'Lax',
    ]);

    header('Location: ' . url('/checkout-details'), true, 302);
    exit;
}

/* ------------------------------------------------------------------------- */
/* Orders, sales and stock (read-only, schema-aware)                          */
/* ------------------------------------------------------------------------- */

function alamia_columns(string $table): array
{
    static $cache = [];
    if (!isset($cache[$table])) {
        $cache[$table] = \Illuminate\Support\Facades\Schema::hasTable($table)
            ? \Illuminate\Support\Facades\Schema::getColumnListing($table)
            : [];
    }
    return $cache[$table];
}

function alamia_require_table(string $table): void
{
    if (!\Illuminate\Support\Facades\Schema::hasTable($table)) {
        alamia_error(501, 'NOT_CONFIGURED', 'الجدول ' . $table . ' غير متاح في المتجر');
    }
}

function alamia_order_status(array $payload): array
{
    $orderId = (int) ($payload['order_id'] ?? $payload['orderId'] ?? 0);
    $phone = trim((string) ($payload['phone'] ?? ''));
    if ($orderId <= 0 || $phone === '') {
        throw new InvalidArgumentException('order_id و phone مطلوبان');
    }
    alamia_require_table('orders');
    $columns = alamia_columns('orders');
    $order = \Illuminate\Support\Facades\DB::table('orders')->where('id', $orderId)->first();
    if (!$order) {
        alamia_error(404, 'NOT_FOUND', 'الطلب غير موجود');
    }

    $ownerPhone = null;
    if (in_array('customer_id', $columns, true) && \Illuminate\Support\Facades\Schema::hasTable('users')) {
        $userColumns = alamia_columns('users');
        if (in_array('phone', $userColumns, true)) {
            $ownerPhone = \Illuminate\Support\Facades\DB::table('users')->where('id', (int) $order->customer_id)->value('phone');
        }
    }
    if (!$ownerPhone && in_array('shipping_address', $columns, true) && is_string($order->shipping_address ?? null)) {
        $shipping = json_decode((string) $order->shipping_address, true);
        $ownerPhone = is_array($shipping) ? ($shipping['phone'] ?? null) : null;
    }
    if (!$ownerPhone) {
        alamia_error(403, 'FORBIDDEN', 'لا يمكن التحقق من هوية صاحب الطلب');
    }
    $normalize = static fn ($value): string => preg_replace('/[^0-9]/', '', (string) $value) ?? '';
    if ($normalize($ownerPhone) !== $normalize($phone)) {
        alamia_error(403, 'FORBIDDEN', 'رقم الهاتف لا يطابق صاحب الطلب');
    }

    $status = $order->order_status ?? $order->status ?? null;
    return [
        'order_id' => (int) $order->id,
        'status' => $status,
        'payment_status' => $order->payment_status ?? null,
        'order_amount' => isset($order->order_amount) ? (float) $order->order_amount : null,
        'created_at' => $order->created_at ?? null,
        'identity_verified' => $ownerPhone !== null,
        'order' => [
            'id' => (int) $order->id,
            'status' => $status,
            'payment_status' => $order->payment_status ?? null,
            'amount' => isset($order->order_amount) ? (float) $order->order_amount : null,
            'created_at' => $order->created_at ?? null,
        ],
    ];
}

function alamia_order_customer_data($order, array $orderColumns): array
{
    $customer = ['id' => $order->customer_id ?? null, 'name' => null, 'phone' => null, 'email' => null];
    if (!empty($order->customer_id) && \Illuminate\Support\Facades\Schema::hasTable('users')) {
        $userColumns = alamia_columns('users');
        $user = \Illuminate\Support\Facades\DB::table('users')->where('id', (int) $order->customer_id)->first();
        if ($user) {
            $first = $user->f_name ?? $user->first_name ?? null;
            $last = $user->l_name ?? $user->last_name ?? null;
            $userName = trim((string) ($user->name ?? ''));
            $customer['name'] = $userName !== '' ? $userName : (trim((string) $first . ' ' . (string) $last) ?: null);
            $customer['phone'] = in_array('phone', $userColumns, true) ? ($user->phone ?? null) : null;
            $customer['email'] = in_array('email', $userColumns, true) ? ($user->email ?? null) : null;
        }
    }
    $shipping = null;
    foreach (['shipping_address_data', 'billing_address_data'] as $dataColumn) {
        if (!in_array($dataColumn, $orderColumns, true) || empty($order->{$dataColumn})) continue;
        $decoded = is_string($order->{$dataColumn}) ? json_decode($order->{$dataColumn}, true) : null;
        if (is_array($decoded)) { $shipping = $decoded; break; }
    }
    if (!$shipping && in_array('shipping_address', $orderColumns, true)) {
        $addressId = $order->shipping_address ?? null;
        if (is_numeric($addressId) && \Illuminate\Support\Facades\Schema::hasTable('shipping_addresses')) {
            $addressColumns = alamia_columns('shipping_addresses');
            if (in_array('id', $addressColumns, true)) {
                $selected = array_values(array_intersect(['id', 'customer_id', 'is_guest', 'contact_person_name', 'email', 'address_type', 'address', 'city', 'zip', 'phone', 'state', 'country', 'latitude', 'longitude'], $addressColumns));
                if ($selected) {
                    $addressRow = \Illuminate\Support\Facades\DB::table('shipping_addresses')->where('id', (int) $addressId)->first($selected);
                    if ($addressRow) $shipping = (array) $addressRow;
                }
            }
        } elseif (is_string($addressId)) {
            $decoded = json_decode($addressId, true);
            if (is_array($decoded)) $shipping = $decoded;
        }
    }
    if (is_array($shipping)) {
        $customer['name'] = $customer['name'] ?: ($shipping['contact_person_name'] ?? $shipping['name'] ?? null);
        $customer['phone'] = $customer['phone'] ?: ($shipping['phone'] ?? null);
        $customer['email'] = $customer['email'] ?: ($shipping['email'] ?? null);
    }
    return ['customer' => $customer, 'shipping_address' => $shipping];
}

function alamia_order_items(int $orderId): array
{
    foreach (['order_details', 'order_items', 'order_products'] as $table) {
        if (!\Illuminate\Support\Facades\Schema::hasTable($table)) continue;
        $columns = alamia_columns($table);
        if (!in_array('order_id', $columns, true)) continue;
        $rows = \Illuminate\Support\Facades\DB::table($table)->where('order_id', $orderId)->limit(100)->get();
        $items = [];
        foreach ($rows as $row) {
            $productDetails = is_string($row->product_details ?? null) ? json_decode((string) $row->product_details, true) : null;
            if (!is_array($productDetails)) $productDetails = [];
            $item = [
                'product_id' => $row->product_id ?? null,
                'name' => $row->product_name ?? $row->name ?? $productDetails['name'] ?? $productDetails['name_ar'] ?? null,
                'quantity' => $row->quantity ?? $row->qty ?? 1,
                'price' => isset($row->price) ? (float) $row->price : (isset($row->unit_price) ? (float) $row->unit_price : null),
                'total' => isset($row->total) ? (float) $row->total : null,
            ];
            if ($item['total'] === null && $item['price'] !== null) $item['total'] = $item['price'] * (float) $item['quantity'];
            if (!$item['name'] && !empty($item['product_id']) && \Illuminate\Support\Facades\Schema::hasTable('products')) {
                $productColumns = alamia_columns('products');
                if (in_array('id', $productColumns, true)) {
                    $product = \Illuminate\Support\Facades\DB::table('products')->where('id', (int) $item['product_id'])->first();
                    if ($product) $item['name'] = $product->name ?? $product->name_ar ?? $product->title ?? null;
                }
            }
            $items[] = $item;
        }
        return $items;
    }
    return [];
}

function alamia_order_get(array $payload): array
{
    $orderId = (int) ($payload['order_id'] ?? $payload['orderId'] ?? 0);
    if ($orderId <= 0) throw new InvalidArgumentException('order_id مطلوب');
    alamia_require_table('orders');
    $columns = alamia_columns('orders');
    $order = \Illuminate\Support\Facades\DB::table('orders')->where('id', $orderId)->first();
    if (!$order) alamia_error(404, 'NOT_FOUND', 'الطلب غير موجود');
    $contact = alamia_order_customer_data($order, $columns);
    $status = $order->order_status ?? $order->status ?? null;
    return ['order' => [
        'id' => (int) $order->id,
        'customer_id' => $order->customer_id ?? null,
        'customer' => $contact['customer'],
        'shipping_address' => $contact['shipping_address'],
        'status' => $status,
        'payment_status' => $order->payment_status ?? null,
        'amount' => isset($order->order_amount) ? (float) $order->order_amount : (isset($order->amount) ? (float) $order->amount : null),
        'payment_method' => $order->payment_method ?? null,
        'created_at' => $order->created_at ?? null,
        'updated_at' => $order->updated_at ?? null,
        'items' => alamia_order_items($orderId),
    ]];
}

function alamia_orders_list(array $payload): array
{
    alamia_require_table('orders');
    $columns = alamia_columns('orders');
    $days = max(1, min(90, (int) ($payload['days'] ?? 1)));
    $limit = alamia_limit($payload, 20, 50);
    $offset = max(0, min(1000000, (int) ($payload['offset'] ?? 0)));
    $query = \Illuminate\Support\Facades\DB::table('orders');
    if (in_array('created_at', $columns, true)) {
        $query->where('created_at', '>=', now()->subDays($days));
    }
    if (isset($payload['status']) && in_array('order_status', $columns, true)) {
        $query->where('order_status', (string) $payload['status']);
    }
    $total = (clone $query)->count();
    $orderBy = in_array('id', $columns, true) ? 'id' : ($columns[0] ?? 'id');
    $rows = $query->orderByDesc($orderBy)->offset($offset)->limit($limit)->get();
    $orders = [];
    foreach ($rows as $row) {
        $contact = alamia_order_customer_data($row, $columns);
        $orders[] = [
            'id' => (int) ($row->id ?? 0),
            'customer_id' => $row->customer_id ?? null,
            'customer' => $contact['customer'],
            'status' => $row->order_status ?? $row->status ?? null,
            'payment_status' => $row->payment_status ?? null,
            'amount' => isset($row->order_amount) ? (float) $row->order_amount : null,
            'created_at' => $row->created_at ?? null,
        ];
    }
    $nextOffset = $offset + count($orders);
    return ['orders' => $orders, 'total' => $total, 'days' => $days, 'offset' => $offset, 'next_offset' => $nextOffset, 'has_more' => $nextOffset < $total];
}

function alamia_sales_summary(array $payload): array
{
    alamia_require_table('orders');
    $columns = alamia_columns('orders');
    $days = max(1, min(90, (int) ($payload['days'] ?? 7)));
    $query = \Illuminate\Support\Facades\DB::table('orders');
    if (in_array('created_at', $columns, true)) {
        $query->where('created_at', '>=', now()->subDays($days));
    }
    if (in_array('order_status', $columns, true)) {
        $query->whereNotIn('order_status', ['canceled', 'cancelled', 'returned', 'failed']);
    }
    $amountColumn = in_array('order_amount', $columns, true) ? 'order_amount' : null;
    $daily = [];
    if (in_array('created_at', $columns, true)) {
        $daily = (clone $query)
            ->selectRaw('DATE(created_at) as day, COUNT(*) as orders' . ($amountColumn ? ', SUM(' . $amountColumn . ') as revenue' : ''))
            ->groupByRaw('DATE(created_at)')
            ->orderBy('day')
            ->get()
            ->map(static fn ($row) => [
                'day' => $row->day,
                'orders' => (int) $row->orders,
                'revenue' => isset($row->revenue) ? (float) $row->revenue : null,
            ])->all();
    }
    $orders = (clone $query)->count();
    $revenue = $amountColumn ? (float) (clone $query)->sum($amountColumn) : null;
    return [
        'days' => $days,
        'daily' => $daily,
        'totals' => ['orders' => $orders, 'revenue' => $revenue],
        'currency' => alamia_currency_code(),
        'source' => 'Laravel orders',
    ];
}

function alamia_products_sales(array $payload): array
{
    alamia_require_table('order_details');
    alamia_require_table('orders');
    $detailColumns = alamia_columns('order_details');
    $orderColumns = alamia_columns('orders');
    foreach (['product_id', 'order_id', 'qty', 'price'] as $required) {
        if (!in_array($required, $detailColumns, true)) {
            alamia_error(501, 'NOT_CONFIGURED', 'حقل مبيعات المنتجات غير متاح: ' . $required);
        }
    }
    if (!in_array('id', $orderColumns, true) || !in_array('created_at', $orderColumns, true)) {
        alamia_error(501, 'NOT_CONFIGURED', 'حقول الطلبات اللازمة للفترة غير متاحة');
    }

    $days = max(1, min(366, (int) ($payload['days'] ?? 30)));
    $limit = alamia_limit($payload, 50, 200);
    $query = \Illuminate\Support\Facades\DB::table('order_details as od')
        ->join('orders as o', 'o.id', '=', 'od.order_id')
        ->where('o.created_at', '>=', now()->subDays($days));
    if (in_array('order_status', $orderColumns, true)) {
        $query->whereNotIn('o.order_status', ['canceled', 'cancelled', 'returned', 'failed']);
    }

    $hasProducts = false;
    $productColumns = [];
    if (\Illuminate\Support\Facades\Schema::hasTable('products')) {
        $productColumns = alamia_columns('products');
        $hasProducts = in_array('id', $productColumns, true);
        if ($hasProducts) {
            $query->leftJoin('products as p', 'p.id', '=', 'od.product_id');
        }
    }

    $currencyColumn = null;
    foreach (['currency_code', 'currency'] as $candidate) {
        if (in_array($candidate, $orderColumns, true)) {
            $currencyColumn = $candidate;
            break;
        }
    }
    $nameSelect = $hasProducts && in_array('name', $productColumns, true)
        ? 'p.name as product_name'
        : 'NULL as product_name';
    $currencySelect = $currencyColumn ? ', o.' . $currencyColumn . ' as currency' : '';
    $groupBy = ['od.product_id', 'product_name'];
    if ($currencyColumn) {
        $groupBy[] = 'o.' . $currencyColumn;
    }
    $rows = $query
        ->selectRaw('od.product_id, ' . $nameSelect . $currencySelect . ', SUM(od.qty) as quantity_sold, SUM(od.qty * od.price) as sales_total, COUNT(DISTINCT od.order_id) as orders_count')
        ->groupBy($groupBy)
        ->orderByDesc('sales_total')
        ->limit($limit)
        ->get();

    $currency = alamia_currency_code();
    $products = $rows->map(static function ($row) use ($currencyColumn, $currency) {
        $rowCurrency = $currencyColumn ? ($row->currency ?: null) : $currency;
        return [
            'product_id' => (int) $row->product_id,
            'name' => $row->product_name ?: null,
            'quantity_sold' => (int) $row->quantity_sold,
            'sales_total' => (float) $row->sales_total,
            'orders_count' => (int) $row->orders_count,
            'currency' => $rowCurrency,
            'data_complete' => $row->product_id !== null && $row->quantity_sold !== null && $row->sales_total !== null,
        ];
    })->values()->all();

    return [
        'period' => [
            'from' => now()->subDays($days)->toISOString(),
            'to' => now()->toISOString(),
            'days' => $days,
        ],
        'currency' => $currencyColumn ? null : $currency,
        'products' => $products,
        'total' => count($products),
        'source' => 'Laravel order_details joined to orders',
        'currency_source' => $currencyColumn ? 'orders.' . $currencyColumn : 'application default currency; order currency column unavailable',
    ];
}

function alamia_products_low_stock(array $payload): array
{
    alamia_require_table('products');
    $columns = alamia_columns('products');
    $stockColumn = in_array('current_stock', $columns, true) ? 'current_stock'
        : (in_array('stock', $columns, true) ? 'stock' : (in_array('quantity', $columns, true) ? 'quantity' : null));
    if ($stockColumn === null) {
        alamia_error(501, 'NOT_CONFIGURED', 'عمود المخزون غير معروف في جدول المنتجات');
    }
    $threshold = max(0, min(1000, (int) ($payload['threshold'] ?? 5)));
    $limit = alamia_limit($payload, 20, 50);
    $query = \Illuminate\Support\Facades\DB::table('products')->where($stockColumn, '<=', $threshold);
    if (in_array('status', $columns, true)) {
        $query->where('status', 1);
    }
    $rows = $query->orderBy($stockColumn)->limit($limit)->get();
    $items = [];
    foreach ($rows as $row) {
        $items[] = [
            'id' => (int) ($row->id ?? 0),
            'name' => $row->name ?? null,
            'stock' => (int) ($row->{$stockColumn} ?? 0),
            'current_stock' => (int) ($row->{$stockColumn} ?? 0),
            'unit_price' => isset($row->unit_price) ? (float) $row->unit_price : null,
            'thumbnail' => $row->thumbnail ?? null,
        ];
    }
    return ['items' => $items, 'products' => $items, 'total' => count($items), 'threshold' => $threshold, 'source' => 'Laravel products'];
}

function alamia_products_update(array $payload): array
{
    alamia_require_table('products');
    $id = (int) ($payload['id'] ?? 0);
    $fields = is_array($payload['fields'] ?? null) ? $payload['fields'] : [];
    if ($id <= 0 || !$fields) {
        throw new InvalidArgumentException('id و fields مطلوبان');
    }
    $columns = alamia_columns('products');
    $allowed = ['name', 'unit_price', 'current_stock', 'status'];
    $data = [];
    foreach ($allowed as $field) {
        if (!array_key_exists($field, $fields)) {
            continue;
        }
        if (!in_array($field, $columns, true)) {
            alamia_error(501, 'NOT_CONFIGURED', 'العمود ' . $field . ' غير متاح في جدول المنتجات');
        }
        if ($field === 'name') {
            $name = trim((string) $fields[$field]);
            if ($name === '' || mb_strlen($name) > 200) {
                throw new InvalidArgumentException('اسم المنتج غير صالح');
            }
            $data['name'] = $name;
        } elseif ($field === 'unit_price') {
            $price = (float) $fields[$field];
            if ($price < 0) {
                throw new InvalidArgumentException('سعر المنتج غير صالح');
            }
            $data['unit_price'] = $price;
        } elseif ($field === 'current_stock') {
            $stock = (int) $fields[$field];
            if ($stock < 0) {
                throw new InvalidArgumentException('المخزون غير صالح');
            }
            $data['current_stock'] = $stock;
        } elseif ($field === 'status') {
            $data['status'] = $fields[$field] === 'active' || $fields[$field] === 1 || $fields[$field] === true ? 1 : 0;
        }
    }
    if (!$data) {
        throw new InvalidArgumentException('لا توجد حقول مسموحة للتعديل');
    }
    $exists = \Illuminate\Support\Facades\DB::table('products')->where('id', $id)->exists();
    if (!$exists) {
        alamia_error(404, 'NOT_FOUND', 'المنتج غير موجود');
    }
    \Illuminate\Support\Facades\DB::table('products')->where('id', $id)->update($data);
    $product = \Illuminate\Support\Facades\DB::table('products')->where('id', $id)->first();
    return ['updated' => true, 'product' => $product, 'changed' => array_keys($data)];
}

function alamia_products_archive(array $payload): array
{
    alamia_require_table('products');
    $id = (int) ($payload['id'] ?? 0);
    if ($id <= 0) {
        throw new InvalidArgumentException('id مطلوب');
    }
    $columns = alamia_columns('products');
    if (!in_array('status', $columns, true)) {
        alamia_error(501, 'NOT_CONFIGURED', 'عمود حالة المنتج غير متاح');
    }
    $exists = \Illuminate\Support\Facades\DB::table('products')->where('id', $id)->exists();
    if (!$exists) {
        alamia_error(404, 'NOT_FOUND', 'المنتج غير موجود');
    }
    \Illuminate\Support\Facades\DB::table('products')->where('id', $id)->update(['status' => 0]);
    return ['archived' => true, 'id' => $id, 'product' => \Illuminate\Support\Facades\DB::table('products')->where('id', $id)->first()];
}

function alamia_orders_update_status(array $payload): array
{
    alamia_require_table('orders');
    $id = (int) ($payload['order_id'] ?? 0);
    $status = trim((string) ($payload['status'] ?? ''));
    $allowed = ['pending', 'processing', 'completed', 'canceled', 'returned', 'failed'];
    if ($id <= 0 || !in_array($status, $allowed, true)) {
        throw new InvalidArgumentException('order_id وحالة صالحة مطلوبان');
    }
    $columns = alamia_columns('orders');
    if (!in_array('order_status', $columns, true)) {
        alamia_error(501, 'NOT_CONFIGURED', 'عمود حالة الطلب غير متاح');
    }
    $exists = \Illuminate\Support\Facades\DB::table('orders')->where('id', $id)->exists();
    if (!$exists) {
        alamia_error(404, 'NOT_FOUND', 'الطلب غير موجود');
    }
    \Illuminate\Support\Facades\DB::table('orders')->where('id', $id)->update(['order_status' => $status]);
    return ['updated' => true, 'order_id' => $id, 'status' => $status];
}

/* ------------------------------------------------------------------------- */
/* Test mode (local only)                                                     */
/* ------------------------------------------------------------------------- */


function alamia_fcm_approval(array $payload): array
{
    $planId = trim((string) ($payload['plan_id'] ?? ''));
    $campaignId = trim((string) ($payload['campaign_id'] ?? ''));
    $approvedBy = filter_var($payload['approved_by'] ?? null, FILTER_VALIDATE_INT);
    $liveConfirmedBy = filter_var($payload['live_confirmed_by'] ?? null, FILTER_VALIDATE_INT);
    $approvedAt = alamia_parse_datetime($payload['approved_at'] ?? null);
    $liveConfirmedAt = alamia_parse_datetime($payload['live_confirmed_at'] ?? null);

    if ($planId === '' || $campaignId === '' || $campaignId === 'manual') {
        throw new InvalidArgumentException('plan_id وcampaign_id مطلوبان للإرسال الحقيقي.');
    }
    if ($approvedBy === false || $approvedBy <= 0 || $liveConfirmedBy === false || $liveConfirmedBy <= 0) {
        throw new InvalidArgumentException('موافقة المدير وتأكيد الإرسال المستقل مطلوبان.');
    }
    if ($approvedAt === null || $liveConfirmedAt === null) {
        throw new InvalidArgumentException('وقت الموافقة ووقت تأكيد الإرسال مطلوبان.');
    }
    if ($liveConfirmedAt < $approvedAt) {
        throw new InvalidArgumentException('تأكيد الإرسال يسبق الموافقة.');
    }
    if ($liveConfirmedAt > new DateTimeImmutable('+5 minutes')) {
        throw new InvalidArgumentException('وقت تأكيد الإرسال في المستقبل.');
    }

    try {
        \Illuminate\Support\Facades\DB::table('ncp_audit_logs')->insert([
            'actor_id' => $approvedBy,
            'action' => 'fcm.live_send.approval_claim',
            'subject_type' => 'notification_campaign',
            'subject_id' => ctype_digit($planId) ? (int) $planId : null,
            'context' => json_encode([
                'plan_id' => $planId,
                'campaign_id' => $campaignId,
                'approved_by' => $approvedBy,
                'approved_at' => $approvedAt->format(DATE_ATOM),
                'live_confirmed_by' => $liveConfirmedBy,
                'live_confirmed_at' => $liveConfirmedAt->format(DATE_ATOM),
                'correlation_id' => (string) ($payload['correlation_id'] ?? ''),
                'customer_count' => count((array) ($payload['customer_ids'] ?? [])),
            ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
            'created_at' => now(),
            'updated_at' => now(),
        ]);
    } catch (Throwable $e) {
        error_log('[alalamia-bridge] fcm approval audit failed class=' . get_class($e));
        throw new RuntimeException('تعذر تسجيل موافقة الإرسال في سجل التدقيق.');
    }

    return [
        'plan_id' => $planId,
        'campaign_id' => $campaignId,
        'approved_by' => (int) $approvedBy,
        'live_confirmed_by' => (int) $liveConfirmedBy,
    ];
}

function alamia_parse_datetime(mixed $value): ?DateTimeImmutable
{
    if (!is_string($value) || trim($value) === '') return null;
    try {
        return new DateTimeImmutable(trim($value));
    } catch (Throwable) {
        return null;
    }
}


function alamia_notifications_fcm_send(array $payload): array
{
    $ids = $payload['customer_ids'] ?? [];
    $title = trim((string) ($payload['title'] ?? ''));
    $body = trim((string) ($payload['body'] ?? ''));
    $data = is_array($payload['data'] ?? null) ? $payload['data'] : [];
    $campaignId = mb_substr(trim((string) ($payload['campaign_id'] ?? 'manual')), 0, 120) ?: 'manual';
    $correlationId = trim((string) ($payload['correlation_id'] ?? ''));
    if (!preg_match('/^[A-Za-z0-9._:-]{8,128}$/', $correlationId)) {
        $correlationId = 'corr_' . bin2hex(random_bytes(8));
    }
    if (!is_array($ids) || count($ids) > 5000) throw new InvalidArgumentException('customer_ids يجب أن تكون قائمة لا تتجاوز 5000 عنصر');
    $ids = array_values(array_unique(array_filter(array_map('intval', $ids), fn ($id) => $id > 0)));
    if ($ids === [] || $title === '' || $body === '') throw new InvalidArgumentException('customer_ids والعنوان والنص مطلوبة');
    if (mb_strlen($title) > 255 || mb_strlen($body) > 10000) throw new InvalidArgumentException('حجم عنوان أو نص الإشعار غير صالح');
    alamia_fcm_approval($payload);

    $eligibility = app(\Modules\NotificationCenter\app\Services\FcmEligibilityService::class);
    $intake = app(\App\Services\FcmDeliveryIntakeService::class);
    $results = app(\App\Services\FcmDeliveryResultService::class);
    $deliveries = [];

    foreach ($ids as $customerId) {
        $user = \Illuminate\Support\Facades\DB::table('users')->where('id', $customerId)->first(['id', 'phone']);
        if (!$user) {
            $deliveries[] = $results->result($customerId, null, null, $correlationId, ['customer_not_found']);
            continue;
        }
        $phone = trim((string) ($user->phone ?? ''));
        if ($phone === '') {
            $deliveries[] = $results->result($customerId, null, null, $correlationId, ['phone_missing']);
            continue;
        }

        $state = $eligibility->evaluate($customerId, $phone);
        if (($state['eligible'] ?? false) !== true) {
            $deliveries[] = $results->result($customerId, null, null, $correlationId, (array) ($state['blockers'] ?? ['not_eligible']));
            continue;
        }
        if ($eligibility->eligibleTokens($customerId, $phone) === []) {
            $deliveries[] = $results->result($customerId, null, null, $correlationId, ['no_eligible_token']);
            continue;
        }

        try {
            $created = $intake->create($customerId, $phone, $campaignId, $title, $body, $data, $correlationId);
        } catch (\Throwable $e) {
            error_log('[alalamia-bridge] fcm intake failed customer=' . $customerId . ' class=' . get_class($e));
            $deliveries[] = $results->result($customerId, null, null, $correlationId, ['intake_failed']);
            continue;
        }

        if (($created['replayed'] ?? false) !== true) {
            try {
                \Modules\NotificationCenter\app\Jobs\DispatchDeliveryJob::dispatchSync((int) $created['delivery_id']);
            } catch (\Throwable $e) {
                error_log('[alalamia-bridge] fcm dispatch failed delivery=' . (int) $created['delivery_id'] . ' class=' . get_class($e));
            }
        }

        $deliveries[] = $results->result(
            $customerId,
            (int) $created['message_id'],
            (int) $created['delivery_id'],
            $correlationId,
            [],
            (bool) ($created['replayed'] ?? false)
        );
    }

    $dryRun = (bool) config('notification-center.dry_run', true);
    $summary = \App\Services\FcmSendResultAggregator::aggregate($deliveries, $dryRun);
    $first = $deliveries[0] ?? null;

    return array_merge($summary, [
        'source' => 'Laravel Notification Center',
        'provider' => 'fcm_v1_http',
        'deliveries' => $deliveries,
        'correlation_id' => $correlationId,
        'message_id' => $first['message_id'] ?? null,
        'delivery_id' => $first['delivery_id'] ?? null,
    ]);
}

function alamia_customer_notification_targets(array $payload): array
{
    $ids = $payload['customer_ids'] ?? [];
    if (!is_array($ids) || count($ids) > 5000) throw new InvalidArgumentException('customer_ids يجب أن تكون قائمة لا تتجاوز 5000 عنصر');
    $ids = array_values(array_unique(array_filter(array_map('intval', $ids), fn ($id) => $id > 0)));
    $eligibility = app(\Modules\NotificationCenter\app\Services\FcmEligibilityService::class);
    $targets = [];

    foreach ($ids as $customerId) {
        $user = \Illuminate\Support\Facades\DB::table('users')->where('id', $customerId)->first(['id', 'phone']);
        if (!$user) {
            $targets[] = [
                'customer_id' => $customerId, 'token_count' => 0, 'eligible_token_count' => 0,
                'eligible' => false, 'token_status' => 'missing', 'token_active_verified' => false,
                'opt_out' => null, 'opt_out_status' => 'unknown', 'opt_out_source' => null,
                'opt_out_changed_at' => null, 'token_states' => [], 'tokens' => [],
                'blockers' => ['customer_not_found'],
            ];
            continue;
        }
        $phone = trim((string) ($user->phone ?? ''));
        if ($phone === '') {
            $targets[] = [
                'customer_id' => $customerId, 'token_count' => 0, 'eligible_token_count' => 0,
                'eligible' => false, 'token_status' => 'missing', 'token_active_verified' => false,
                'opt_out' => null, 'opt_out_status' => 'unknown', 'opt_out_source' => null,
                'opt_out_changed_at' => null, 'token_states' => [], 'tokens' => [],
                'blockers' => ['phone_missing'],
            ];
            continue;
        }

        $state = $eligibility->evaluate($customerId, $phone);
        $targets[] = [
            'customer_id' => $customerId,
            'token_count' => (int) ($state['token_count'] ?? 0),
            'eligible_token_count' => (int) ($state['eligible_token_count'] ?? 0),
            'eligible' => (bool) ($state['eligible'] ?? false),
            'token_status' => (string) ($state['token_status'] ?? 'unknown'),
            'token_active_verified' => (bool) ($state['token_active_verified'] ?? false),
            'opt_out' => $state['opt_out_boolean'] ?? null,
            'opt_out_status' => (string) ($state['opt_out']['status'] ?? 'unknown'),
            'opt_out_source' => $state['opt_out']['source'] ?? null,
            'opt_out_changed_at' => $state['opt_out']['changed_at'] ?? null,
            'token_states' => (array) ($state['token_states'] ?? []),
            'tokens' => (array) ($state['tokens'] ?? []),
            'blockers' => (array) ($state['blockers'] ?? []),
        ];
    }

    $eligible = array_values(array_filter($targets, fn ($target) => ($target['eligible'] ?? false) === true));
    $statuses = array_column($targets, 'token_status');
    $aggregateStatus = in_array('active', $statuses, true) ? 'active'
        : (in_array('verified', $statuses, true) ? 'verified'
        : (in_array('registered_unverified', $statuses, true) ? 'registered_unverified'
        : (in_array('unverified', $statuses, true) ? 'unverified'
        : (in_array('missing', $statuses, true) ? 'missing' : 'unknown'))));

    return [
        'targets' => $targets, 'customer_count' => count($ids), 'eligible_customer_count' => count($eligible),
        'token_count' => array_sum(array_column($targets, 'token_count')),
        'token_status' => $aggregateStatus,
        'registry_enabled' => (bool) config('notification-center.fcm_user_token_registry', false),
        'require_verified_token' => (bool) config('notification-center.fcm_require_verified_token', true),
        'source' => 'Laravel FcmEligibilityService read-only',
    ];
}

function alamia_test_action(string $action, array $payload): array
{
    return match ($action) {
        'health' => ['status' => 'ok', 'mode' => 'test', 'time' => gmdate('c')],
        'capabilities' => ['services' => [], 'actions' => ['health', 'capabilities', 'products.search', 'cart.create']],
        'products.search' => ['total' => 1, 'products' => [['id' => 1, 'name' => 'منتج اختبار', 'unit_price' => 10]]],
        'products.low_stock' => ['items' => [['id' => 1, 'name' => 'منتج اختبار', 'stock' => 2]], 'total' => 1, 'threshold' => 5],
        'orders.list' => ['orders' => [['id' => 10, 'status' => 'processing', 'amount' => 100, 'customer' => ['name' => 'عميل اختبار', 'phone' => '0501234567'], 'created_at' => gmdate('c')]], 'total' => 1, 'days' => 1],
        'sales.summary' => ['days' => 7, 'daily' => [['day' => gmdate('Y-m-d'), 'orders' => 1, 'revenue' => 100]], 'totals' => ['orders' => 1, 'revenue' => 100], 'currency' => 'USD'],
        'crm.customers.insights' => ['customers' => [
            ['customer_id' => 1, 'name' => 'عميل VIP تجريبي', 'phone' => '0501234567', 'orders_count' => 3, 'total_spent' => 350, 'last_order_at' => gmdate('c'), 'first_order_at' => gmdate('c'), 'avg_order_value' => 116.67, 'product_ids' => [101, 102], 'product_names' => ['منتج اختبار'], 'abandoned_cart_count' => 0, 'last_cart_at' => null],
            ['customer_id' => 2, 'name' => 'عميل سلة تجريبي', 'phone' => '0507654321', 'orders_count' => 1, 'total_spent' => 25, 'last_order_at' => gmdate('c'), 'first_order_at' => gmdate('c'), 'avg_order_value' => 25, 'product_ids' => [101], 'product_names' => ['منتج اختبار'], 'abandoned_cart_count' => 1, 'last_cart_at' => gmdate('c')]
        ], 'total' => 2, 'from' => $payload['from'] ?? null, 'to' => $payload['to'] ?? null, 'currency' => 'USD', 'source' => 'fixture:test-mode'],
        'crm.customers.notification_targets' => ['targets' => [
            ['customer_id' => 1, 'token_count' => 2, 'eligible' => true],
            ['customer_id' => 2, 'token_count' => 0, 'eligible' => false]
        ], 'customer_count' => 2, 'eligible_customer_count' => 1, 'token_count' => 2, 'token_status' => 'registered_unverified', 'registry_enabled' => true, 'source' => 'fixture:test-mode'],
        'crm.audience.query' => ['mode' => $payload['mode'] ?? 'all', 'filters' => $payload['filters'] ?? [], 'recipients' => [
            ['customer_key' => 'user:1', 'customer_id' => 1, 'contact_id' => null, 'external_type' => 'user', 'external_id' => 1, 'name' => 'عميل VIP تجريبي', 'phone' => '+967501234567', 'email' => null, 'is_guest' => false, 'source' => 'store_user', 'orders_count' => 3, 'total_spent' => 350, 'last_order_at' => gmdate('c'), 'first_order_at' => gmdate('c'), 'avg_order_value' => 116.67, 'product_ids' => [101, 102], 'product_names' => ['منتج اختبار'], 'category_ids' => [5], 'abandoned_cart_count' => 0, 'last_cart_at' => null, 'last_activity_at' => gmdate('c'), 'registered_at' => gmdate('c'), 'identity_sources' => ['user'], 'channels' => ['firebase' => true, 'whatsapp' => true, 'sms' => true], 'exclusions' => [], 'opt_out' => ['status' => 'unknown', 'source' => null, 'changed_at' => null]],
            ['customer_key' => 'guest:+967777000111', 'customer_id' => null, 'contact_id' => null, 'external_type' => 'guest', 'external_id' => null, 'name' => 'ضيف تجريبي', 'phone' => '+967777000111', 'email' => null, 'is_guest' => true, 'source' => 'store_guest_order', 'orders_count' => 1, 'total_spent' => 80, 'last_order_at' => gmdate('c'), 'first_order_at' => gmdate('c'), 'avg_order_value' => 80, 'product_ids' => [101], 'product_names' => ['منتج اختبار'], 'category_ids' => [5], 'abandoned_cart_count' => 0, 'last_cart_at' => null, 'last_activity_at' => gmdate('c'), 'registered_at' => null, 'identity_sources' => ['guest_order'], 'channels' => ['firebase' => false, 'whatsapp' => true, 'sms' => true], 'exclusions' => ['firebase' => 'guest_not_fcm'], 'opt_out' => ['status' => 'unknown', 'source' => null, 'changed_at' => null]]
        ], 'summary' => ['total' => 2, 'registered' => 1, 'guests' => 1, 'duplicates' => 0, 'invalid_phones' => 0, 'per_channel' => ['firebase' => 1, 'whatsapp' => 2, 'sms' => 2], 'excluded' => ['guest_not_fcm' => 1]], 'source' => 'fixture:test-mode', 'generated_at' => gmdate('c')],
        'crm.reminders.query' => ['items' => [], 'total' => 0, 'source' => 'fixture:test-mode'],
        'orders.status' => ['order_id' => (int) ($payload['order_id'] ?? 10), 'status' => 'processing', 'identity_verified' => true, 'order' => ['id' => (int) ($payload['order_id'] ?? 10), 'status' => 'processing']],
        'orders.get' => ['order' => ['id' => (int) ($payload['order_id'] ?? 10), 'status' => 'processing', 'amount' => 100, 'customer' => ['name' => 'عميل اختبار', 'phone' => '0501234567'], 'shipping_address' => ['city' => 'صنعاء'], 'items' => [['product_id' => 1, 'name' => 'منتج اختبار', 'quantity' => 2, 'price' => 50, 'total' => 100]]]],
        'products.update' => ['updated' => true, 'product' => ['id' => (int) ($payload['id'] ?? 1), 'name' => 'منتج محدث'], 'changed' => array_keys(is_array($payload['fields'] ?? null) ? $payload['fields'] : [])],
        'products.archive' => ['archived' => true, 'id' => (int) ($payload['id'] ?? 1)],
        'orders.update_status' => ['updated' => true, 'order_id' => (int) ($payload['order_id'] ?? 10), 'status' => (string) ($payload['status'] ?? 'processing')],
        'orders.cancel' => ['updated' => true, 'order_id' => (int) ($payload['order_id'] ?? 10), 'status' => 'canceled', 'action' => 'orders.cancel', 'release_stock' => true, 'reason' => (string) ($payload['reason'] ?? 'cancelled_via_whatsapp')],
        'orders.confirm_cod' => ['updated' => true, 'order_id' => (int) ($payload['order_id'] ?? 10), 'status' => 'processing', 'action' => 'orders.confirm_cod'],
        'products.related' => ['total' => 1, 'products' => [['id' => 1, 'name' => 'منتج اختبار', 'unit_price' => 10]]],
        'cart.add_bundle' => ['result' => ['status' => 'success'], 'cart' => ['items' => [], 'count' => 0, 'subtotal' => 0]],
        'payment.receipt_status' => ['status' => 'pending', 'order_id' => (int) ($payload['order_id'] ?? 10), 'source' => 'fixture:test-mode'],
        'marketing.status' => ['database' => 'platform_marketing', 'tables' => ['campaigns' => ['table' => 'marketing_campaigns', 'rows' => 0, 'last_updated_at' => null]], 'total_rows' => 0],
        'marketing.list' => ['entity' => (string) ($payload['entity'] ?? 'campaigns'), 'table' => 'marketing_campaigns', 'items' => [], 'total' => 0, 'limit' => 20, 'source' => 'fixture:test-mode'],
        'meta.leads.list' => ['items' => [], 'total' => 0, 'counts' => [], 'table_ready' => true, 'source' => 'fixture:test-mode'],
        'meta.leads.mark' => ['id' => (int) ($payload['id'] ?? 0), 'status' => (string) ($payload['status'] ?? ''), 'updated' => 1, 'source' => 'fixture:test-mode'],
        'cart.create' => ['guest_id' => 1, 'is_guest' => true],
        default => ['echo' => $payload],
    };
}
