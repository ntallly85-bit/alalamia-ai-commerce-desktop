'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server } = require('ssh2');
const { Database } = require('../src/backend/db');
const { createSshConnectionsService } = require('../src/backend/services/ssh-connections');
const { createEnvironmentsService } = require('../src/backend/services/environments');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');

const USERNAME = 'demo';
const PASSWORD = 'Sup3rSecret!';

function hostKey() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  return privateKey;
}

function startServer(port = 0) {
  const server = new Server({ hostKeys: [hostKey()] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === USERNAME && ctx.password === PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (accept, _reject, info) => {
          const stream = accept();
          const output = {
            whoami: `${USERNAME}\n`,
            uptime: ' 12:00:00 up 3 days,  2:11,  1 user,  load average: 0.10, 0.20, 0.30\n',
            'uname -a': 'Linux demo-host 6.1.0 #1 SMP x86_64 GNU/Linux\n',
            'df -h': '/dev/root  40G  12G  28G  30% /\n',
            'free -m': '               total        used        free\nMem:            1993         420        1573\n'
          }[info.command];
          if (output === undefined) {
            stream.exit(127);
            stream.end(`command not found: ${info.command}\n`);
            return;
          }
          stream.exit(0);
          stream.end(output);
        });
      });
    });
  });
  server.on('clientError', () => {});
  server.on('error', () => {});
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-ssh-'));
  const db = await new Database(dir).init();
  const service = createSshConnectionsService({ db, key: crypto.randomBytes(32) });
  return { db, dir, service };
}

test('ssh: credentials are encrypted at rest and never returned by the API shape', async () => {
  const { db, service } = await setup();
  const created = service.save({ name: 'store server', host: '10.0.0.5', port: 2222, username: 'deploy', authType: 'password', secret: PASSWORD });
  assert.equal(created.hasSecret, true);
  assert.equal(created.secret, undefined);
  assert.equal(created.status, 'unknown');
  const raw = db.get('SELECT secret_enc FROM ssh_connections WHERE id = ?', [created.id]);
  assert.ok(raw.secret_enc.startsWith('v1:'), 'stored value is encrypted');
  assert.equal(raw.secret_enc.includes(PASSWORD), false, 'plaintext password is never stored');
  const listed = service.list();
  assert.equal(JSON.stringify(listed).includes(PASSWORD), false, 'list output carries no secret');
  assert.throws(() => service.save({ name: 'bad', host: 'ssh://user@host', username: 'u', authType: 'key', secret: 'x' }), /دون بروتوكول/);
  assert.throws(() => service.save({ name: 'bad', host: 'host', port: 70000, username: 'u', authType: 'key', secret: 'x' }), /منفذ/);
  assert.throws(() => service.save({ name: 'bad', host: 'host', username: 'u bad', authType: 'key', secret: 'x' }), /اسم المستخدم/);
  assert.throws(() => service.save({ name: 'bad', host: 'host', username: 'u', authType: 'key' }), /مفتاحًا|credential|كلمة/);
  db.close();
});

test('ssh: real server test, explicit host-key trust, allowlist and confirmed diagnostics', async () => {
  const { db, service } = await setup();
  const { server, port } = await startServer();
  try {
    const created = service.save({ name: 'demo', host: '127.0.0.1', port, username: USERNAME, authType: 'password', secret: PASSWORD });
    assert.throws(() => service.trust(created.id, 'SHA256:bogus'), /البصمة/);

    const tested = await service.test(created.id);
    assert.equal(tested.ok, true, JSON.stringify(tested));
    assert.deepEqual(tested.steps.map((step) => step.key), ['tcp', 'handshake', 'hostkey', 'exec']);
    assert.equal(tested.steps.find((step) => step.key === 'hostkey').ok, false, 'untrusted fingerprint is reported as such');
    assert.match(tested.connection.fingerprint, /^SHA256:/);
    assert.equal(tested.connection.fingerprintTrusted, false);
    assert.equal(tested.connection.status, 'untrusted_hostkey');

    await assert.rejects(() => service.exec(created.id, 'uptime'), /بصمة/, 'no command runs before trust');

    service.trust(created.id, tested.fingerprint);
    const trusted = await service.test(created.id);
    assert.equal(trusted.ok, true);
    assert.equal(trusted.connection.status, 'ready');
    assert.equal(trusted.connection.fingerprintTrusted, true);

    const uptime = await service.exec(created.id, 'uptime');
    assert.equal(uptime.ok, true);
    assert.match(uptime.stdout, /up 3 days/);

    const rejected = await service.exec(created.id, 'rm -rf /').catch((error) => error);
    assert.match(rejected.message, /أوامر التشخيص المسموحة/);

    const report = await service.diagnose(created.id);
    assert.equal(report.ok, true);
    assert.equal(report.sections.length, 4);
    assert.match(report.report, /ده|تشخيص/);
    assert.equal(report.sections.every((section) => section.ok), true);

    service.save({ allowCustom: true }, created.id);
    await assert.rejects(() => service.exec(created.id, 'ps aux'), /تأكيدًا صريحًا/);
    const custom = await service.exec(created.id, 'ps aux', { confirm: true }).catch((error) => error);
    assert.equal(custom.ok, false, 'server rejects unknown commands and the failure is reported');
    assert.equal(custom.exitCode, 127);

    const runs = service.runs(created.id);
    assert.ok(runs.length >= 4);
    assert.equal(runs[0].command, 'ps aux');
    assert.equal(runs.some((run) => run.command === 'rm -rf /'), false, 'rejected commands are never sent');
  } finally {
    await closeServer(server);
    db.close();
  }
});

test('ssh: a changed host key stops the run instead of trusting the new server', async () => {
  const { db, service } = await setup();
  const first = await startServer();
  const second = await startServer();
  try {
    const created = service.save({ name: 'pinned', host: '127.0.0.1', port: first.port, username: USERNAME, authType: 'password', secret: PASSWORD });
    const tested = await service.test(created.id);
    assert.equal(tested.ok, true);
    service.trust(created.id, tested.fingerprint);
    assert.equal((await service.exec(created.id, 'whoami')).ok, true);

    // Same trusted fingerprint, different host key behind a different port.
    db.run('UPDATE ssh_connections SET port = ? WHERE id = ?', [second.port, created.id]);
    const mismatch = await service.test(created.id);
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error, /[بت]غيّرت|مختلف|بصمة/);
    assert.equal(mismatch.connection.status, 'hostkey_mismatch');

    const refused = await service.exec(created.id, 'uptime').catch((error) => error);
    assert.match(refused.message, /بصمة|فشل تنفيذ SSH/);
  } finally {
    await closeServer(first.server).catch(() => {});
    await closeServer(second.server).catch(() => {});
    db.close();
  }
});

test('ssh: unreachable host is reported honestly with a tcp stage', async () => {
  const { db, service } = await setup();
  const net = require('net');
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const value = probe.address().port;
      probe.close(() => resolve(value));
    });
  });
  try {
    const created = service.save({ name: 'down', host: '127.0.0.1', port, username: USERNAME, authType: 'password', secret: PASSWORD });
    const tested = await service.test(created.id);
    assert.equal(tested.ok, false);
    assert.equal(tested.steps[0].key, 'tcp');
    assert.equal(tested.connection.status, 'unreachable');
    assert.match(tested.error, /ECONNREFUSED|انتهت مهلة|connect/i);
  } finally {
    db.close();
  }
});

test('ssh: environment and capabilities expose only real connections', async () => {
  const { db, service } = await setup();
  const { server, port } = await startServer();
  const environments = createEnvironmentsService({ db, ssh: service, listCapabilities: () => [{ id: 'ssh.diagnose', name: 'تشخيص', risk: 'low', approval: false }, { id: 'ssh.exec', name: 'تنفيذ', risk: 'medium', approval: true }] });
  try {
    let ssh = environments.get('ssh');
    assert.equal(ssh.available, false);
    assert.match(ssh.reason, /لا توجد اتصالات SSH/);
    assert.deepEqual(ssh.items, []);

    const created = service.save({ name: 'live', host: '127.0.0.1', port, username: USERNAME, authType: 'password', secret: PASSWORD });
    ssh = environments.get('ssh');
    assert.equal(ssh.available, true);
    assert.equal(ssh.connected, false);
    assert.match(ssh.reason, /بصمة|اختبار/);
    assert.equal(ssh.items[0].name, 'live');
    assert.equal(ssh.items[0].fingerprintTrusted, false);
    assert.deepEqual(ssh.capabilities.map((item) => item.id), ['ssh.diagnose', 'ssh.exec']);

    const tested = await service.test(created.id);
    service.trust(created.id, tested.fingerprint);
    ssh = environments.get('ssh');
    assert.equal(ssh.connected, true);
    assert.equal(ssh.reason, null);

    service.save({ enabled: false }, created.id);
    ssh = environments.get('ssh');
    assert.equal(ssh.available, false);
    assert.match(ssh.reason, /معطّلة/);

    const capabilities = createCapabilitiesService({ db, key: crypto.randomBytes(32), ssh: service });
    const planned = capabilities.plan('ssh.exec', { connectionId: created.id, command: 'uptime' });
    assert.equal(planned.approval, true, 'ssh.exec always asks for approval');
    assert.equal(planned.executor, 'ssh');
    const diagnosis = capabilities.plan('ssh.diagnose', { connectionId: created.id });
    assert.equal(diagnosis.approval, false);
  } finally {
    await closeServer(server);
    db.close();
  }
});

test('ssh: deleting a connection removes its run history', async () => {
  const { db, service } = await setup();
  const created = service.save({ name: 'temp', host: '127.0.0.1', port: 22, username: USERNAME, authType: 'key', secret: 'KEY' });
  db.run('INSERT INTO ssh_runs (connection_id, command, ok, created_at) VALUES (?,?,?,?)', [created.id, 'whoami', 1, new Date().toISOString()]);
  assert.equal(service.runs(created.id).length, 1);
  service.remove(created.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM ssh_runs').n, 0);
  assert.equal(service.list().length, 0);
  db.close();
});
