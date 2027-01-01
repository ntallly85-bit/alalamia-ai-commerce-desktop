<?php
declare(strict_types=1);

/**
 * WhatsApp webhook relay — Alalamia AI Commerce System.
 *
 * Meta delivers WhatsApp Cloud events to THIS file on the public server.
 * Events are stored in a queue table; the desktop (Termux/Windows) polls
 * them with signed requests (wa.events.claim / wa.events.ack), processes
 * them through the local bot, and acknowledges. Nothing is lost when the
 * desktop is offline.
 *
 * Deploy:
 *   1. Upload this file to the web root (same folder as ai-agent-bridge.php).
 *   2. Create whatsapp-relay-config.php OUTSIDE the web root (see template
 *      at the bottom of this file) with chmod 600.
 *   3. Run whatsapp-relay-schema.sql once (creates wa_relay_events and
 *      wa_relay_nonces).
 *   4. Point the Meta webhook at this file's URL with the verify token.
 *
 * While unconfigured it answers 503 RELAY_NOT_CONFIGURED — that is expected
 * and safe: Meta simply cannot subscribe until setup is complete.
 */

const RELAY_VERSION = 'v1';
const RELAY_ACTIONS = ['wa.events.claim', 'wa.events.ack'];

function relaySend(int $status, array $payload): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('X-Content-Type-Options: nosniff');
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function relayOk(array $data): void
{
    relaySend(200, ['ok' => true, 'data' => $data]);
}

function relayFail(int $status, string $code, string $message): void
{
    relaySend($status, ['ok' => false, 'error' => ['code' => $code, 'message' => $message]]);
}

/** Loads config from outside the web root; 503 until setup is complete. */
function relayConfig(): array
{
    // Preferred: one level above the web root (~/domains/alalamia.shop/).
    $candidates = [
        dirname(__DIR__) . '/whatsapp-relay-config.php',
        __DIR__ . '/whatsapp-relay-config.php',
    ];
    foreach ($candidates as $path) {
        if (is_file($path)) {
            $cfg = require $path;
            if (is_array($cfg)
                && !empty($cfg['app_secret'])
                && !empty($cfg['verify_token'])
                && !empty($cfg['relay_key_id'])
                && !empty($cfg['relay_secret'])
                && strlen((string) $cfg['relay_secret']) >= 32
                && !empty($cfg['database']['dsn'])
                && !empty($cfg['database']['username'])
                && isset($cfg['database']['password'])
            ) {
                return $cfg;
            }
            relayFail(503, 'RELAY_NOT_CONFIGURED', 'ملف إعداد الريلاي ناقص القيم المطلوبة');
        }
    }
    relayFail(503, 'RELAY_NOT_CONFIGURED', 'ملف إعداد الريلاي غير موجود');
}

function relayDb(array $cfg): PDO
{
    $db = $cfg['database'];
    $pdo = new PDO(
        (string) $db['dsn'],
        (string) $db['username'],
        (string) $db['password'],
        [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]
    );
    return $pdo;
}

function relayRawBody(): string
{
    $raw = file_get_contents('php://input');
    return $raw === false ? '' : $raw;
}

/** Meta subscription handshake: GET ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=... */
function relayHandleMetaVerify(array $cfg): void
{
    // PHP converts dots in query keys to underscores ($_GET['hub_mode']).
    $mode = (string) ($_GET['hub_mode'] ?? $_GET['hub.mode'] ?? '');
    $token = (string) ($_GET['hub_verify_token'] ?? $_GET['hub.verify_token'] ?? '');
    $challenge = (string) ($_GET['hub_challenge'] ?? $_GET['hub.challenge'] ?? '');
    if ($mode === 'subscribe'
        && hash_equals((string) $cfg['verify_token'], $token)
    ) {
        http_response_code(200);
        header('Content-Type: text/plain; charset=utf-8');
        header('Cache-Control: no-store');
        echo $challenge;
        exit;
    }
    relayFail(403, 'VERIFY_FAILED', 'فشل التحقق من Webhook');
}

/** Meta event delivery: POST with X-Hub-Signature-256 (HMAC-SHA256 of the raw body with the app secret). */
function relayHandleMetaEvent(array $cfg, PDO $pdo): void
{
    $raw = relayRawBody();
    $signature = (string) ($_SERVER['HTTP_X_HUB_SIGNATURE_256'] ?? '');
    $expected = 'sha256=' . hash_hmac('sha256', $raw, (string) $cfg['app_secret']);
    if (!hash_equals($expected, $signature)) {
        relayFail(403, 'INVALID_SIGNATURE', 'توقيع Meta غير صحيح');
    }

    $payload = json_decode($raw, true);
    if (!is_array($payload) || !isset($payload['entry'])) {
        relayOk(['received' => 0]);
    }

    $stmt = $pdo->prepare(
        'INSERT INTO wa_relay_events (body, signature, status, attempts, created_at, updated_at)
         VALUES (:body, :signature, \'pending\', 0, NOW(), NOW())'
    );
    $stmt->execute([':body' => $raw, ':signature' => $signature]);
    relayOk(['received' => 1]);
}

/** Verifies a signed desktop request exactly like src/store-integration/relay-client.js signs it. */
function relayVerifyDesktopRequest(array $cfg, PDO $pdo, string $action, string $raw): void
{
    $keyId = (string) ($_SERVER['HTTP_X_ALAMIA_KEY_ID'] ?? '');
    $timestamp = (string) ($_SERVER['HTTP_X_ALAMIA_TIMESTAMP'] ?? '');
    $nonce = (string) ($_SERVER['HTTP_X_ALAMIA_NONCE'] ?? '');
    $signature = (string) ($_SERVER['HTTP_X_ALAMIA_SIGNATURE'] ?? '');
    $bodyHash = (string) ($_SERVER['HTTP_X_ALAMIA_CONTENT_SHA256'] ?? '');

    if (!hash_equals((string) $cfg['relay_key_id'], $keyId)) {
        relayFail(401, 'BAD_KEY', 'معرّف مفتاح الريلاي غير صحيح');
    }
    if (!ctype_digit($timestamp) || abs(time() - (int) $timestamp) > 300) {
        relayFail(401, 'STALE_REQUEST', 'طابع زمني منتهٍ أو غير صالح');
    }
    if (!preg_match('/^[a-f0-9]{32}$/', $nonce)) {
        relayFail(401, 'BAD_NONCE', 'Nonce غير صالح');
    }
    if (!hash_equals(hash('sha256', $raw), $bodyHash)) {
        relayFail(401, 'BODY_HASH_MISMATCH', 'بصمة الجسم غير متطابقة');
    }

    $canonical = implode("\n", ['ALAMIA1', 'POST', $action, RELAY_VERSION, $timestamp, $nonce, $bodyHash]);
    $expected = hash_hmac('sha256', $canonical, (string) $cfg['relay_secret']);
    if (!hash_equals($expected, $signature)) {
        relayFail(401, 'BAD_SIGNATURE', 'توقيع الطلب غير صحيح');
    }

    // Replay protection: each nonce may be used once (5-minute window).
    $check = $pdo->prepare('SELECT nonce FROM wa_relay_nonces WHERE nonce = :nonce');
    $check->execute([':nonce' => $nonce]);
    if ($check->fetch()) {
        relayFail(401, 'REPLAY', 'طلب مكرر (nonce مستخدم سابقًا)');
    }
    $insert = $pdo->prepare('INSERT INTO wa_relay_nonces (nonce, created_at) VALUES (:nonce, NOW())');
    $insert->execute([':nonce' => $nonce]);

    // Opportunistic cleanup of expired nonces.
    $cleanup = $pdo->prepare('DELETE FROM wa_relay_nonces WHERE created_at < NOW() - INTERVAL 10 MINUTE');
    $cleanup->execute();
}

function relayHandleClaim(PDO $pdo): void
{
    $pdo->beginTransaction();
    try {
        $stmt = $pdo->prepare(
            "SELECT id, body, signature, attempts FROM wa_relay_events
             WHERE status IN ('pending', 'failed')
             ORDER BY id ASC
             LIMIT 1 FOR UPDATE"
        );
        $stmt->execute();
        $row = $stmt->fetch();
        if (!$row) {
            $pdo->commit();
            relayOk(['event' => null]);
        }
        $upd = $pdo->prepare(
            "UPDATE wa_relay_events SET status = 'claimed', attempts = attempts + 1, updated_at = NOW() WHERE id = :id"
        );
        $upd->execute([':id' => $row['id']]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }

    relayOk(['event' => [
        'id' => (int) $row['id'],
        'body' => (string) $row['body'],
        'signature' => (string) $row['signature'],
        'attempt' => (int) $row['attempts'] + 1,
    ]]);
}

function relayHandleAck(PDO $pdo, string $raw): void
{
    $payload = json_decode($raw, true);
    $id = isset($payload['id']) ? (int) $payload['id'] : 0;
    $delivered = ($payload['delivered'] ?? false) === true;
    if ($id <= 0) {
        relayFail(400, 'VALIDATION', 'معرّف الحدث مطلوب');
    }

    if ($delivered) {
        $stmt = $pdo->prepare(
            "UPDATE wa_relay_events SET status = 'done', updated_at = NOW() WHERE id = :id"
        );
    } else {
        // Back to the queue; the desktop will claim it again on the next poll.
        $stmt = $pdo->prepare(
            "UPDATE wa_relay_events SET status = 'failed', updated_at = NOW() WHERE id = :id"
        );
    }
    $stmt->execute([':id' => $id]);
    relayOk(['acked' => true]);
}

function relayMain(): void
{
    try {
        $cfg = relayConfig();

        // Meta verification handshake (GET, no signature).
        if (($_SERVER['REQUEST_METHOD'] ?? '') === 'GET'
            && (isset($_GET['hub_mode']) || isset($_GET['hub.mode']))
        ) {
            relayHandleMetaVerify($cfg);
        }

        $pdo = relayDb($cfg);
        $method = $_SERVER['REQUEST_METHOD'] ?? '';

        // Meta event delivery (POST without our action parameter).
        if ($method === 'POST' && !isset($_GET['action'])) {
            relayHandleMetaEvent($cfg, $pdo);
        }

        // Desktop relay actions (signed POST with ?action=...&v=v1).
        if ($method === 'POST' && isset($_GET['action'])) {
            $action = (string) $_GET['action'];
            if (!in_array($action, RELAY_ACTIONS, true)) {
                relayFail(400, 'UNKNOWN_ACTION', 'إجراء غير معروف');
            }
            if (($_GET['v'] ?? '') !== RELAY_VERSION) {
                relayFail(400, 'BAD_VERSION', 'إصدار غير مدعوم');
            }
            $raw = relayRawBody();
            relayVerifyDesktopRequest($cfg, $pdo, $action, $raw);
            if ($action === 'wa.events.claim') {
                relayHandleClaim($pdo);
            } else {
                relayHandleAck($pdo, $raw);
            }
        }

        relayFail(404, 'NOT_FOUND', 'مسار غير معروف');
    } catch (Throwable $e) {
        error_log('[whatsapp-relay] ' . $e->getMessage());
        relayFail(500, 'RELAY_ERROR', 'خطأ داخلي في الريلاي');
    }
}

relayMain();

/*
 * ---------------------------------------------------------------------------
 * Template: whatsapp-relay-config.php  (place OUTSIDE the web root, chmod 600)
 * ---------------------------------------------------------------------------
 *
 * <?php
 * return [
 *     // Meta app secret (Settings -> Basic). Verifies X-Hub-Signature-256.
 *     'app_secret' => 'PASTE_META_APP_SECRET',
 *     // Must match the Verify Token you enter in Meta webhook settings
 *     // AND the verifyToken saved on the whatsapp_cloud channel.
 *     'verify_token' => 'alalamia-wa-2027',
 *     // Desktop key id — must match whatsappRelay.keyId in config/local.json.
 *     'relay_key_id' => 'relay-1',
 *     // Random secret, at least 32 chars — must match whatsappRelay.secret
 *     // in config/local.json. Generate: openssl rand -hex 32
 *     'relay_secret' => 'PASTE_RANDOM_64_HEX_CHARS',
 *     'database' => [
 *         'dsn' => 'mysql:host=localhost;dbname=YOUR_DB;charset=utf8mb4',
 *         'username' => 'YOUR_DB_USER',
 *         'password' => 'YOUR_DB_PASSWORD',
 *     ],
 * ];
 */
