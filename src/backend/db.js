'use strict';

const fs = require('fs');
const path = require('path');
const lockfile = require('proper-lockfile');

const MAX_SNAPSHOTS = 7;

function tryLoadBetterSqlite3() {
  try {
    return require('better-sqlite3');
  } catch {
    return null;
  }
}

function tryLoadSqlJs() {
  return require('sql.js');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'support',
  status TEXT NOT NULL DEFAULT 'active',
  phone TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  phone TEXT,
  channel_id INTEGER,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(phone, channel_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  channel_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  assignee_id INTEGER,
  ai_enabled INTEGER NOT NULL DEFAULT 1,
  subject TEXT,
  last_message_at TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inactive',
  config TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER,
  phone TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'inactive',
  session_data TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  base_url TEXT,
  model TEXT,
  api_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 10,
  params TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  encrypted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS store_knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(type, ref_id)
);
CREATE TABLE IF NOT EXISTS knowledge_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'general',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_sessions (
  id TEXT PRIMARY KEY,
  conversation_id INTEGER,
  remote_session TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();

const MIGRATIONS = [
  { version: 1, name: 'baseline-and-message-meta-index', sql: 'CREATE INDEX IF NOT EXISTS idx_messages_meta_provider ON messages(meta);' },
  { version: 2, name: 'employee-totp-fields', sql: 'ALTER TABLE employees ADD COLUMN totp_secret TEXT; ALTER TABLE employees ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;' },
  { version: 3, name: 'android-device-management', sql: `
    CREATE TABLE IF NOT EXISTS android_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_uuid TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'android',
      app_version TEXT,
      os_version TEXT,
      device_public_key TEXT,
      credential_hash TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      approval_status TEXT NOT NULL DEFAULT 'pending',
      registered_at TEXT NOT NULL,
      last_seen_at TEXT,
      last_sync_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_android_devices_status ON android_devices(status, approval_status);
    CREATE INDEX IF NOT EXISTS idx_android_devices_last_seen ON android_devices(last_seen_at);
  ` },
  { version: 4, name: 'android-device-sessions', sql: `
    CREATE TABLE IF NOT EXISTS android_device_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_device_sessions_device ON android_device_sessions(device_id);
    CREATE INDEX IF NOT EXISTS idx_android_device_sessions_expiry ON android_device_sessions(expires_at);
  ` },
  { version: 5, name: 'android-sync-journal', sql: `
    CREATE TABLE IF NOT EXISTS android_sync_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      operation TEXT NOT NULL DEFAULT 'upsert',
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_android_sync_changes_id ON android_sync_changes(id);
    CREATE TABLE IF NOT EXISTS android_sync_acks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      cursor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(device_id, cursor),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_sync_acks_device ON android_sync_acks(device_id);
  ` },
  { version: 6, name: 'android-write-idempotency', sql: `
    CREATE TABLE IF NOT EXISTS android_write_idempotency (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      client_message_id TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(device_id, client_message_id),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_write_idempotency_device ON android_write_idempotency(device_id);
  ` },
  { version: 7, name: 'android-device-push-token-hashes', sql: `
    CREATE TABLE IF NOT EXISTS android_device_push_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'fcm',
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_device_push_tokens_device ON android_device_push_tokens(device_id);
  ` },
  { version: 8, name: 'ai-command-center', sql: `
    CREATE TABLE IF NOT EXISTS ai_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      intent TEXT NOT NULL,
      agent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      plan TEXT,
      result TEXT,
      employee_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_commands_status ON ai_commands(status, id);
    CREATE TABLE IF NOT EXISTS ai_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reason TEXT,
      requested_by INTEGER,
      approved_by INTEGER,
      rejection_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (command_id) REFERENCES ai_commands(id) ON DELETE CASCADE,
      FOREIGN KEY (requested_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (approved_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_approvals_status ON ai_approvals(status, id);
  ` },
  { version: 9, name: 'ai-agent-registry', sql: `
    CREATE TABLE IF NOT EXISTS ai_agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      capabilities TEXT NOT NULL DEFAULT '[]',
      instructions TEXT,
      autonomy TEXT NOT NULL DEFAULT 'assistant',
      model_provider_id INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (model_provider_id) REFERENCES ai_providers(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_agents_enabled ON ai_agents(enabled, agent_key);
  ` },
  { version: 10, name: 'ai-automations', sql: `
    CREATE TABLE IF NOT EXISTS ai_automations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      command_text TEXT NOT NULL,
      interval_minutes INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_automations_due ON ai_automations(enabled, next_run_at);
  ` }
  ,{ version: 11, name: 'android-data-sync', sql: `
    CREATE TABLE IF NOT EXISTS android_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      display_name TEXT,
      phone_number TEXT,
      normalized_phone TEXT,
      contact_updated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(device_id, source_id),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_contacts_phone ON android_contacts(phone_number);
    CREATE TABLE IF NOT EXISTS android_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      thread_id TEXT,
      address TEXT,
      person_name TEXT,
      body TEXT,
      message_type TEXT,
      message_timestamp TEXT,
      read_state TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(device_id, source_id),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_messages_timestamp ON android_messages(message_timestamp);
    CREATE TABLE IF NOT EXISTS android_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      phone_number TEXT,
      person_name TEXT,
      call_type TEXT,
      duration_seconds TEXT,
      call_timestamp TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(device_id, source_id),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_calls_timestamp ON android_calls(call_timestamp);
    CREATE TABLE IF NOT EXISTS android_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      package_name TEXT,
      app_name TEXT,
      title TEXT,
      text TEXT,
      notification_timestamp TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(device_id, source_id),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_notifications_timestamp ON android_notifications(notification_timestamp);
  ` }
  ,{ version: 12, name: 'android-device-pairing-code', sql: `
    ALTER TABLE android_devices ADD COLUMN pairing_code_hash TEXT;
    ALTER TABLE android_devices ADD COLUMN pairing_expires_at TEXT;
  ` }
  ,{ version: 13, name: 'android-zero-touch-provisioning', sql: `
    ALTER TABLE android_devices ADD COLUMN device_key_algorithm TEXT;
    ALTER TABLE android_devices ADD COLUMN device_key_fingerprint TEXT;
    ALTER TABLE android_devices ADD COLUMN auto_approved INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE android_devices ADD COLUMN provisioned_at TEXT;
    ALTER TABLE android_devices ADD COLUMN last_ip TEXT;
    ALTER TABLE android_devices ADD COLUMN refresh_token_hash TEXT;
    ALTER TABLE android_devices ADD COLUMN refresh_expires_at TEXT;
    ALTER TABLE android_devices ADD COLUMN scopes TEXT NOT NULL DEFAULT 'device';
    CREATE INDEX IF NOT EXISTS idx_android_devices_key_fingerprint ON android_devices(device_key_fingerprint);
    CREATE TABLE IF NOT EXISTS android_device_challenges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      nonce_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_device_challenges_nonce ON android_device_challenges(nonce_hash);
    CREATE INDEX IF NOT EXISTS idx_android_device_challenges_expiry ON android_device_challenges(expires_at);
  ` }
  ,{ version: 14, name: 'android-command-execution', sql: `
    ALTER TABLE android_devices ADD COLUMN command_secret TEXT;
    ALTER TABLE android_devices ADD COLUMN sync_scope TEXT NOT NULL DEFAULT 'own';
    CREATE TABLE IF NOT EXISTS android_commands (
      id TEXT PRIMARY KEY,
      ai_command_id INTEGER,
      device_id INTEGER NOT NULL,
      capability TEXT NOT NULL,
      params TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      signature TEXT,
      nonce TEXT,
      expires_at TEXT NOT NULL,
      created_by INTEGER,
      approved_by INTEGER,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      started_at TEXT,
      finished_at TEXT,
      result TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE,
      FOREIGN KEY (ai_command_id) REFERENCES ai_commands(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_android_commands_device ON android_commands(device_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_android_commands_ai ON android_commands(ai_command_id);
  ` },
  { version: 15, name: 'admin-task-engine', sql: `
    ALTER TABLE ai_automations ADD COLUMN description TEXT;
    ALTER TABLE ai_automations ADD COLUMN task_type TEXT NOT NULL DEFAULT 'recurring';
    ALTER TABLE ai_automations ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'interval';
    ALTER TABLE ai_automations ADD COLUMN run_at TEXT;
    ALTER TABLE ai_automations ADD COLUMN time_of_day TEXT;
    ALTER TABLE ai_automations ADD COLUMN conditions TEXT;
    ALTER TABLE ai_automations ADD COLUMN priority INTEGER NOT NULL DEFAULT 5;
    ALTER TABLE ai_automations ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE ai_automations ADD COLUMN paused_at TEXT;
    ALTER TABLE ai_automations ADD COLUMN last_result TEXT;
    ALTER TABLE ai_automations ADD COLUMN last_command_id INTEGER;
    CREATE TABLE IF NOT EXISTS ai_task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      automation_id INTEGER NOT NULL,
      command_id INTEGER,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (automation_id) REFERENCES ai_automations(id) ON DELETE CASCADE,
      FOREIGN KEY (command_id) REFERENCES ai_commands(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_task_runs_automation ON ai_task_runs(automation_id, id);
  ` },
  { version: 16, name: 'android-whatsapp-accessibility-status', sql: `
    ALTER TABLE android_devices ADD COLUMN whatsapp_accessibility_enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE android_devices ADD COLUMN whatsapp_accessibility_package TEXT;
    ALTER TABLE android_devices ADD COLUMN whatsapp_accessibility_seen_at TEXT;
  ` }
  ,{ version: 17, name: 'android-whatsapp-notification-contract', sql: `
    ALTER TABLE android_notifications ADD COLUMN fingerprint TEXT;
    ALTER TABLE android_notifications ADD COLUMN source TEXT;
    ALTER TABLE android_notifications ADD COLUMN sender TEXT;
    ALTER TABLE android_notifications ADD COLUMN group_key TEXT;
    ALTER TABLE android_notifications ADD COLUMN is_message INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE android_notifications ADD COLUMN preview_available INTEGER NOT NULL DEFAULT 0;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_android_notifications_fingerprint ON android_notifications(device_id, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_android_notifications_source ON android_notifications(source, notification_timestamp);
  ` }
  ,{ version: 18, name: 'purchase-intelligence-insights', sql: `
    CREATE TABLE IF NOT EXISTS store_customer_insights (
      customer_id INTEGER PRIMARY KEY,
      name TEXT,
      phone TEXT,
      orders_count INTEGER NOT NULL DEFAULT 0,
      total_spent REAL NOT NULL DEFAULT 0,
      last_order_at TEXT,
      first_order_at TEXT,
      avg_order_value REAL NOT NULL DEFAULT 0,
      product_ids TEXT NOT NULL DEFAULT '[]',
      product_names TEXT NOT NULL DEFAULT '[]',
      abandoned_cart_count INTEGER NOT NULL DEFAULT 0,
      last_cart_at TEXT,
      source TEXT,
      refreshed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_store_customer_insights_spent ON store_customer_insights(total_spent DESC);
    CREATE INDEX IF NOT EXISTS idx_store_customer_insights_last_order ON store_customer_insights(last_order_at);
    CREATE TABLE IF NOT EXISTS store_customer_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      segment_key TEXT NOT NULL,
      logic TEXT NOT NULL DEFAULT 'AND',
      conditions TEXT NOT NULL DEFAULT '{}',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
  ` }
  ,{ version: 19, name: 'fcm-notification-campaign-plans', sql: `
    CREATE TABLE IF NOT EXISTS notification_campaign_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      preview_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      image_url TEXT,
      deep_link TEXT,
      data_json TEXT NOT NULL DEFAULT '{}',
      audience_json TEXT NOT NULL DEFAULT '{}',
      customer_count INTEGER NOT NULL DEFAULT 0,
      token_count INTEGER NOT NULL DEFAULT 0,
      scheduled_at TEXT,
      status TEXT NOT NULL DEFAULT 'awaiting_approval',
      approval_status TEXT NOT NULL DEFAULT 'pending',
      approved_by INTEGER,
      approved_at TEXT,
      provider_mode TEXT NOT NULL DEFAULT 'mock',
      result_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (approved_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_campaign_plans_preview ON notification_campaign_plans(preview_id);
    CREATE INDEX IF NOT EXISTS idx_notification_campaign_plans_status ON notification_campaign_plans(status, scheduled_at);
  ` }
  ,{ version: 20, name: 'central-execution-engine', sql: `
    CREATE TABLE IF NOT EXISTS execution_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      run_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      idempotency_key TEXT NOT NULL UNIQUE,
      locked_by TEXT,
      locked_at TEXT,
      next_run_at TEXT,
      last_error TEXT,
      completed_at TEXT,
      cancelled_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_jobs_due ON execution_jobs(status, run_at, next_run_at);
    CREATE TABLE IF NOT EXISTS execution_job_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL,
      attempt_no INTEGER NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (job_id) REFERENCES execution_jobs(id) ON DELETE CASCADE,
      UNIQUE(job_id, attempt_no)
    );
    CREATE TABLE IF NOT EXISTS execution_dead_letters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (job_id) REFERENCES execution_jobs(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_dead_letters_created ON execution_dead_letters(created_at);
  ` }
  ,{ version: 21, name: 'durable-scheduler', sql: `
    CREATE TABLE IF NOT EXISTS scheduler_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      task_type TEXT NOT NULL,
      job_type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      schedule_kind TEXT NOT NULL DEFAULT 'once',
      run_at TEXT,
      interval_minutes INTEGER,
      time_of_day TEXT,
      day_of_week INTEGER,
      day_of_month INTEGER,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      status TEXT NOT NULL DEFAULT 'active',
      approval_required INTEGER NOT NULL DEFAULT 0,
      approval_status TEXT NOT NULL DEFAULT 'not_required',
      missed_policy TEXT NOT NULL DEFAULT 'skip_missed',
      next_run_at TEXT,
      last_run_at TEXT,
      run_count INTEGER NOT NULL DEFAULT 0,
      last_job_id INTEGER,
      lease_owner TEXT,
      lease_until TEXT,
      last_error TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (last_job_id) REFERENCES execution_jobs(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scheduler_due ON scheduler_tasks(status, next_run_at, lease_until);
    CREATE TABLE IF NOT EXISTS scheduler_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      job_id INTEGER,
      status TEXT NOT NULL,
      scheduled_for TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES scheduler_tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (job_id) REFERENCES execution_jobs(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scheduler_runs_task ON scheduler_runs(task_id, id);
  ` }

  ,{ version: 22, name: 'fcm-explicit-live-approval-and-attempts', sql: `
    ALTER TABLE notification_campaign_plans ADD COLUMN approved_fingerprint TEXT;
    ALTER TABLE notification_campaign_plans ADD COLUMN live_fingerprint TEXT;
    ALTER TABLE notification_campaign_plans ADD COLUMN live_confirmed_by INTEGER REFERENCES employees(id);
    ALTER TABLE notification_campaign_plans ADD COLUMN live_confirmed_at TEXT;
    ALTER TABLE notification_campaign_plans ADD COLUMN creation_key TEXT;
    DROP INDEX IF EXISTS idx_notification_campaign_plans_preview;
    CREATE INDEX IF NOT EXISTS idx_notification_campaign_plans_preview ON notification_campaign_plans(preview_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_campaign_creation_key ON notification_campaign_plans(creation_key);
    CREATE TABLE IF NOT EXISTS notification_campaign_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL UNIQUE REFERENCES notification_campaign_plans(id),
      idempotency_key TEXT NOT NULL UNIQUE,
      correlation_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      result_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  ` }

  ,{ version: 23, name: 'unified-marketing-audience-preflight-tasks', sql: `
    CREATE TABLE IF NOT EXISTS audience_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      kind TEXT NOT NULL DEFAULT 'static',
      criteria_json TEXT NOT NULL DEFAULT '{}',
      members_json TEXT NOT NULL DEFAULT '[]',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS audience_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL UNIQUE,
      mode TEXT NOT NULL,
      label TEXT,
      definition_json TEXT NOT NULL DEFAULT '{}',
      summary_json TEXT NOT NULL DEFAULT '{}',
      source TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS audience_snapshot_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL,
      customer_key TEXT NOT NULL,
      customer_id INTEGER,
      contact_id INTEGER,
      external_type TEXT NOT NULL,
      external_id TEXT,
      name TEXT,
      phone TEXT,
      email TEXT,
      is_guest INTEGER NOT NULL DEFAULT 0,
      source TEXT,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      channels_json TEXT NOT NULL DEFAULT '{}',
      exclusions_json TEXT NOT NULL DEFAULT '{}',
      opt_out_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(snapshot_id, customer_key),
      FOREIGN KEY (snapshot_id) REFERENCES audience_snapshots(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_audience_snapshot_members_phone ON audience_snapshot_members(phone);
    CREATE TABLE IF NOT EXISTS marketing_preflights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL,
      channel TEXT NOT NULL,
      account_id INTEGER,
      message_json TEXT NOT NULL DEFAULT '{}',
      report_json TEXT NOT NULL DEFAULT '{}',
      report_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'blocked',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (snapshot_id) REFERENCES audience_snapshots(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_preflights_snapshot ON marketing_preflights(snapshot_id, channel, id);
    CREATE TABLE IF NOT EXISTS marketing_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      execution_job_id INTEGER,
      service_type TEXT NOT NULL,
      snapshot_id INTEGER NOT NULL,
      preflight_id INTEGER NOT NULL,
      channel TEXT NOT NULL,
      account_id INTEGER,
      mode TEXT NOT NULL DEFAULT 'dry_run',
      message_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'awaiting_approval',
      approval_status TEXT NOT NULL DEFAULT 'pending',
      approved_by INTEGER,
      approved_at TEXT,
      live_confirmed_by INTEGER,
      live_confirmed_at TEXT,
      scheduled_at TEXT,
      result_json TEXT NOT NULL DEFAULT '{}',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(execution_job_id),
      FOREIGN KEY (snapshot_id) REFERENCES audience_snapshots(id) ON DELETE RESTRICT,
      FOREIGN KEY (preflight_id) REFERENCES marketing_preflights(id) ON DELETE RESTRICT,
      FOREIGN KEY (execution_job_id) REFERENCES execution_jobs(id) ON DELETE SET NULL,
      FOREIGN KEY (approved_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (live_confirmed_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_tasks_status ON marketing_tasks(status, scheduled_at, id);
    CREATE TABLE IF NOT EXISTS marketing_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      customer_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      provider_message_id TEXT,
      provider_status TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      delivered_at TEXT,
      read_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(task_id, customer_key),
      FOREIGN KEY (task_id) REFERENCES marketing_tasks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_recipients_task ON marketing_recipients(task_id, status);
    CREATE TABLE IF NOT EXISTS marketing_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      action TEXT NOT NULL,
      employee_id INTEGER,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES marketing_tasks(id) ON DELETE SET NULL,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_audit_task ON marketing_audit(task_id, id);
  ` },
  { version: 24, name: 'marketing-android-sms-command-links', sql: `
    ALTER TABLE marketing_recipients ADD COLUMN provider_response TEXT;
  ` },
  { version: 25, name: 'marketing-recipient-contact-fields', sql: `
    ALTER TABLE marketing_recipients ADD COLUMN phone TEXT;
    ALTER TABLE marketing_recipients ADD COLUMN name TEXT;
  ` },
  { version: 26, name: 'marketing-provenance-reminders-events-templates', sql: `
    ALTER TABLE audience_snapshot_members ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE marketing_tasks ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE marketing_tasks ADD COLUMN reminder_id INTEGER;
    ALTER TABLE marketing_tasks ADD COLUMN event_id INTEGER;
    CREATE TABLE IF NOT EXISTS event_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'ics',
      country TEXT,
      url TEXT NOT NULL,
      coverage_year INTEGER,
      license TEXT,
      verification_level TEXT NOT NULL DEFAULT 'unverified',
      default_type TEXT NOT NULL DEFAULT 'custom',
      default_calendar TEXT NOT NULL DEFAULT 'gregorian',
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT,
      last_checked_at TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS marketing_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER,
      external_id TEXT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      country TEXT,
      start_date TEXT NOT NULL,
      end_date TEXT,
      calendar TEXT NOT NULL DEFAULT 'gregorian',
      source_reference TEXT,
      source_url TEXT,
      date_status TEXT NOT NULL DEFAULT 'pending_confirmation',
      verification_status TEXT NOT NULL DEFAULT 'unverified',
      verified_at TEXT,
      verified_by INTEGER,
      fetched_at TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(source_id, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_events_date ON marketing_events(country, start_date, date_status);
    CREATE TABLE IF NOT EXISTS reminder_definitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      country TEXT,
      channel TEXT NOT NULL,
      account_id INTEGER,
      params_json TEXT NOT NULL DEFAULT '{}',
      message_json TEXT NOT NULL DEFAULT '{}',
      schedule_json TEXT NOT NULL DEFAULT '{}',
      source_policy_json TEXT NOT NULL DEFAULT '{}',
      last_run_at TEXT,
      next_run_at TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reminder_definitions_status ON reminder_definitions(status, next_run_at, id);
    CREATE TABLE IF NOT EXISTS reminder_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reminder_id INTEGER NOT NULL,
      customer_key TEXT NOT NULL,
      customer_id INTEGER,
      name TEXT,
      phone TEXT,
      source_record_id TEXT,
      source_reference TEXT,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      provenance_json TEXT NOT NULL DEFAULT '{}',
      data_status TEXT NOT NULL DEFAULT 'unverified',
      eligible INTEGER NOT NULL DEFAULT 0,
      exclusion_reason TEXT,
      computed_at TEXT NOT NULL,
      UNIQUE(reminder_id, customer_key, source_record_id)
    );
    CREATE INDEX IF NOT EXISTS idx_reminder_candidates_run ON reminder_candidates(reminder_id, eligible, data_status);
    CREATE TABLE IF NOT EXISTS reminder_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reminder_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      candidate_count INTEGER NOT NULL DEFAULT 0,
      task_id INTEGER,
      result_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_reminder_runs_reminder ON reminder_runs(reminder_id, id);
    CREATE TABLE IF NOT EXISTS message_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      template_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      channel TEXT NOT NULL,
      reminder_type TEXT,
      event_type TEXT,
      body TEXT NOT NULL,
      variables_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'admin',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  ` }
  ,{ version: 27, name: 'quick-send-operational-log', sql: `
    CREATE TABLE IF NOT EXISTS quick_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      fingerprint TEXT NOT NULL,
      preview_hash TEXT NOT NULL,
      channel TEXT NOT NULL,
      account_id INTEGER,
      send_type TEXT NOT NULL DEFAULT 'message',
      product_id INTEGER,
      product_json TEXT NOT NULL DEFAULT '{}',
      message_json TEXT NOT NULL DEFAULT '{}',
      message_text TEXT NOT NULL DEFAULT '',
      template_json TEXT NOT NULL DEFAULT '{}',
      variables_json TEXT NOT NULL DEFAULT '{}',
      selection_json TEXT NOT NULL DEFAULT '{}',
      selection_label TEXT,
      selection_source TEXT,
      mode TEXT NOT NULL DEFAULT 'live',
      status TEXT NOT NULL DEFAULT 'sending',
      approval_hash TEXT NOT NULL,
      approved_by INTEGER,
      approved_at TEXT NOT NULL,
      counts_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT NOT NULL DEFAULT '{}',
      provider_refs_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (approved_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quick_sends_created ON quick_sends(created_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_quick_sends_status ON quick_sends(status, id);
    CREATE TABLE IF NOT EXISTS quick_send_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      send_id INTEGER NOT NULL,
      customer_key TEXT NOT NULL,
      customer_id INTEGER,
      contact_id INTEGER,
      external_type TEXT,
      name TEXT,
      phone TEXT,
      source_system TEXT,
      source_record_id TEXT,
      source_reference TEXT,
      data_status TEXT,
      eligibility TEXT NOT NULL DEFAULT 'eligible',
      exclusion_reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      failure_reason TEXT,
      provider_message_id TEXT,
      provider_status TEXT,
      provider_refs_json TEXT NOT NULL DEFAULT '{}',
      rendered_text TEXT,
      missing_variables_json TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      delivered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(send_id, customer_key),
      FOREIGN KEY (send_id) REFERENCES quick_sends(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_quick_send_recipients_send ON quick_send_recipients(send_id, status);
  ` }
  ,{ version: 28, name: 'marketing-ai-engine-plans-decisions', sql: `
    CREATE TABLE IF NOT EXISTS marketing_ai_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'draft',
      goal TEXT,
      request_text TEXT,
      intent_json TEXT NOT NULL DEFAULT '{}',
      plan_json TEXT NOT NULL DEFAULT '{}',
      audience_json TEXT NOT NULL DEFAULT '{}',
      product_json TEXT NOT NULL DEFAULT '{}',
      content_json TEXT NOT NULL DEFAULT '{}',
      channel_json TEXT NOT NULL DEFAULT '{}',
      missing_json TEXT NOT NULL DEFAULT '[]',
      provenance_json TEXT NOT NULL DEFAULT '{}',
      approval_fingerprint TEXT,
      approval_expires_at TEXT,
      approved_by INTEGER,
      approved_at TEXT,
      content_approved_by INTEGER,
      content_approved_at TEXT,
      live_confirmed_by INTEGER,
      live_confirmed_at TEXT,
      live_fingerprint TEXT,
      execution_task_id INTEGER,
      execution_key TEXT UNIQUE,
      result_json TEXT NOT NULL DEFAULT '{}',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (approved_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (content_approved_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (live_confirmed_by) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_ai_plans_state ON marketing_ai_plans(state, id);
    CREATE INDEX IF NOT EXISTS idx_marketing_ai_plans_session ON marketing_ai_plans(session_id, id);
    CREATE TABLE IF NOT EXISTS marketing_ai_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER,
      session_id TEXT,
      action TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id INTEGER,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (plan_id) REFERENCES marketing_ai_plans(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_ai_decisions_plan ON marketing_ai_decisions(plan_id, id);
  ` }
  ,{ version: 29, name: 'ssh-connections-and-runs', sql: `
    CREATE TABLE IF NOT EXISTS ssh_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      auth_type TEXT NOT NULL DEFAULT 'key',
      secret_enc TEXT,
      passphrase_enc TEXT,
      host_fingerprint TEXT,
      fingerprint_trusted INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      allow_custom INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unknown',
      last_test_at TEXT,
      last_ok_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ssh_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      connection_id INTEGER NOT NULL,
      command TEXT NOT NULL,
      exit_code INTEGER,
      duration_ms INTEGER,
      ok INTEGER NOT NULL DEFAULT 0,
      stdout TEXT,
      stderr TEXT,
      error TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (connection_id) REFERENCES ssh_connections(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ssh_runs_connection ON ssh_runs(connection_id, id);
  ` }
  ,{ version: 30, name: 'local-store-orders-inbox', sql: `
    CREATE TABLE IF NOT EXISTS store_orders (
      id INTEGER PRIMARY KEY,
      status TEXT,
      payment_status TEXT,
      amount REAL,
      created_at TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_store_orders_created ON store_orders(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_store_orders_unread ON store_orders(is_read, created_at DESC);
    CREATE TABLE IF NOT EXISTS store_order_sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_success_at TEXT,
      last_error TEXT,
      updated_at TEXT
    );
  ` }
  ,{ version: 31, name: 'faq-cache-and-metrics', sql: `
    CREATE TABLE IF NOT EXISTS faq_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_hash TEXT NOT NULL UNIQUE,
      question_text TEXT NOT NULL,
      question_normalized TEXT NOT NULL,
      answer_text TEXT NOT NULL,
      answer_source TEXT NOT NULL DEFAULT 'ai',
      confidence REAL NOT NULL DEFAULT 0,
      source_doc_id INTEGER,
      embedding TEXT,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_hit_at TEXT,
      expires_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_faq_cache_source_doc ON faq_cache(source_doc_id);
    CREATE INDEX IF NOT EXISTS idx_faq_cache_hits ON faq_cache(hit_count DESC);
    CREATE TABLE IF NOT EXISTS faq_cache_metrics (
      day TEXT PRIMARY KEY,
      total_queries INTEGER NOT NULL DEFAULT 0,
      exact_hits INTEGER NOT NULL DEFAULT 0,
      semantic_hits INTEGER NOT NULL DEFAULT 0,
      misses INTEGER NOT NULL DEFAULT 0,
      ai_calls INTEGER NOT NULL DEFAULT 0,
      unanswered_json TEXT NOT NULL DEFAULT '[]'
    );
  ` }
  ,{ version: 32, name: 'abandoned-cart-recovery', sql: `
    CREATE TABLE IF NOT EXISTS abandoned_carts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_id TEXT NOT NULL DEFAULT 'default',
      customer_phone TEXT NOT NULL,
      customer_name TEXT,
      cart_snapshot TEXT NOT NULL DEFAULT '{}',
      cart_total REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'YER',
      checkout_url TEXT,
      detected_at TEXT NOT NULL,
      notified_at TEXT,
      recovered_at TEXT,
      recovery_order_id TEXT,
      status TEXT NOT NULL DEFAULT 'detected',
      expires_at TEXT NOT NULL,
      UNIQUE(customer_phone, detected_at)
    );
    CREATE INDEX IF NOT EXISTS idx_abandoned_carts_phone_status ON abandoned_carts(customer_phone, status);
    CREATE INDEX IF NOT EXISTS idx_abandoned_carts_detected ON abandoned_carts(detected_at DESC);
    CREATE TABLE IF NOT EXISTS cart_followups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cart_id INTEGER NOT NULL,
      attempt_no INTEGER NOT NULL,
      message_id TEXT,
      sent_at TEXT NOT NULL,
      replied_at TEXT,
      reply_text TEXT,
      outcome TEXT NOT NULL DEFAULT 'no_reply',
      FOREIGN KEY (cart_id) REFERENCES abandoned_carts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_cart_followups_cart ON cart_followups(cart_id, attempt_no);
    CREATE TABLE IF NOT EXISTS cart_marketing_consent (
      customer_phone TEXT PRIMARY KEY,
      opted_in INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      ignore_count INTEGER NOT NULL DEFAULT 0,
      cooldown_until TEXT
    );
    CREATE TABLE IF NOT EXISTS cart_rate_limits (
      bucket_key TEXT PRIMARY KEY,
      sent_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  ` }
  ,{ version: 33, name: 'health-monitoring-and-evals', sql: `
    CREATE TABLE IF NOT EXISTS health_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      component TEXT NOT NULL,
      status TEXT NOT NULL,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      checked_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_health_checks_comp_time ON health_checks(component, checked_at DESC);
    CREATE TABLE IF NOT EXISTS alert_rules (
      id TEXT PRIMARY KEY,
      component TEXT NOT NULL,
      condition TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warn',
      cooldown_minutes INTEGER NOT NULL DEFAULT 30,
      telegram_enabled INTEGER NOT NULL DEFAULT 0,
      in_app_enabled INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS alert_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id TEXT NOT NULL,
      triggered_at TEXT NOT NULL,
      resolved_at TEXT,
      dismissed_at TEXT,
      message TEXT NOT NULL,
      notified_via TEXT NOT NULL DEFAULT 'in_app',
      FOREIGN KEY (rule_id) REFERENCES alert_rules(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_alert_history_rule_time ON alert_history(rule_id, triggered_at DESC);
    CREATE TABLE IF NOT EXISTS eval_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      total INTEGER NOT NULL,
      passed INTEGER NOT NULL,
      pass_rate REAL NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      report_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  ` }
  ,{ version: 34, name: 'customer-memory-and-recommendations', sql: `
    CREATE TABLE IF NOT EXISTS customer_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT NOT NULL,
      store_id TEXT NOT NULL DEFAULT 'default',
      fact_type TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      fact_value TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      source TEXT NOT NULL DEFAULT 'conversation',
      source_message_id INTEGER,
      first_seen_at TEXT NOT NULL,
      last_confirmed_at TEXT NOT NULL,
      expires_at TEXT,
      is_sensitive INTEGER NOT NULL DEFAULT 0,
      UNIQUE(phone, store_id, fact_type, fact_key)
    );
    CREATE INDEX IF NOT EXISTS idx_customer_facts_phone ON customer_facts(phone, store_id);
    CREATE TABLE IF NOT EXISTS customer_profile_summary (
      phone TEXT NOT NULL,
      store_id TEXT NOT NULL DEFAULT 'default',
      summary TEXT NOT NULL DEFAULT '',
      top_categories TEXT NOT NULL DEFAULT '[]',
      avg_order_value REAL NOT NULL DEFAULT 0,
      lifetime_orders INTEGER NOT NULL DEFAULT 0,
      last_order_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (phone, store_id)
    );
    CREATE TABLE IF NOT EXISTS recommendation_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER,
      phone TEXT,
      product_id INTEGER NOT NULL,
      context_reason TEXT NOT NULL,
      cart_total REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'suggested',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rec_events_conv ON recommendation_events(conversation_id, product_id);
  ` }
  ,{ version: 35, name: 'whatsapp-foundation-compliance-events', sql: `
    ALTER TABLE messages ADD COLUMN sentiment TEXT;
    ALTER TABLE conversations ADD COLUMN last_inbound_at TEXT;
    ALTER TABLE conversations ADD COLUMN waiting_since TEXT;
    ALTER TABLE conversations ADD COLUMN first_response_at TEXT;
    CREATE TABLE IF NOT EXISTS whatsapp_opt_ins (
      phone TEXT PRIMARY KEY,
      opted_in INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'unknown',
      reason TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS whatsapp_message_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_message_id TEXT,
      conversation_id INTEGER,
      phone TEXT,
      event_type TEXT NOT NULL,
      template_name TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_msg_events_pmid ON whatsapp_message_events(provider_message_id);
    CREATE INDEX IF NOT EXISTS idx_wa_msg_events_type ON whatsapp_message_events(event_type, created_at DESC);
  ` }
  ,{ version: 36, name: 'whatsapp-sales-core', sql: `
    CREATE TABLE IF NOT EXISTS wa_bundles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      items_json TEXT NOT NULL DEFAULT '[]',
      bundle_price REAL NOT NULL DEFAULT 0,
      discount_percent REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'YER',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wa_flash_sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      product_ids_json TEXT NOT NULL DEFAULT '[]',
      discount_percent REAL NOT NULL DEFAULT 0,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      max_quantity INTEGER NOT NULL DEFAULT 0,
      sold_quantity INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      template_name TEXT,
      last_broadcast_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_flash_sales_status ON wa_flash_sales(status, ends_at);
    CREATE TABLE IF NOT EXISTS wa_cod_confirmations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL UNIQUE,
      customer_phone TEXT NOT NULL,
      amount REAL,
      currency TEXT NOT NULL DEFAULT 'YER',
      status TEXT NOT NULL DEFAULT 'pending',
      reminder_sent INTEGER NOT NULL DEFAULT 0,
      prompt_sent_at TEXT,
      reminded_at TEXT,
      responded_at TEXT,
      cancelled_reason TEXT,
      bridge_synced INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_cod_status ON wa_cod_confirmations(status, prompt_sent_at);
    CREATE TABLE IF NOT EXISTS loyalty_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_phone TEXT NOT NULL,
      order_id INTEGER,
      points INTEGER NOT NULL,
      tx_type TEXT NOT NULL,
      description TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_loyalty_phone ON loyalty_points(customer_phone, created_at DESC);
    CREATE TABLE IF NOT EXISTS wa_referral_codes (
      code TEXT PRIMARY KEY,
      owner_phone TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wa_referrals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      referrer_phone TEXT NOT NULL,
      referred_phone TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      reward_points INTEGER NOT NULL DEFAULT 0,
      first_order_id INTEGER,
      rewarded_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_referrals_referrer ON wa_referrals(referrer_phone, status);
  ` }
  ,{ version: 37, name: 'whatsapp-experience-ai', sql: `
    CREATE TABLE IF NOT EXISTS faq_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_text TEXT NOT NULL,
      question_normalized TEXT NOT NULL,
      suggested_answer TEXT,
      ask_count INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      sample_conversation_id INTEGER,
      approved_doc_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_faq_candidates_status ON faq_candidates(status, ask_count DESC);
    CREATE TABLE IF NOT EXISTS customer_preferences (
      phone TEXT PRIMARY KEY,
      orders_count INTEGER NOT NULL DEFAULT 0,
      total_spent REAL NOT NULL DEFAULT 0,
      favorite_categories_json TEXT NOT NULL DEFAULT '[]',
      favorite_brands_json TEXT NOT NULL DEFAULT '[]',
      price_band TEXT,
      preferred_payment TEXT,
      preferred_dialect TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wa_negotiation_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      customer_phone TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_offered_percent REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      last_request_percent REAL,
      updated_at TEXT NOT NULL,
      UNIQUE(conversation_id)
    );
  ` }
  ,{ version: 38, name: 'whatsapp-operations-localization', sql: `
    CREATE TABLE IF NOT EXISTS customer_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_phone TEXT NOT NULL,
      segment_key TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      UNIQUE(customer_phone, segment_key)
    );
    CREATE INDEX IF NOT EXISTS idx_customer_segments_key ON customer_segments(segment_key, updated_at DESC);
    CREATE TABLE IF NOT EXISTS agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER UNIQUE,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online',
      max_concurrent INTEGER NOT NULL DEFAULT 10,
      active_count INTEGER NOT NULL DEFAULT 0,
      skills_json TEXT NOT NULL DEFAULT '[]',
      last_assigned_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS template_experiments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      template_a TEXT NOT NULL,
      template_b TEXT NOT NULL,
      traffic_split REAL NOT NULL DEFAULT 0.5,
      status TEXT NOT NULL DEFAULT 'running',
      winner TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS template_experiment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id INTEGER NOT NULL,
      variant TEXT NOT NULL,
      phone TEXT NOT NULL,
      event_type TEXT NOT NULL,
      order_id INTEGER,
      revenue REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (experiment_id) REFERENCES template_experiments(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_tpl_exp_events_exp ON template_experiment_events(experiment_id, variant, event_type);
    CREATE TABLE IF NOT EXISTS wa_payment_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      customer_phone TEXT NOT NULL,
      gateway TEXT NOT NULL,
      media_id TEXT,
      ocr_text TEXT,
      extracted_amount REAL,
      extracted_ref TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wa_call_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      customer_phone TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT 'urgent_template',
      status TEXT NOT NULL DEFAULT 'requested',
      provider_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  ` }
  ,{ version: 39, name: 'whatsapp-localization-dialects-payments', sql: `
    ALTER TABLE conversations ADD COLUMN awaiting_receipt_gateway TEXT;
    ALTER TABLE conversations ADD COLUMN awaiting_receipt_order_id INTEGER;
    CREATE TABLE IF NOT EXISTS arabic_dialects (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt_instruction TEXT NOT NULL,
      lexicon_json TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payment_methods (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      account_name TEXT,
      account_number TEXT,
      template_name TEXT,
      instructions TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
  ` }
  ,{ version: 40, name: 'whatsapp-payment-receipts-matching', sql: `
    CREATE TABLE IF NOT EXISTS payment_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      customer_phone TEXT NOT NULL,
      gateway TEXT NOT NULL,
      media_id TEXT,
      ocr_text TEXT,
      expected_amount REAL,
      extracted_amount REAL,
      extracted_ref TEXT,
      amount_matched INTEGER NOT NULL DEFAULT 0,
      match_diff REAL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_payment_receipts_order ON payment_receipts(order_id, status);
    CREATE INDEX IF NOT EXISTS idx_payment_receipts_phone ON payment_receipts(customer_phone, created_at DESC);
  ` }
  ,{ version: 41, name: 'whatsapp-payment-methods-priority', sql: `
    ALTER TABLE payment_methods ADD COLUMN priority INTEGER NOT NULL DEFAULT 10;
  ` }
  ,{ version: 42, name: 'whatsapp-payment-receipts-rejection-reason', sql: `
    ALTER TABLE payment_receipts ADD COLUMN rejection_reason TEXT;
  ` }
  ,{ version: 43, name: 'assistant-order-drafts-and-bot-insights', sql: `
    CREATE TABLE IF NOT EXISTS assistant_order_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER,
      idempotency_key TEXT NOT NULL UNIQUE,
      customer_name TEXT,
      customer_phone TEXT NOT NULL,
      city TEXT,
      district TEXT,
      address TEXT,
      landmark TEXT,
      notes TEXT,
      items_json TEXT NOT NULL DEFAULT '[]',
      subtotal REAL NOT NULL DEFAULT 0,
      delivery_fee REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'YER',
      payment_method TEXT NOT NULL DEFAULT 'cod',
      checkout_url TEXT,
      summary_shown INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft',
      approved_by INTEGER,
      approved_at TEXT,
      cancelled_by INTEGER,
      cancelled_at TEXT,
      cancel_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_order_drafts_phone_status ON assistant_order_drafts(customer_phone, status);
    CREATE INDEX IF NOT EXISTS idx_order_drafts_conv ON assistant_order_drafts(conversation_id, id DESC);
    CREATE TABLE IF NOT EXISTS bot_insights_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      conversation_id INTEGER,
      customer_phone TEXT,
      product_id INTEGER,
      query_text TEXT,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_insights_type_time ON bot_insights_events(event_type, created_at DESC);
  ` }
];

class Database {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'alalamia.db');
    this.options = options || {};
    this.db = null;
    this.driver = null;
    this.stmtCache = new Map();
    this.txDepth = 0;
    this.dirty = false;
    this.flushTimer = null;
    this.flushSoonTimer = null;
    this.flushIntervalMs = 1500;
    this.releaseWriter = null;
  }

  async init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (this.releaseWriter) throw new Error('DATABASE_ALREADY_INITIALIZED');
    // Canonicalize the directory so symlink aliases cannot bypass ownership.
    this.releaseWriter = lockfile.lockSync(fs.realpathSync(this.dataDir), {
      stale: 120000, update: 10000,
      lockfilePath: path.join(fs.realpathSync(this.dataDir), '.alalamia-writer.lock')
    });
    try {
      const forceSqlJs = this.options.forceSqlJs === true || process.env.ALALAMIA_DB_DRIVER === 'sql.js';
      const BetterSqlite3 = forceSqlJs ? null : tryLoadBetterSqlite3();
      if (BetterSqlite3) {
        this.db = new BetterSqlite3(this.file);
        this.driver = 'better-sqlite3';
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('synchronous = NORMAL');
        this.db.pragma('busy_timeout = 5000');
        this.db.pragma('foreign_keys = ON');
        this.db.pragma('wal_autocheckpoint = 1000');
        this.db.pragma('cache_size = -64000');
      } else {
        const initSqlJs = tryLoadSqlJs();
        const SQL = await initSqlJs({ locateFile: (file) => require.resolve(`sql.js/dist/${file}`) });
        const buffer = fs.existsSync(this.file) ? fs.readFileSync(this.file) : null;
        this.db = buffer ? new SQL.Database(buffer) : new SQL.Database();
        this.driver = 'sql.js';
        this.db.run('PRAGMA foreign_keys = ON;');
      }
      this.db.exec(SCHEMA);
      this.backupBeforeMigrations();
      this.applyMigrations();
      this.seed();
      this.flush();
      if (this.driver === 'sql.js') {
        this.flushTimer = setInterval(() => this.flush(), this.flushIntervalMs);
        this.flushTimer.unref?.();
      }
      return this;
    } catch (error) {
      this.stmtCache.clear();
    if (this.db) {
        try { this.db.close(); } catch { /* ignore */ }
      }
      this.db = null;
      this.driver = null;
      this.releaseWriter();
      this.releaseWriter = null;
      throw error;
    }
  }

  createSnapshot(label = 'manual') {
    if (!this.db) return null;
    if (this.driver === 'better-sqlite3') {
      try { this.db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
    } else {
      this.flush();
    }
    if (!fs.existsSync(this.file)) return null;
    const backupDir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const safeLabel = String(label || 'manual').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
    const target = path.join(backupDir, `snapshot-${safeLabel}-${Date.now()}-${Math.floor(Math.random() * 1000)}.db`);
    fs.copyFileSync(this.file, target);
    this.pruneSnapshots(MAX_SNAPSHOTS);
    return target;
  }

  pruneSnapshots(keep = MAX_SNAPSHOTS) {
    const backupDir = path.join(this.dataDir, 'backups');
    if (!fs.existsSync(backupDir)) return 0;
    const entries = fs.readdirSync(backupDir)
      .filter((name) => name.endsWith('.db') && (name.startsWith('snapshot-') || name.startsWith('pre-migration-')))
      .map((name) => {
        const full = path.join(backupDir, name);
        const stat = fs.statSync(full);
        return { name, full, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    let removed = 0;
    for (const entry of entries.slice(Math.max(0, Number(keep) || MAX_SNAPSHOTS))) {
      try {
        fs.unlinkSync(entry.full);
        removed += 1;
      } catch { /* ignore */ }
    }
    return removed;
  }

  backupBeforeMigrations() {
    if (!fs.existsSync(this.file)) return null;
    const pending = MIGRATIONS.filter((migration) => !this.get('SELECT version FROM schema_migrations WHERE version = ?', [migration.version]));
    if (!pending.length) return null;
    return this.createSnapshot(`pre-migration-v${pending[pending.length - 1].version}`);
  }

  applyMigrations() {
    for (const migration of MIGRATIONS) {
      if (this.get('SELECT version FROM schema_migrations WHERE version = ?', [migration.version])) continue;
      this.transaction(() => {
        this.exec(migration.sql);
        this.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)', [migration.version, migration.name, now()]);
      });
    }
  }

  seed() {
    const row = this.get('SELECT COUNT(*) AS n FROM employees');
    if (row && row.n > 0) return;
    const security = require('./security');
    const password = process.env.ALALAMIA_ADMIN_PASSWORD || security.randomPassword(14);
    this.run(
      'INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES (?,?,?,?,?,?)',
      ['مدير النظام', 'admin', security.hashPassword(password), 'admin', 'active', now()]
    );
    this.setSetting('setup.admin_initial_password_created', '1');
    fs.writeFileSync(
      path.join(this.dataDir, 'INITIAL_ADMIN_PASSWORD.txt'),
      `اسم المستخدم: admin\nكلمة المرور المؤقتة: ${password}\nغيّر كلمة المرور فور أول تسجيل دخول.\n`,
      { mode: 0o600 }
    );
  }

  ensure() {
    if (!this.db) throw new Error('Database is not initialized');
    return this.db;
  }

  prepareCached(sql) {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = this.ensure().prepare(sql);
      if (this.stmtCache.size > 200) this.stmtCache.clear();
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  run(sql, params = []) {
    const clean = sanitizeParams(params);
    if (this.driver === 'better-sqlite3') {
      this.prepareCached(sql).run(clean);
      return this;
    }
    this.ensure().run(sql, clean);
    this.markDirty();
    return this;
  }

  get(sql, params = []) {
    const clean = sanitizeParams(params);
    if (this.driver === 'better-sqlite3') {
      const row = this.prepareCached(sql).get(clean);
      return row === undefined ? null : row;
    }
    const stmt = this.ensure().prepare(sql);
    try {
      stmt.bind(clean);
      if (!stmt.step()) return null;
      return stmt.getAsObject();
    } finally {
      stmt.free();
    }
  }

  all(sql, params = []) {
    const clean = sanitizeParams(params);
    if (this.driver === 'better-sqlite3') {
      return this.prepareCached(sql).all(clean);
    }
    const stmt = this.ensure().prepare(sql);
    const rows = [];
    try {
      stmt.bind(clean);
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  exec(sql) {
    this.ensure().exec(sql);
    if (this.driver === 'sql.js') this.markDirty();
  }

  lastId() {
    const row = this.get('SELECT last_insert_rowid() AS id');
    return row ? row.id : null;
  }

  transaction(fn) {
    const depth = this.txDepth;
    this.txDepth += 1;
    const sp = `sp_${depth}`;
    const beginSql = depth === 0 ? 'BEGIN' : `SAVEPOINT ${sp}`;
    const commitSql = depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`;
    const rollbackSql = depth === 0 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`;
    if (this.driver === 'better-sqlite3') {
      this.ensure().exec(beginSql);
    } else {
      this.ensure().run(beginSql);
    }
    try {
      const result = fn();
      if (this.driver === 'better-sqlite3') {
        this.ensure().exec(commitSql);
      } else {
        this.ensure().run(commitSql);
        if (depth === 0) this.markDirty();
      }
      return result;
    } catch (error) {
      if (this.driver === 'better-sqlite3') {
        try { this.ensure().exec(rollbackSql); } catch { /* ignore */ }
      } else {
        try { this.ensure().run(rollbackSql); } catch { /* ignore */ }
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  setSetting(key, value, encrypted = false) {
    this.run(
      `INSERT INTO settings (key, value, encrypted, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, encrypted=excluded.encrypted, updated_at=excluded.updated_at`,
      [key, value, encrypted ? 1 : 0, now()]
    );
  }

  getSetting(key, fallback = null) {
    const row = this.get('SELECT value, encrypted FROM settings WHERE key = ?', [key]);
    return row ? row.value : fallback;
  }

  markDirty() {
    if (this.driver === 'better-sqlite3') return;
    this.dirty = true;
    if (this.flushSoonTimer) return;
    this.flushSoonTimer = setTimeout(() => {
      this.flushSoonTimer = null;
      this.flush();
    }, 0);
    this.flushSoonTimer.unref?.();
  }

  flush() {
    if (!this.db) return;
    if (this.driver === 'better-sqlite3') {
      try { this.db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
      this.dirty = false;
      return;
    }
    if (!this.dirty) return;
    const data = Buffer.from(this.db.export());
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  close() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.flushSoonTimer) clearTimeout(this.flushSoonTimer);
    this.flushSoonTimer = null;
    this.stmtCache.clear();
    if (this.db) {
      if (this.driver === 'better-sqlite3') {
        try { this.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
      } else {
        this.flush();
      }
      this.db.close();
    }
    this.db = null;
    this.driver = null;
    if (this.releaseWriter) {
      this.releaseWriter();
      this.releaseWriter = null;
    }
  }
}

module.exports = { Database, now };

function sanitizeParams(params) {
  return (params || []).map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  });
}
