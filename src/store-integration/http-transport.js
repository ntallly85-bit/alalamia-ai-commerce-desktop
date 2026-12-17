'use strict';

/**
 * HTTP transport for the store bridge.
 *
 * Node's global fetch gives no control over address family, so a broken IPv6
 * route or an IPv4-only host fails with an opaque "fetch failed". This module
 * resolves the host itself, tries IPv4 then IPv6, keeps TLS verification on,
 * and reports which stage failed (dns/tcp/tls/timeout) with the address used.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const dns = require('dns');

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const agents = new Map();

const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
  'EPROTO'
]);

const HINTS = {
  DNS_FAILED: 'تعذر ترجمة اسم النطاق. تحقق من الشبكة أو جرّب DNS آخر.',
  TCP_REFUSED: 'الخادم رفض الاتصال على هذا المنفذ. قد يكون جدار حماية أو حظر من الاستضافة لعنوانك.',
  TCP_UNREACHABLE: 'لا يوجد مسار شبكي إلى العنوان. جرّب شبكة أخرى أو تحقق من VPN.',
  TCP_RESET: 'أُغلق الاتصال فجأة من طرف الخادم أو الشبكة.',
  TLS_ERROR: 'فشل تأمين TLS. تحقق من ساعة الجهاز وشهادة النطاق.',
  TIMEOUT: 'انتهت المهلة قبل استجابة الخادم.',
  HTTP_ERROR: 'وصل الطلب لكن الخادم أعاد خطأ.',
  NETWORK_ERROR: 'خطأ شبكة غير معروف.'
};

function agentKey(urlObj, address, family) {
  return `${urlObj.protocol}//${address}|${family}`;
}

function getAgent(urlObj, address, family) {
  const key = agentKey(urlObj, address, family);
  if (agents.has(key)) return agents.get(key);
  const isHttps = urlObj.protocol === 'https:';
  // Bridge calls are intermittent. A pooled socket kept across network changes
  // can look connected but never answer, producing a total request timeout.
  const options = { keepAlive: false, maxSockets: 4, timeout: 30000 };
  if (!isHttps) options.family = family;
  const agent = isHttps ? new https.Agent(options) : new http.Agent(options);
  agents.set(key, agent);
  return agent;
}

async function resolveAddresses(hostname) {
  if (net.isIP(hostname)) return [{ address: hostname, family: net.isIP(hostname) }];
  const list = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!list.length) throw Object.assign(new Error(`لا يوجد عنوان لـ ${hostname}`), { code: 'ENOTFOUND' });
  return list.slice().sort((a, b) => a.family - b.family);
}

function describeError(error, stage, extra = {}) {
  const code = error?.code || '';
  const base = { ...extra, originalCode: code, originalMessage: error?.message };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME') {
    return { stage: 'dns', code: 'DNS_FAILED', hint: HINTS.DNS_FAILED, ...base };
  }
  if (code === 'ECONNREFUSED') return { stage: 'tcp', code: 'TCP_REFUSED', hint: HINTS.TCP_REFUSED, ...base };
  if (['EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ENETDOWN'].includes(code)) {
    return { stage: 'tcp', code: 'TCP_UNREACHABLE', hint: HINTS.TCP_UNREACHABLE, ...base };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') return { stage: 'tcp', code: 'TCP_RESET', hint: HINTS.TCP_RESET, ...base };
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ABORT_ERR') {
    return { stage: 'timeout', code: 'TIMEOUT', hint: HINTS.TIMEOUT, ...base };
  }
  if (stage === 'tls' || TLS_CODES.has(code)) return { stage: 'tls', code: 'TLS_ERROR', hint: HINTS.TLS_ERROR, ...base };
  return { stage: stage || 'network', code: 'NETWORK_ERROR', hint: HINTS.NETWORK_ERROR, ...base };
}

function requestOnce({ urlObj, address, family, body, headers, connectTimeoutMs, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const isHttps = urlObj.protocol === 'https:';
    const mod = isHttps ? https : http;
    const started = Date.now();
    let connectedAt = null;
    let settled = false;
    let totalTimer = null;
    let socketRef = null;
    const options = {
      host: address,
      family,
      port: Number(urlObj.port) || (isHttps ? 443 : 80),
      path: `${urlObj.pathname}${urlObj.search}`,
      method: 'POST',
      headers: { ...headers, Host: urlObj.host, 'Content-Length': Buffer.byteLength(body) },
      agent: getAgent(urlObj, address, family),
      timeout: connectTimeoutMs
    };
    if (isHttps) options.servername = urlObj.hostname;

    const cleanup = () => {
      if (socketRef) socketRef.removeListener('error', onSocketError);
      socketRef = null;
      if (totalTimer) clearTimeout(totalTimer);
    };

    const fail = (error, stage) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(describeError(error, stage, { address, family }));
    };

    function onSocketError(error) {
      fail(error, isHttps ? 'tls' : 'tcp');
    }

    const req = mod.request(options, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(Object.assign(new Error('الاستجابة أكبر من الحد المسموح'), { code: 'ERESPONSETOOLARGE' }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
          address,
          family,
          connectMs: connectedAt ? connectedAt - started : null,
          totalMs: Date.now() - started,
          tls: req.socket?.getProtocol ? { protocol: req.socket.getProtocol(), cipher: req.socket.getCipher?.()?.name } : null
        });
      });
      res.on('error', (error) => fail(error, 'http'));
    });

    req.on('socket', (socket) => {
      socketRef = socket;
      socket.setNoDelay(true);
      socket.once(isHttps ? 'secureConnect' : 'connect', () => { connectedAt = Date.now(); });
      socket.on('error', onSocketError);
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('انتهت مهلة الاتصال'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (error) => fail(error, isHttps ? 'tls' : 'tcp'));

    totalTimer = setTimeout(() => {
      req.destroy(Object.assign(new Error('انتهت مهلة الطلب الكلية'), { code: 'ETIMEDOUT' }));
    }, Math.max(timeoutMs, connectTimeoutMs));
    if (totalTimer.unref) totalTimer.unref();

    req.end(body);
  });
}

/**
 * POST to the bridge trying each resolved address in order.
 * Throws a classified error object when every address fails.
 */
async function postJson({ url, body, headers, timeoutMs = 20000, connectTimeoutMs = 8000, noRetries = false }) {
  const urlObj = new URL(url);
  let addresses;
  try {
    addresses = await resolveAddresses(urlObj.hostname);
  } catch (error) {
    throw describeError(error, 'dns', { host: urlObj.hostname });
  }
  const failures = [];
  for (const { address, family } of addresses) {
    try {
      const response = await requestOnce({ urlObj, address, family, body, headers, connectTimeoutMs, timeoutMs });
      response.resolvedAddresses = addresses.map((item) => `${item.address} (IPv${item.family})`);
      return response;
    } catch (error) {
      failures.push(error);
      // A reset may occur after submission; FCM must not try another address.
      if (noRetries) break;
      // A refused/unreachable address is worth trying the next one (IPv6 -> IPv4 or vice versa).
      // A timeout can be specific to one address family; a TLS failure will repeat identically.
      if (!['tcp', 'dns', 'timeout'].includes(error.stage)) break;
    }
  }
  const primary = failures[0] || { stage: 'network', code: 'NETWORK_ERROR', hint: HINTS.NETWORK_ERROR };
  throw {
    ...primary,
    attempts: failures.map((item) => ({ address: item.address, family: item.family, code: item.code, stage: item.stage })),
    resolvedAddresses: addresses.map((item) => `${item.address} (IPv${item.family})`)
  };
}

/** Layered reachability probe used by diagnostics: dns -> tcp -> tls. */
async function probe({ url, timeoutMs = 6000 }) {
  const urlObj = new URL(url);
  const port = Number(urlObj.port) || (urlObj.protocol === 'https:' ? 443 : 80);
  const steps = [];
  let addresses = [];
  const dnsStart = Date.now();
  try {
    addresses = await resolveAddresses(urlObj.hostname);
    steps.push({
      name: 'dns',
      ok: true,
      ms: Date.now() - dnsStart,
      detail: addresses.map((item) => `${item.address} (IPv${item.family})`).join(', ')
    });
  } catch (error) {
    const info = describeError(error, 'dns');
    steps.push({ name: 'dns', ok: false, ms: Date.now() - dnsStart, code: info.code, error: info.originalMessage, hint: info.hint });
    return { ok: false, steps, addresses: [] };
  }

  for (const { address, family } of addresses) {
    const tcpStart = Date.now();
    const tcp = await new Promise((resolve) => {
      const socket = net.connect({ host: address, port, family, timeout: timeoutMs });
      socket.once('connect', () => { socket.destroy(); resolve({ ok: true }); });
      socket.once('timeout', () => { socket.destroy(); resolve({ ok: false, code: 'TIMEOUT', hint: HINTS.TIMEOUT }); });
      socket.once('error', (error) => resolve(describeError(error, 'tcp')));
    });
    steps.push({ name: `tcp:${address}`, ok: tcp.ok, ms: Date.now() - tcpStart, code: tcp.code, hint: tcp.hint, error: tcp.originalMessage });
    if (!tcp.ok) continue;

    if (urlObj.protocol === 'https:') {
      const tlsStart = Date.now();
      const secure = await new Promise((resolve) => {
        const socket = tls.connect({ host: address, port, servername: urlObj.hostname, timeout: timeoutMs }, () => {
          const info = { protocol: socket.getProtocol(), cipher: socket.getCipher()?.name, authorized: socket.authorized };
          socket.destroy();
          resolve({ ok: true, detail: info });
        });
        socket.once('timeout', () => { socket.destroy(); resolve({ ok: false, code: 'TIMEOUT', hint: HINTS.TIMEOUT }); });
        socket.once('error', (error) => resolve(describeError(error, 'tls')));
      });
      steps.push({
        name: `tls:${address}`,
        ok: secure.ok,
        ms: Date.now() - tlsStart,
        code: secure.code,
        hint: secure.hint,
        detail: secure.detail ? `${secure.detail.protocol || ''} ${secure.detail.cipher || ''}`.trim() : undefined,
        error: secure.originalMessage
      });
      if (!secure.ok) continue;
    }
    return { ok: true, steps, addresses, reachable: address, family };
  }

  return { ok: false, steps, addresses };
}

module.exports = { postJson, probe, resolveAddresses, describeError, HINTS };
