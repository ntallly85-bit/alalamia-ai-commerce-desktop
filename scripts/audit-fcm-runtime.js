'use strict';

// Run on the authorized Desktop host with its actual data directory.
// Opens a memory-only copy of SQLite: no migrations, worker, scheduler, or writes.
const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const { loadConfig } = require('../src/backend/config');
const { decryptSecret } = require('../src/backend/security');
const { BridgeClient } = require('../src/store-integration/bridge-client');

function query(db, sql, params = []) {
  const stmt = db.prepare(sql);
  try { stmt.bind(params); return stmt.step() ? stmt.getAsObject() : null; } finally { stmt.free(); }
}
function readSetting(db, name) { return query(db, 'SELECT value FROM settings WHERE key=?', [name])?.value || null; }
function publicUrl(value) {
  try { const url = new URL(value); return `${url.protocol}//${url.host}${url.pathname}`; } catch { return null; }
}
async function auditRuntime({ dataDir, bridgeFactory = (options) => new BridgeClient(options) } = {}) {
  const report = { readOnly: true, sendAttempted: false, accountId: 7, readyForLiveTest: false, blockers: [] };
  if (!dataDir) { report.blockers.push('ACTUAL_DESKTOP_DATA_DIR_REQUIRED'); return report; }
  const configFile = path.join(dataDir, 'config.json');
  const databaseFile = path.join(dataDir, 'alalamia.db');
  const keyFile = path.join(dataDir, '.machine.key');
  if (![configFile, databaseFile, keyFile].every((file) => fs.existsSync(file))) {
    report.blockers.push('ACTUAL_CONFIG_DATABASE_AND_MACHINE_KEY_REQUIRED');
    return report;
  }
  try { JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {
    report.blockers.push('LOCAL_CONFIG_INVALID'); return report;
  }
  const config = loadConfig({ dataDir }); // The existing file was checked; this call cannot create it.
  report.fcm = { mode: config.notifications.fcm.mode, allowLive: config.notifications.fcm.allowLive,
    liveEnabled: config.notifications.fcm.mode === 'live' && config.notifications.fcm.allowLive === true };
  if (!report.fcm.liveEnabled) report.blockers.push('LIVE_NOT_EXPLICITLY_ENABLED');
  const SQL = await initSqlJs({ locateFile: (file) => require.resolve(`sql.js/dist/${file}`) });
  const db = new SQL.Database(fs.readFileSync(databaseFile));
  try {
    let saved;
    try { saved = JSON.parse(readSetting(db, 'store.connection') || '{}'); } catch {
      report.blockers.push('STORED_CONNECTION_INVALID'); return report;
    }
    const connection = { ...config.store, ...saved };
    const key = fs.readFileSync(keyFile);
    const encrypted = readSetting(db, 'store.secret');
    const secret = key.length === 32 && encrypted ? decryptSecret(encrypted, key) : null;
    report.bridge = { baseUrl: publicUrl(connection.baseUrl), keyId: connection.keyId, secretConfigured: !!encrypted, secretReadable: !!secret };
    if (!secret) { report.blockers.push('BRIDGE_SECRET_UNAVAILABLE'); return report; }
    const bridge = bridgeFactory({ getConfig: () => ({ ...connection, secret }) });
    // These are the only allowed actions; never probe a send action to test permission.
    const health = await bridge.request('health', {}, { retries: 1 });
    report.bridge.signedHealthOk = health?.data?.status === 'ok' || health?.data?.status === 'healthy';
    if (!report.bridge.signedHealthOk) report.blockers.push('SIGNED_HEALTH_NOT_CONFIRMED');
    const capability = await bridge.request('capabilities', {}, { retries: 1 });
    const actions = Array.isArray(capability.data?.actions) ? capability.data.actions : [];
    const scopes = capability.data?.key_scopes ?? capability.data?.scopes;
    report.bridge.sendActionAdvertised = actions.includes('notifications.fcm.send');
    report.bridge.sendScopeVerified = Array.isArray(scopes) ? scopes.includes('notifications.fcm.send') || scopes.includes('*') : false;
    if (!report.bridge.sendActionAdvertised) report.blockers.push('SEND_ACTION_NOT_ADVERTISED');
    if (!report.bridge.sendScopeVerified) report.blockers.push('SEND_SCOPE_NOT_VERIFIED_BY_READ_ONLY_CAPABILITIES');
    const result = await bridge.request('crm.customers.notification_targets', { customer_ids: [7] }, { retries: 1 });
    const targets = Array.isArray(result.data?.targets) ? result.data.targets : [];
    const target = targets.find((item) => Number(item.customer_id) === 7);
    report.account = { customerId: 7, tokenPresent: Number(target?.token_count) > 0,
      tokenCount: Math.max(0, Number(target?.token_count) || 0), tokenStatus: result.data?.token_status || 'unknown',
      tokenActiveVerified: target?.token_status === 'active' || result.data?.token_status === 'active',
      optOut: typeof target?.opt_out === 'boolean' ? target.opt_out : 'unknown', eligible: target?.eligible === true,
      onlyAccount7: targets.length === 1 && Number(targets[0].customer_id) === 7 };
    if (!report.account.onlyAccount7 || !report.account.tokenPresent || !report.account.eligible) report.blockers.push('ACCOUNT_7_NOT_ELIGIBLE');
    if (!report.account.tokenActiveVerified) report.blockers.push('TOKEN_ACTIVE_STATUS_UNVERIFIED');
    if (report.account.optOut !== false) report.blockers.push('OPT_OUT_NOT_VERIFIED_FALSE');
    const active = query(db, "SELECT COUNT(*) AS n FROM notification_campaign_plans WHERE status IN ('approved','sending','uncertain') AND EXISTS (SELECT 1 FROM json_each(audience_json,'$.customerIds') WHERE value=7)");
    report.activeOverlappingPlans = active?.n || 0;
    if (report.activeOverlappingPlans) report.blockers.push('ACTIVE_ACCOUNT_7_PLANS_REQUIRE_REVIEW');
    // A send is never authorized by this audit, even if all read-only checks pass.
    report.readinessChecksPassed = report.blockers.length === 0;
    report.blockers.push('EXACT_PLAN_CONTENT_AND_INDEPENDENT_USER_APPROVAL_REQUIRED');
    return report;
  } catch (error) {
    // Do not echo upstream error messages or raw response payloads.
    report.blockers.push('READ_ONLY_AUDIT_FAILED');
    report.errorCode = /^[A-Z0-9_]+$/.test(String(error.code || '')) ? error.code : 'UNCLASSIFIED';
    return report;
  } finally { db.close(); }
}

if (require.main === module) {
  const index = process.argv.indexOf('--data-dir');
  const dataDir = index >= 0 ? process.argv[index + 1] : process.env.ALALAMIA_DATA_DIR;
  auditRuntime({ dataDir }).then((report) => { console.log(JSON.stringify(report, null, 2)); process.exitCode = report.readinessChecksPassed ? 0 : 2; })
    .catch(() => { console.error('READ_ONLY_AUDIT_FAILED'); process.exitCode = 2; });
}
module.exports = { auditRuntime };
