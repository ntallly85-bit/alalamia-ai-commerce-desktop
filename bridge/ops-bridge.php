<?php

declare(strict_types=1);

/**
 * Alalamia Ops Bridge - independent read/write bridge for ops_* tables.
 *
 * Deploy as public_html/ops-bridge.php. It never modifies store tables,
 * store routes, or store configuration. It only reads store data and writes
 * to ops_* tables created by database/migrations/ops.
 *
 * Configuration reuses the existing bridge secret:
 *   ALAMIA_BRIDGE_SECRET, ALAMIA_BRIDGE_KEY_ID, ALAMIA_BRIDGE_SECRET_FILE
 */

const OPS_BRIDGE_VERSION = '1.0.0';
const OPS_API_VERSION = 'v1';
const OPS_MAX_BODY = 1048576;
const OPS_CLOCK_SKEW = 300;

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');

function ops_json(int $status, array $payload): never
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function ops_error(int $status, string $code, string $message): never
{
    ops_json($status, ['ok' => false, 'error' => ['code' => $code, 'message' => $message]]);
}

function ops_header(string $name): string
{
    $key = 'HTTP_' . strtoupper(str_replace('-', '_', $name));
    return isset($_SERVER[$key]) && is_string($_SERVER[$key]) ? trim($_SERVER[$key]) : '';
}

function ops_secret(): array
{
    $secret = getenv('ALAMIA_BRIDGE_SECRET');
    if (is_string($secret) && strlen($secret) >= 16) {
        return ['key_id' => getenv('ALAMIA_BRIDGE_KEY_ID') ?: 'windows-1', 'secret' => $secret];
    }
    $file = getenv('ALAMIA_BRIDGE_SECRET_FILE');
    if (! is_string($file) || $file === '') {
        $file = (getenv('HOME') ?: dirname(__DIR__)) . '/alalamia-bridge-secret.php';
    }
    if (! is_file($file) || ! is_readable($file)) return [];
    $config = require $file;
    if (! is_array($config) || empty($config['secret']) || strlen((string) $config['secret']) < 16) return [];
    return ['key_id' => (string) ($config['key_id'] ?? 'windows-1'), 'secret' => (string) $config['secret']];
}

function ops_is_https(): bool
{
    $https = $_SERVER['HTTPS'] ?? '';
    $proto = $_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '';
    return ($https !== '' && strtolower((string) $https) !== 'off') || strtolower((string) $proto) === 'https';
}

function ops_nonce_seen(string $nonce): bool
{
    $dir = getenv('ALAMIA_BRIDGE_CACHE_DIR');
    if (! is_string($dir) || $dir === '') {
        $dir = sys_get_temp_dir() . '/alalamia-ops-bridge-' . substr(hash('sha256', __DIR__), 0, 10);
    }
    if (! is_dir($dir) && ! @mkdir($dir, 0700, true) && ! is_dir($dir)) {
        return true;
    }
    $path = $dir . '/nonce_' . hash('sha256', $nonce);
    $handle = @fopen($path, 'x');
    if ($handle === false) return true;
    fwrite($handle, (string) time());
    fclose($handle);
    return false;
}

function ops_verify_request(string $action, string $body): void
{
    if (! ops_is_https() && getenv('ALAMIA_BRIDGE_ALLOW_HTTP') !== '1') {
        ops_error(400, 'HTTPS_REQUIRED', 'يجب استخدام HTTPS');
    }
    if (strlen($body) > OPS_MAX_BODY) ops_error(413, 'PAYLOAD_TOO_LARGE', 'حجم الطلب كبير');
    $config = ops_secret();
    if ($config === []) ops_error(503, 'BRIDGE_NOT_CONFIGURED', 'سر الجسر غير مهيأ');
    $keyId = ops_header('X-Alamia-Key-Id');
    $timestamp = ops_header('X-Alamia-Timestamp');
    $nonce = ops_header('X-Alamia-Nonce');
    $signature = ops_header('X-Alamia-Signature');
    $contentHash = ops_header('X-Alamia-Content-SHA256');
    if ($keyId === '' || $timestamp === '' || $nonce === '' || $signature === '' || $contentHash === '') {
        ops_error(401, 'UNAUTHORIZED', 'ترويسات التوقيع ناقصة');
    }
    if (! hash_equals((string) $config['key_id'], $keyId)) ops_error(401, 'UNAUTHORIZED', 'معرّف المفتاح غير صحيح');
    if (! ctype_digit($timestamp) || abs(time() - (int) $timestamp) > OPS_CLOCK_SKEW) {
        ops_error(401, 'UNAUTHORIZED', 'انتهت صلاحية الطلب');
    }
    if (! preg_match('/^[a-f0-9]{32,128}$/i', $nonce)) ops_error(401, 'UNAUTHORIZED', 'nonce غير صالح');
    $bodyHash = hash('sha256', $body);
    if (! hash_equals($bodyHash, strtolower($contentHash))) ops_error(401, 'UNAUTHORIZED', 'بصمة المحتوى غير مطابقة');
    $canonical = implode("\n", ['ALAMIA1', 'POST', $action, OPS_API_VERSION, $timestamp, $nonce, $bodyHash]);
    $expected = hash_hmac('sha256', $canonical, (string) $config['secret']);
    if (! hash_equals($expected, strtolower($signature))) ops_error(401, 'UNAUTHORIZED', 'التوقيع غير صحيح');
    if (ops_nonce_seen($nonce)) ops_error(409, 'REPLAY_DETECTED', 'تم استخدام الطلب مسبقًا');
}

try {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') ops_error(405, 'METHOD_NOT_ALLOWED', 'POST فقط');
    $action = trim((string) ($_GET['action'] ?? ''));
    $version = trim((string) ($_GET['v'] ?? OPS_API_VERSION));
    if ($action === '') ops_error(400, 'VALIDATION_ERROR', 'action مطلوب');
    if ($version !== OPS_API_VERSION) ops_error(400, 'VALIDATION_ERROR', 'إصدار API غير مدعوم');
    $body = (string) file_get_contents('php://input');
    ops_verify_request($action, $body);
    $payload = $body === '' ? [] : json_decode($body, true);
    if (! is_array($payload)) ops_error(400, 'VALIDATION_ERROR', 'JSON غير صالح');

    require __DIR__ . '/vendor/autoload.php';
    $app = require_once __DIR__ . '/bootstrap/app.php';
    $app->make(\Illuminate\Contracts\Console\Kernel::class)->bootstrap();

    $data = match ($action) {
        'ops.inventory.snapshot' => app(\App\Ops\InventorySnapshotService::class)->capture(),
        'ops.inventory.movements' => app(\App\Ops\InventoryReader::class)->movements($payload),
        'ops.inventory.back_in_stock' => app(\App\Ops\InventoryReader::class)->backInStock($payload),
        'ops.inventory.restock_demand' => app(\App\Ops\InventoryReader::class)->restockDemand(isset($payload['product_id']) ? (int) $payload['product_id'] : null),
        'ops.inventory.unnotified' => app(\App\Ops\InventoryReader::class)->unnotifiedBackInStock(isset($payload['product_id']) ? (int) $payload['product_id'] : null, (int) ($payload['limit'] ?? 100)),
        'ops.inventory.notifications' => app(\App\Ops\InventoryReader::class)->notifications((int) ($payload['limit'] ?? 100)),
        'ops.inventory.mark_notified' => app(\App\Ops\InventoryReader::class)->markNotified((int) ($payload['movement_id'] ?? 0), (int) ($payload['restock_customer_id'] ?? 0), (string) ($payload['status'] ?? 'recorded')),
        'ops.inventory.stats' => app(\App\Ops\InventoryReader::class)->stats(),
        'ops.calendar.sources' => app(\App\Ops\CalendarSourceService::class)->listSources((bool) ($payload['enabled_only'] ?? false)),
        'ops.calendar.save_source' => app(\App\Ops\CalendarSourceService::class)->saveSource($payload),
        'ops.calendar.events' => app(\App\Ops\CalendarSourceService::class)->listEvents($payload),
        'ops.calendar.sync' => (function () use ($payload): array {
            $service = app(\App\Ops\CalendarSourceService::class);
            $fetcher = new \App\Ops\Support\SafeHttpFetcher(new \App\Ops\Support\UrlGuard());
            return $service->sync((int) ($payload['source_id'] ?? 0), fn (string $url): string => $fetcher->get($url));
        })(),
        'ops.calendar.confirm_event' => app(\App\Ops\CalendarSourceService::class)->confirmEvent((int) ($payload['event_id'] ?? 0), (string) ($payload['source_url'] ?? ''), isset($payload['employee_id']) ? (int) $payload['employee_id'] : null),
        default => ops_error(404, 'NOT_FOUND', 'إجراء غير معروف'),
    };

    ops_json(200, ['ok' => true, 'data' => $data, 'meta' => ['bridge' => OPS_BRIDGE_VERSION, 'api' => OPS_API_VERSION]]);
} catch (\InvalidArgumentException $error) {
    ops_error(422, 'VALIDATION_ERROR', $error->getMessage());
} catch (\RuntimeException $error) {
    ops_error(400, 'OPS_ERROR', $error->getMessage());
} catch (\Throwable $error) {
    error_log('[alalamia-ops-bridge] ' . get_class($error) . ': ' . $error->getMessage());
    ops_error(500, 'INTERNAL_ERROR', 'خطأ داخلي في جسر العمليات');
}
