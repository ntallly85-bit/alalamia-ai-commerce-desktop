<?php

declare(strict_types=1);

/**
 * Alalamia AI Commerce System - Laravel Bridge
 * Version: 1.0.0  |  API: v1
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

const ALAMIA_BRIDGE_VERSION = '1.0.0';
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
/* Actions                                                                    */
/* ------------------------------------------------------------------------- */

function alamia_dispatch(string $action, array $payload): array
{
    global $alamia_test_mode;

    if ($alamia_test_mode) {
        return alamia_test_action($action, $payload);
    }

    switch ($action) {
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
            alamia_error(501, 'IDENTITY_REQUIRED', 'حالة الطلبات تتطلب التحقق من هوية العميل، وهي مؤجلة إلى مرحلة لاحقة');
            // no break

        default:
            alamia_error(404, 'NOT_FOUND', 'الإجراء غير معروف: ' . $action);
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
        limit: alamia_limit($payload),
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
        ->vendors(alamia_limit($payload, 10, 20), isset($payload['query']) ? trim((string) $payload['query']) : null)];
}

function alamia_brands(array $payload): array
{
    return ['brands' => app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class)
        ->brands(alamia_limit($payload, 15, 20), isset($payload['query']) ? trim((string) $payload['query']) : null)];
}

function alamia_offers(array $payload): array
{
    $type = $payload['type'] ?? 'offers';
    $service = app(\Modules\AI\app\Contracts\ProductSuggestionInterface::class);
    $limit = alamia_limit($payload, 5, 10);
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
/* Test mode (local only)                                                     */
/* ------------------------------------------------------------------------- */

function alamia_test_action(string $action, array $payload): array
{
    return match ($action) {
        'health' => ['status' => 'ok', 'mode' => 'test', 'time' => gmdate('c')],
        'capabilities' => ['services' => [], 'actions' => ['health', 'capabilities', 'products.search', 'cart.create']],
        'products.search' => ['total' => 1, 'products' => [['id' => 1, 'name' => 'منتج اختبار', 'unit_price' => 10]]],
        'cart.create' => ['guest_id' => 1, 'is_guest' => true],
        default => ['echo' => $payload],
    };
}
