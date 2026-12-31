'use strict';

const fs = require('fs');
const path = require('path');

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object') return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function loadConfig({ dataDir, defaultsPath }) {
  const defaults = JSON.parse(fs.readFileSync(defaultsPath || path.join(__dirname, '..', '..', 'config', 'default.json'), 'utf8'));
  const localFile = path.join(dataDir, 'config.json');
  let local = {};
  if (fs.existsSync(localFile)) {
    try { local = JSON.parse(fs.readFileSync(localFile, 'utf8')); } catch { local = {}; }
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(localFile, JSON.stringify(defaults, null, 2));
  }
  const merged = deepMerge(defaults, local);
  // Phase 4 Task 1 (Termux production profile): applied ONLY when the operator
  // explicitly selects ALALAMIA_PROFILE=termux. Windows/Linux/production
  // defaults are never touched by this block. The profile caps flushes,
  // slows polling, shortens log retention, and keeps FCM in dry-run.
  const profile = String(process.env.ALALAMIA_PROFILE || '').trim().toLowerCase();
  if (profile === 'termux') {
    const termuxPath = path.join(__dirname, '..', '..', 'config', 'termux-production.json');
    try {
      const termuxProfile = JSON.parse(fs.readFileSync(termuxPath, 'utf8'));
      const mergedWithProfile = deepMerge(merged, termuxProfile);
      Object.assign(merged, mergedWithProfile);
      merged.profile = 'termux';
      merged.headless = true;
    } catch { /* a missing/corrupt profile must never break boot on other environments */ }
  }
  const fcm = local.notifications?.fcm;
  const mode = ['mock', 'dry_run', 'live'].includes(fcm?.mode) ? fcm.mode : 'mock';
  merged.notifications = { ...merged.notifications, fcm: { mode, allowLive: mode === 'live' && fcm?.allowLive === true } };
  // Termux production profile stays dry-run by design, regardless of local config.
  if (profile === 'termux') {
    merged.notifications = { ...merged.notifications, fcm: { mode: 'dry_run', allowLive: false } };
  }
  merged.__localFile = localFile;
  return merged;
}

module.exports = { loadConfig, deepMerge };
