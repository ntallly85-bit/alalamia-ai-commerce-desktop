-- WhatsApp webhook relay tables.
-- Run once in the store database (the same DB used by ai-agent-bridge.php).
-- Safe to re-run: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS wa_relay_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  body MEDIUMTEXT NOT NULL,
  signature VARCHAR(80) NOT NULL DEFAULT '',
  status ENUM('pending','claimed','done','failed') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_wa_relay_status_id (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wa_relay_nonces (
  nonce CHAR(32) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (nonce),
  KEY idx_wa_relay_nonce_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
