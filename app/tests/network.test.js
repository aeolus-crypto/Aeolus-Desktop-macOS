'use strict';
const test = require('node:test');
const noLsof = !require('fs').existsSync('/usr/sbin/lsof') && 'needs lsof';
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const net = require('net');
const { execFileSync, spawn } = require('child_process');
const nodes = require('../src/core/nodes');
const { Sealer, SealedStore } = require('../src/core/sealed');
const { Gateway } = require('../src/core/gateway');

const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-'));
const store = () => new SealedStore(new Sealer(tmp(), fakePlatform), 'pins');

function selfSigned(cn) {
  const d = tmp();
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=' + cn,
    '-keyout', path.join(d, 'k'), '-out', path.join(d, 'c')], { stdio: 'ignore' });
  const key = fs.readFileSync(path.join(d, 'k')), cert = fs.readFileSync(path.join(d, 'c'));
  const spki = require('crypto').createHash('sha256').update(new (require('crypto').X509Certificate)(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  return { key, cert, spki };
}
const serve = (c, port = 0) => new Promise((res) => {
  const s = tls.createServer(c, (x) => { x.on('error', () => {}); x.end('hi'); });
  s.on('tlsClientError', () => {});
  s.listen(port, '127.0.0.1', () => res(s));
});
const close = (s) => new Promise((r) => s.close(r));
const rawTo = (port) => new Promise((r, j) => { const s = net.connect(port, '127.0.0.1', () => r(s)); s.on('error', j); });

test('a CA host with a self-signed certificate is refused and never pinned', async () => {
  const pins = store();
  const g = new Gateway({ tor: null, pins, getTorMode: () => 'onion', trustPolicy: () => 'ca', shippedPins: () => [] });
  const c = selfSigned('node.lateo.dev');
  const s = await serve(c);
  const up = { host: 'node.lateo.dev', port: s.address().port, tls: true, onion: false };
  for (let i = 0; i < 2; i++) await assert.rejects(g._tls(await rawTo(up.port), up), /valid certificate/);
  assert.deepStrictEqual(g.pendingKeys(), {});
  assert.throws(() => g.trustKey(up.host, up.port, c.spki), /valid certificate/);
  assert.strictEqual(pins.get('pin:node.lateo.dev:' + up.port), null);
  assert.strictEqual(pins.get('trusted:node.lateo.dev:' + up.port), null);
  assert.strictEqual(nodes.trustPolicy('node.lateo.dev'), 'ca');
  assert.strictEqual(nodes.trustPolicy('unknown.example'), 'ca');
  await close(s);
});

test('v1.0 first-use pins are not trusted any more', async () => {
  const c = selfSigned('localhost');
  const s = await serve(c);
  const port = s.address().port;
  for (const policy of ['ca', 'ca-or-pin']) {
    const pins = store();
    pins.set('pin:localhost:' + port, c.spki);
    const g = new Gateway({ tor: null, pins, getTorMode: () => 'onion', trustPolicy: () => policy, shippedPins: () => [] });
    await assert.rejects(g._tls(await rawTo(port), { host: 'localhost', port, tls: true, onion: false }));
  }
  await close(s);
});

test('self-signed node: unknown key waits for approval, approved key works, changed key refused', async () => {
  const pins = store();
  const g = new Gateway({ tor: null, pins, getTorMode: () => 'onion', trustPolicy: () => 'ca-or-pin', shippedPins: () => [] });
  const a = selfSigned('localhost'), b = selfSigned('localhost');
  const s1 = await serve(a);
  const port = s1.address().port;
  const up = { host: 'localhost', port, tls: true, onion: false };
  await assert.rejects(g._tls(await rawTo(port), up), /doesn.t know/);
  assert.deepStrictEqual(Object.keys(g.pendingKeys()), ['localhost:' + port]);
  assert.strictEqual(g.pendingKeys()['localhost:' + port].spki, a.spki);
  assert.throws(() => g.trustKey('localhost', port, b.spki), /not waiting/);
  g.trustKey('localhost', port, a.spki);
  const ok = await g._tls(await rawTo(port), up);
  assert.strictEqual(ok.secure, 'pinned');
  ok.sock.destroy();
  await close(s1);
  const s2 = await serve(b, port);
  await assert.rejects(g._tls(await rawTo(port), up), /different key/);
  assert.strictEqual(g.pendingKeys()['localhost:' + port].changed, true);
  g.trustKey('localhost', port, b.spki);
  const ok2 = await g._tls(await rawTo(port), up);
  assert.strictEqual(ok2.secure, 'pinned');
  ok2.sock.destroy();
  await close(s2);
});

test('shipped pins are trusted without asking', async () => {
  const c = selfSigned('localhost');
  const s = await serve(c);
  const port = s.address().port;
  const g = new Gateway({ tor: null, pins: store(), getTorMode: () => 'onion', trustPolicy: () => 'ca-or-pin', shippedPins: () => [c.spki] });
  const r = await g._tls(await rawTo(port), { host: 'localhost', port, tls: true, onion: false });
  assert.strictEqual(r.secure, 'pinned');
  r.sock.destroy();
  assert.deepStrictEqual(g.pendingKeys(), {});
  for (const k of Object.keys(nodes.PINS)) assert.strictEqual(nodes.trustPolicy(k.split(':')[0]), 'ca-or-pin', k);
  await close(s);
});

test('allowlist: only the known ports of each node', () => {
  assert.throws(() => nodes.check('http://' + nodes.ONION + ':22'), /port/);
  assert.throws(() => nodes.check('http://' + nodes.ONION + ':80'), /port/);
  assert.throws(() => nodes.check('https://node.lateo.dev:8080'), /port/);
  assert.throws(() => nodes.check('http://nodes.hashvault.pro:18081'), /port/);
  assert.ok(nodes.check('http://' + nodes.ONION + ':17767'));
  for (const n of nodes.NODES) { assert.ok(nodes.check(n.url), n.url); if (n.alt) assert.ok(nodes.check(n.alt), n.alt); }
});

test('All traffic mode never connects directly, even when Tor is down', async () => {
  const realConnect = net.connect;
  let direct = 0;
  net.connect = function () { direct++; return realConnect.apply(this, arguments); };
  try {
    const tor = { ready: async () => { throw new Error('Tor is not running'); }, socks5: async () => { throw new Error('no'); } };
    const g = new Gateway({ tor, pins: store(), getTorMode: () => 'all' });
    await assert.rejects(g._rawSocket(nodes.upstream('https://node.lateo.dev:443')), /Tor/);
    await assert.rejects(g._rawSocket(nodes.upstream('http://nodes.hashvault.pro:17767')), /Tor/);
    assert.strictEqual(direct, 0);
  } finally { net.connect = realConnect; }
});

test('page proxy: through Tor whenever Tor is on, dead proxy in All traffic while it is not', () => {
  const { proxyPlan } = require('../src/core/netpolicy');
  assert.deepStrictEqual(proxyPlan('all', 'ON', 9150), { proxyRules: 'socks5://127.0.0.1:9150', proxyBypassRules: '<-loopback>' });
  for (const st of ['OFF', 'STARTING']) assert.strictEqual(proxyPlan('all', st, 0).proxyRules, 'socks5://127.0.0.1:9');
  assert.strictEqual(proxyPlan('all', 'ON', 0).proxyRules, 'socks5://127.0.0.1:9');
  assert.strictEqual(proxyPlan('onion', 'ON', 9150).proxyRules, 'socks5://127.0.0.1:9150');
  assert.deepStrictEqual(proxyPlan('onion', 'OFF', 0), { mode: 'direct' });
  assert.deepStrictEqual(proxyPlan('off', 'ON', 9150), { mode: 'direct' });
  assert.strictEqual(proxyPlan('weird', 'OFF', 0).proxyRules, 'socks5://127.0.0.1:9');
});

// A local "node" the gateway pipes to, standing in for the TLS/Tor upstream.
async function echoGateway(opts = {}) {
  const echo = net.createServer((x) => { x.on('error', () => {}); x.pipe(x); });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  let upstreams = 0;
  const g = new Gateway({ tor: null, pins: store(), getTorMode: () => 'onion', ...opts });
  g._upstream = async () => { upstreams++; return rawTo(echo.address().port); };
  const base = await g.localBase('https://node.lateo.dev:443');
  return { g, port: Number(new URL(base).port), echo, count: () => upstreams };
}

test('changing the route cuts links that are already open', async () => {
  const { g, port, echo } = await echoGateway();
  const c = await rawTo(port);
  c.write('ping');
  await new Promise((r) => c.once('data', r));
  const closed = new Promise((r) => c.once('close', r));
  g.reset();
  const t = setTimeout(() => {}, 0);
  await Promise.race([closed, new Promise((_, j) => setTimeout(() => j(new Error('link still open after reset')), 2000))]);
  clearTimeout(t);
  await close(echo);
});

test('loopback ports serve only the allowed processes', { skip: noLsof }, async () => {
  const { g, port, echo, count } = await echoGateway({ allowedPids: () => [process.pid] });
  const c = await rawTo(port);
  c.write('ping');
  await new Promise((r) => c.once('data', r));
  c.destroy();
  assert.strictEqual(count(), 1);
  const child = spawn(process.execPath, ['-e',
    'const s=require("net").connect(' + port + ',"127.0.0.1",()=>s.write("x"));s.on("data",()=>{process.stdout.write("DATA");});' +
    's.on("close",()=>{process.stdout.write("CLOSED");process.exit(0)});s.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),3000)']);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => child.on('exit', r));
  assert.match(out, /CLOSED/);
  assert.doesNotMatch(out, /DATA/);
  assert.strictEqual(count(), 1, 'no upstream opened for the other program');
  g.reset();
  await close(echo);
});

test('loopback peer check: only an allowed process that holds the other end', async () => {
  const { peerAllowed } = require('../src/core/loopback');
  const APP = 41, ENGINE = 42, waits = [0, 1];
  const ours = 'p41\nf20\nn127.0.0.1:5555->127.0.0.1:40000\n';
  const out = ours + 'p42\nf7\nn127.0.0.1:40000->127.0.0.1:5555\n';
  const sock = { remoteAddress: '127.0.0.1', remotePort: 40000, localPort: 5555 };
  const ask = (o, pids = [APP, ENGINE], s = sock) => peerAllowed(s, () => pids, { waits, list: typeof o === 'function' ? o : async () => o });
  assert.strictEqual(await ask(out), true);
  assert.strictEqual(await ask(ours), false, 'the client is another program');
  assert.strictEqual(await ask(ours + 'p99\nf7\nn127.0.0.1:40000->127.0.0.1:5555\n'), false);
  assert.strictEqual(await ask(out.replace(/40000/g, '4000')).catch(() => false), false);
  assert.strictEqual(await ask(out, [null, undefined]), false);
  assert.strictEqual(await ask(out, [APP, ENGINE], { ...sock, remoteAddress: '192.168.1.5' }), false);
  let n = 0;
  assert.strictEqual(await ask(async () => (n++ ? out : ours)), true, 'the client shows up on the second look');
  const pids = [[APP, null], [APP, ENGINE]];
  assert.strictEqual(await peerAllowed(sock, () => pids.shift(), { waits, list: async (p) => (p.includes(ENGINE) ? out : ours) }), true, 'the engine pid is read again');
  await assert.rejects(ask(''), /could not confirm/);
  await assert.rejects(ask(async () => { throw new Error('ENOENT'); }), /lsof: ENOENT/);
});

test('when lsof does not work the connection is refused and the reason is shown', async () => {
  const { g, echo, count } = await echoGateway({ allowedPids: () => [process.pid], peerAllowed: async () => { throw new Error('lsof: ENOENT'); } });
  await assert.rejects(g.post('https://node.lateo.dev:443/json_rpc', {}, 3000), /lsof: ENOENT/);
  assert.strictEqual(count(), 0);
  g.reset();
  await close(echo);
});

// The one check that can't run off a Mac: lsof must see the sockets of the real, hardened engine.
const ENGINE = path.join(__dirname, '..', 'resources', 'bin-mac', process.arch, 'aeolus-engine');
test('the real engine is let through to the node', { skip: process.platform !== 'darwin' || !fs.existsSync(ENGINE) ? 'needs a Mac and a built engine' : false }, async () => {
  const { Engine } = require('../src/main/engine');
  const engine = new Engine(ENGINE);
  const { g, echo, count } = await echoGateway({ allowedPids: () => [process.pid, engine.proc && engine.proc.pid] });
  try {
    const { mnemonic } = await engine.call('keys');
    await engine.call('create', { config: JSON.stringify({ password: 'test', networkType: 0, restoreHeight: 0, mnemonic }) });
    await engine.call('set_daemon', { uri: await g.localBase('https://node.lateo.dev:443') });
    engine.call('sync').catch(() => {});
    for (let i = 0; i < 100 && !count(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(count() > 0, 'the engine was refused');
  } finally {
    engine.stop();
    g.reset();
    await close(echo);
  }
});
