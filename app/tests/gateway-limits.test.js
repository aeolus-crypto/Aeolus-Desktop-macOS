'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { Sealer, SealedStore } = require('../src/core/sealed');
const { Gateway } = require('../src/core/gateway');

const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };
const store = () => new SealedStore(new Sealer(fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-')), fakePlatform), 'pins');
const rawTo = (port) => new Promise((r, j) => { const s = net.connect(port, '127.0.0.1', () => r(s)); s.on('error', j); });
const FAST = { idleMs: 300, dripWindowMs: 200, dripMinBytes: 100, dripWindows: 3, maxReplyBytes: 1024 * 1024 };

async function hostile(behave, limits = FAST) {
  const node = net.createServer((x) => { x.on('error', () => {}); x.once('data', () => behave(x)); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const g = new Gateway({ tor: null, pins: store(), getTorMode: () => 'onion', limits });
  g._upstream = async () => rawTo(node.address().port);
  const base = await g.localBase('https://node.lateo.dev:443');
  const done = () => { g.reset(); node.close(); };
  return { g, port: Number(new URL(base).port), done };
}
async function ask(port, ms = 4000) {
  const c = await rawTo(port);
  let n = 0;
  c.on('data', (d) => { n += d.length; });
  c.write('GET /get_info HTTP/1.1\r\nHost: x\r\n\r\n');
  const t0 = Date.now();
  const closed = await Promise.race([new Promise((r) => c.once('close', () => r(true))), new Promise((r) => setTimeout(() => r(false), ms))]);
  c.destroy();
  return { closed, bytes: n, ms: Date.now() - t0 };
}

test('a node that sends a huge Content-Length then stalls is cut off', async () => {
  const h = await hostile((x) => x.write('HTTP/1.1 200 OK\r\nContent-Length: 9999999999999\r\n\r\n'));
  const r = await ask(h.port);
  assert.ok(r.closed, 'link cut');
  assert.ok(r.ms < 2000, 'within the idle limit: ' + r.ms);
  h.done();
});

test('a node that never answers is cut off', async () => {
  const h = await hostile(() => {});
  const r = await ask(h.port);
  assert.ok(r.closed && r.ms < 2000);
  h.done();
});

test('a node that drips its reply is cut off', async () => {
  const h = await hostile((x) => { const t = setInterval(() => { if (x.destroyed) return clearInterval(t); x.write('a'); }, 40); });
  const r = await ask(h.port);
  assert.ok(r.closed, 'link cut');
  assert.ok(r.ms < 2500, 'after a few slow windows: ' + r.ms);
  h.done();
});

test('a node that floods a reply is cut off at the cap', async () => {
  const chunk = Buffer.alloc(64 * 1024, 0x41);
  const h = await hostile((x) => { const go = () => { while (!x.destroyed && x.write(chunk)); if (!x.destroyed) x.once('drain', go); }; go(); });
  const r = await ask(h.port);
  assert.ok(r.closed, 'link cut');
  assert.ok(r.bytes <= FAST.maxReplyBytes + 4 * chunk.length, 'bytes passed: ' + r.bytes);
  h.done();
});

test('normal replies pass whole, and each request gets a fresh budget', async () => {
  const big = Buffer.alloc(700 * 1024, 0x42);
  const node = net.createServer((x) => { x.on('error', () => {}); x.on('data', () => x.write(big)); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const g = new Gateway({ tor: null, pins: store(), getTorMode: () => 'onion', limits: FAST });
  g._upstream = async () => rawTo(node.address().port);
  const port = Number(new URL(await g.localBase('https://node.lateo.dev:443')).port);
  const c = await rawTo(port);
  let n = 0;
  let wait = null;
  c.on('data', (d) => { n += d.length; if (wait && n >= wait.want) { const w = wait; wait = null; w.r(); } });
  const got = (want) => new Promise((r) => { wait = { want, r }; });
  c.write('1'); await got(big.length);
  c.write('2'); await got(2 * big.length);
  assert.strictEqual(n, 2 * big.length);
  assert.ok(!c.destroyed);
  c.destroy(); g.reset(); node.close();
});

test('gateway.post gives up on a dripping node at its deadline', async () => {
  const node = net.createServer((x) => {
    x.on('error', () => {});
    x.once('data', () => {
      x.write('HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n');
      const t = setInterval(() => { if (x.destroyed) return clearInterval(t); x.write('a'); }, 50);
    });
  });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const g = new Gateway({ tor: null, pins: store(), getTorMode: () => 'onion', limits: { idleMs: 60_000, dripWindowMs: 60_000 } });
  g._upstream = async () => rawTo(node.address().port);
  const t0 = Date.now();
  await assert.rejects(g.post('https://node.lateo.dev:443/json_rpc', {}, 1000), /timeout/);
  assert.ok(Date.now() - t0 < 2500);
  g.reset(); node.close();
});

test('two calls at once share one local port, so reset() closes it', async () => {
  const { Gateway } = require('../src/core/gateway');
  const g = new Gateway({ tor: {}, pins: { get: () => null }, getTorMode: () => 'off' });
  const [a, b] = await Promise.all([g.localBase('https://node.lateo.dev:443'), g.localBase('https://node.lateo.dev:443')]);
  assert.strictEqual(a, b);
  g.reset();
});
