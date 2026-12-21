'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const net = require('net');
const { execFileSync } = require('child_process');
const rule = require('../src/core/pinrule');
const nodes = require('../src/core/nodes');
const { Sealer, SealedStore } = require('../src/core/sealed');
const { NativeAuth } = require('../src/core/auth');
const { Gateway } = require('../src/core/gateway');

const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-'));

test('unlock rule: 6+ digits or alphanumeric passphrase', () => {
  for (const ok of ['258147', '25814736', '90817263544', 'blue-Horse7', 'correct horse', 'zürich2024']) assert.ok(rule.valid(ok), ok);
  for (const bad of ['', '1234', '12345', '!!!!!!', '      ', 'abc', 'a'.repeat(129)]) assert.ok(!rule.valid(bad), bad);
  for (const weak of ['111111', '123456', '987654', '121212', 'aaaaaa', 'ababab', 'password']) assert.ok(rule.weak(weak), weak);
  assert.ok(!rule.weak('258147'));
  assert.ok(!rule.weak('blue-Horse7'));
});

test('node allowlist and encrypted upstreams', () => {
  assert.throws(() => nodes.check('https://evil.example:443'));
  assert.throws(() => nodes.check('https://user:pw@node.lateo.dev:443'));
  assert.throws(() => nodes.check('https://' + nodes.ONION + ':17767'));
  assert.deepStrictEqual(nodes.upstream('http://node.lateo.dev:80'), { host: 'node.lateo.dev', port: 443, tls: true, onion: false });
  assert.deepStrictEqual(nodes.upstream('http://nodes.hashvault.pro:17767'), { host: 'nodes.hashvault.pro', port: 17767, tls: true, onion: false });
  assert.strictEqual(nodes.upstream('http://' + nodes.ONION + ':17767').onion, true);
  for (const n of nodes.NODES) assert.ok(nodes.upstream(n.url), n.name);
});

test('sealed store: encrypted at rest, bound to its name, survives reload', () => {
  const d = tmp();
  const s1 = new SealedStore(new Sealer(d, fakePlatform), 'vault');
  s1.set('wallet_password', 'super-secret-value');
  const raw = fs.readFileSync(path.join(d, 'vault.bin'));
  assert.ok(!raw.includes(Buffer.from('super-secret')));
  assert.strictEqual(new SealedStore(new Sealer(d, fakePlatform), 'vault').get('wallet_password'), 'super-secret-value');
  fs.copyFileSync(path.join(d, 'vault.bin'), path.join(d, 'other.bin'));
  assert.throws(() => new SealedStore(new Sealer(d, fakePlatform), 'other').get('x'));
  assert.strictEqual(fs.statSync(path.join(d, 'vault.bin')).mode & 0o777, 0o600);
});

test('native send auth: enroll, authorize once, limiter', () => {
  const a = new NativeAuth(new SealedStore(new Sealer(tmp(), fakePlatform), 'auth'), () => false);
  assert.strictEqual(a.enroll('1234', '').reason, 'invalid');
  assert.ok(a.enroll('blue-Horse7', '').ok);
  assert.ok(a.authorize('blue-Horse7').ok);
  assert.ok(a.consume());
  assert.ok(!a.consume(), 'one relay per authorization');
  for (let i = 0; i < 4; i++) assert.strictEqual(a.authorize('wrong-pass1').reason, 'wrong');
  const r = a.authorize('wrong-pass1');
  assert.strictEqual(r.reason, 'locked');
  assert.ok(r.retryMs >= 29_000);
  assert.strictEqual(a.authorize('blue-Horse7').reason, 'locked', 'even the right secret waits out the lock');
  assert.strictEqual(a.authorizeBio().reason, 'locked');
});

test('gateway TLS: a self-signed node needs approval (no first-use pinning), refuses a changed key', async () => {
  const d = tmp();
  const mk = (n) => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-keyout', path.join(d, n + '.key'), '-out', path.join(d, n + '.crt')], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(d, n + '.key')), cert: fs.readFileSync(path.join(d, n + '.crt')) };
  };
  const serve = (c) => new Promise((res) => { const s = tls.createServer(c, (x) => { x.on('error', () => {}); x.end('hi'); }); s.listen(0, '127.0.0.1', () => res(s)); });
  // audit 3: no trust on first use. 'localhost' stands in for a 'ca-or-pin' node.
  const g = new Gateway({ tor: null, pins: new SealedStore(new Sealer(tmp(), fakePlatform), 'pins'), getTorMode: () => 'onion',
    trustPolicy: () => 'ca-or-pin', shippedPins: () => [] });
  const s1 = await serve(mk('a'));
  const port = s1.address().port;
  const up = { host: 'localhost', port, tls: true, onion: false };
  const conn = async () => { const raw = await new Promise((r, j) => { const s = net.connect(port, '127.0.0.1', () => r(s)); s.on('error', j); }); return g._tls(raw, up); };
  await assert.rejects(conn(), /doesn.t know/);
  const k = 'localhost:' + port;
  g.trustKey('localhost', port, g.pendingKeys()[k].spki);
  const first = await conn();
  assert.strictEqual(first.secure, 'pinned');
  first.sock.destroy();
  const second = await conn();
  assert.strictEqual(second.secure, 'pinned');
  second.sock.destroy();
  await new Promise((r) => s1.close(r));
  const s2 = await new Promise((res) => { const s = tls.createServer(mk('b'), (x) => x.end()); s.on('tlsClientError', () => {}); s.listen(port, '127.0.0.1', () => res(s)); });
  await assert.rejects(conn(), /different key/);
  await new Promise((r) => s2.close(r));
});
