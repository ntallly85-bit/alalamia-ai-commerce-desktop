'use strict';

const fs = require('fs');
const path = require('path');
const { version: APP_VERSION } = require('../../package.json');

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
  if (local.server?.host === '0.0.0.0' && merged.server?.host === '0.0.0.0') {
    local.server.host = '127.0.0.1';
    fs.writeFileSync(localFile, JSON.stringify(local, null, 2));
    merged.server.host = '127.0.0.1';
    merged.__hostMigrated = true;
  }
  merged.app = { ...(merged.app || {}), version: APP_VERSION };
  merged.__localFile = localFile;
  return merged;
}

module.exports = { loadConfig, deepMerge };
