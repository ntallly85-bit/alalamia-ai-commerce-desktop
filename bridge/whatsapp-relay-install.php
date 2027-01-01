<?php
declare(strict_types=1);

/**
 * One-time CLI installer for whatsapp-webhook-relay.php.
 * Run on the server (never via web):  php wa-install.php
 * Requires env META_APP_SECRET. Reads DB credentials from Laravel .env,
 * creates wa_relay_events + wa_relay_nonces, writes
 * ../whatsapp-relay-config.php (chmod 600) outside the web root, and
 * prints RELAY_SECRET once for the desktop config.
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("CLI only\n");
}

$envFile = null;
foreach (['.env', '../.env', '../../.env', dirname(__DIR__) . '/.env'] as $f) {
    if (is_file($f)) { $envFile = $f; break; }
}
if (!$envFile) { fwrite(STDERR, ".env not found\n"); exit(1); }

$env = [];
foreach (file($envFile) as $line) {
    $line = trim($line);
    if ($line === '' || $line[0] === '#') continue;
    $p = strpos($line, '=');
    if ($p === false) continue;
    $env[trim(substr($line, 0, $p))] = trim(trim(substr($line, $p + 1)), "\"'");
}

$host = $env['DB_HOST'] ?? 'localhost';
$port = $env['DB_PORT'] ?? '3306';
$db   = $env['DB_DATABASE'] ?? '';
$user = $env['DB_USERNAME'] ?? '';
$pass = $env['DB_PASSWORD'] ?? '';
if (!$db || !$user) { fwrite(STDERR, "DB credentials missing in .env\n"); exit(1); }

$appSecret = getenv('META_APP_SECRET') ?: '';
if ($appSecret === '') { fwrite(STDERR, "META_APP_SECRET not set\n"); exit(1); }

try {
    $pdo = new PDO("mysql:host=$host;port=$port;dbname=$db;charset=utf8mb4", $user, $pass,
        [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
} catch (Throwable $e) {
    fwrite(STDERR, 'DB connect failed: ' . $e->getMessage() . "\n");
    exit(1);
}

$pdo->exec("CREATE TABLE IF NOT EXISTS wa_relay_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  body MEDIUMTEXT NOT NULL,
  signature VARCHAR(80) NOT NULL DEFAULT '',
  status ENUM('pending','claimed','done','failed') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
  PRIMARY KEY (id), KEY idx_wa_relay_status_id (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
$pdo->exec("CREATE TABLE IF NOT EXISTS wa_relay_nonces (
  nonce CHAR(32) NOT NULL, created_at DATETIME NOT NULL,
  PRIMARY KEY (nonce), KEY idx_wa_relay_nonce_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
echo "Tables OK\n";

$cfgPath = '../whatsapp-relay-config.php';
$secret = '';
if (is_file($cfgPath)) {
    $old = require $cfgPath;
    $secret = (string) ($old['relay_secret'] ?? '');
}
if (strlen($secret) < 32) {
    $secret = bin2hex(random_bytes(32));
}

$cfg = "<?php\nreturn [\n"
    . "  'app_secret' => " . var_export($appSecret, true) . ",\n"
    . "  'verify_token' => 'alalamia-wa-2027',\n"
    . "  'relay_key_id' => 'relay-1',\n"
    . "  'relay_secret' => " . var_export($secret, true) . ",\n"
    . "  'database' => [\n"
    . "    'dsn' => 'mysql:host=$host;port=$port;dbname=$db;charset=utf8mb4',\n"
    . "    'username' => " . var_export($user, true) . ",\n"
    . "    'password' => " . var_export($pass, true) . ",\n"
    . "  ],\n];\n";

if (file_put_contents($cfgPath, $cfg) === false) {
    fwrite(STDERR, "Cannot write $cfgPath\n");
    exit(1);
}
chmod($cfgPath, 0600);
echo "Config written: $cfgPath (0600)\n";
echo "RELAY_SECRET=$secret\n";
