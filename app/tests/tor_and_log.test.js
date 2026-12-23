'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const vm = require('vm');
const { Gateway } = require('../src/core/gateway');
const { torModeReader } = require('../src/core/netpolicy');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const html = read('www', 'index.html');
const main = read('src', 'main', 'main.js');
function fnSrc(src, name) {
  const m = new RegExp('\\n((?:async )?function ' + name + '\\([\\s\\S]*?\\n}\\n)').exec(src);
  assert.ok(m, name + ' not found');
  return m[1];
}

test('a settings file that cannot be read never turns All traffic into a direct connection', () => {
  let broken = true;
  const mode = torModeReader({ get: () => { if (broken) throw new Error('EBUSY'); return 'all'; } });
  assert.strictEqual(mode(), 'all');
  broken = false;
  assert.strictEqual(mode(), 'all');
  broken = true;
  assert.strictEqual(mode(), 'all');
  assert.strictEqual(torModeReader({ get: () => null })(), 'off');
  mode.chosen('off');
  assert.strictEqual(mode(), 'off');
});

test('prices: with the onion node chosen no other node is asked', async () => {
  const run = async (nodeUrl) => {
    const asked = [];
    const ctx = vm.createContext({
      window: { __nativePrices: async (u) => { asked.push(u); throw new Error('down'); } }, console: { log() {}, warn() {} }, setTimeout: () => 0,
      W: { nodeUrl, prices: {} }, localStorage: { getItem: () => null, setItem() {} }, fixNodeUrl: (u) => u, updBals() {}, save() {},
      BUILTIN_NODES: [{ url: 'https://a' }, { url: 'http://b' }, { url: 'http://x.onion:17767', tor: true }],
    });
    vm.runInContext(/\nfunction isOnionUrl.*\n/.exec(html)[0] + fnSrc(html, 'fetchPrices'), ctx);
    await ctx.fetchPrices();
    return asked;
  };
  assert.deepStrictEqual(await run('http://x.onion:17767'), ['http://x.onion:17767']);
  assert.deepStrictEqual(await run('https://a'), ['https://a', 'http://b']);
});

test('All traffic: a request waits for Tor to start before its own timeout runs', async () => {
  let up = false;
  const g = new Gateway({ tor: { ready: async () => { await new Promise((r) => setTimeout(r, 300)); up = true; } }, pins: { get: () => null }, getTorMode: () => 'all' });
  const node = net.createServer((s) => { s.on('error', () => {}); s.once('data', () => s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  g._upstream = () => new Promise((res) => { assert.ok(up); const s = net.connect(node.address().port, '127.0.0.1', () => res(s)); });
  assert.strictEqual((await g.post('https://node.lateo.dev:443/json_rpc', '{}', 200)).body, 'ok');
  g.reset(); node.close();
});

test('a node that keeps failing still reports the latest reason', async () => {
  let why = 'first reason';
  const g = new Gateway({ tor: null, pins: { get: () => null }, getTorMode: () => 'off' });
  g._rawSocket = async () => { throw new Error(why); };
  const post = () => g.post('https://node.lateo.dev:443/json_rpc', '{}', 2000);
  await assert.rejects(post(), /first reason/);
  why = 'second reason';
  await assert.rejects(post(), /second reason/);
  g.reset();
});

test('changing the Tor mode does not wait for a sync that is running', () => {
  const ctx = vm.createContext({ log() {}, ctx: { wallet: { open: true, nodeUrl: 'https://a', setDaemon: () => new Promise(() => {}) } } });
  vm.runInContext(fnSrc(main, 'repointWallet'), ctx);
  assert.strictEqual(ctx.repointWallet(), undefined);
  assert.doesNotMatch(main, /await ctx\.wallet\.setDaemon/);
});

test('debug log: the whole log is copied and the mail link stays short enough for Windows', async () => {
  let copied = '', url = '', fail = false;
  const ctx = vm.createContext({
    encodeURIComponent, process, log() {}, privacy: require('../src/core/privacy'),
    clipboard: { writeText: async (t) => { copied = t; } },
    shell: { openExternal: async (u) => { url = u; if (fail) throw new Error('no mail app'); } },
  });
  vm.runInContext(fnSrc(main, 'emailDebugLog'), ctx);
  const log = 'FIRST LINE\n' + '12:00:00 [LOG] line\n'.repeat(20000) + 'LAST LINE';
  assert.deepEqual({ ...await ctx.emailDebugLog(log) }, { copied: true, opened: true });
  assert.match(copied, /^FIRST LINE[\s\S]*LAST LINE$/);
  assert.ok(url.length < 2000, String(url.length));
  fail = true;
  assert.deepEqual({ ...await ctx.emailDebugLog(log) }, { copied: true, opened: false });
});

test('debug log: the page tells apart an opened mail app and none', async () => {
  for (const [answer, want] of [[{ copied: true, opened: true }, /^Log copied/], [{ copied: true, opened: false }, /^No mail app/]]) {
    const toasts = [];
    const ctx = vm.createContext({
      AEOLUS_BUILD: 'x', _buildDebugLog: () => 'log', _bgPlugin: () => null, copyDebugLog() {}, toast: (t) => toasts.push(t),
      window: { Android: { emailDebugLog: async () => answer } },
    });
    vm.runInContext(fnSrc(html, 'emailDebugLog'), ctx);
    await ctx.emailDebugLog();
    assert.match(toasts.at(-1), want);
  }
  assert.match(read('src', 'preload', 'preload.js'), /emailDebugLog: \(t\) => sh\(/);
});

function nodePage(pings) {
  const ctx = vm.createContext({
    console: { log() {} }, setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 5)), clearTimeout, document: { getElementById: () => null, querySelectorAll: () => [] },
    BUILTIN_NODES: [{ name: 'A', url: 'https://a' }, { name: 'Onion', url: 'http://x.onion:17767', tor: true }],
    W: { nodeUrl: 'https://a', wallet: {} }, selectedNodeIdx: 0, autoConnect: true, _torNoteShown: true, _syncGen: 0, _syncFailCount: 0, _syncAbort: false,
    _locked: false, _walletOpen: true, _connectedDaemonUrl: '', _daemonUnsynced: false, _nextSyncTimer: 0,
    fixNodeUrl: (u) => u, pingNode: pings, save() {}, setText() {}, toast() {}, setNet() {}, updSyncCard() {}, startSyncUI() {}, stopSyncUI() {},
    pauseSync: async () => {}, doBlockchainSync: async () => {}, engineNodes: [],
    _wCmd: async (c, m) => { if (c === 'setDaemon') ctx.engineNodes.push(m.url); },
  });
  ctx.getAllNodes = () => ctx.BUILTIN_NODES;
  vm.runInContext(/\nfunction isOnionUrl.*\n/.exec(html)[0] + fnSrc(html, 'updNodePage') + 'var _pickSeq = 0;' + fnSrc(html, 'autoPickBestNode') + fnSrc(html, 'selectAndSaveNode'), ctx);
  return ctx;
}
const ok = (url) => ({ ok: true, url, ms: 1, height: 5 });

test('a chosen node is kept when the sync restarts or the wallet locks while it is being reached', async () => {
  let answer;
  const c = nodePage(() => new Promise((r) => { answer = r; }));
  const done = c.selectAndSaveNode('http://x.onion:17767', 1);
  c._syncGen++; c._locked = true;
  answer(ok('http://x.onion:17767'));
  await done;
  assert.strictEqual(c.W.nodeUrl, 'http://x.onion:17767');
  assert.strictEqual(c.selectedNodeIdx, 1);
  assert.deepStrictEqual([...c.engineNodes], ['http://x.onion:17767']);
});

test('Auto Pick never replaces a node chosen after it started', async () => {
  let slow;
  const c = nodePage((u) => (u === 'https://a' ? new Promise((r) => { slow = r; }) : Promise.resolve(ok(u))));
  const auto = c.autoPickBestNode();
  await c.selectAndSaveNode('http://x.onion:17767', 1);
  slow(ok('https://a'));
  await auto;
  assert.strictEqual(c.W.nodeUrl, 'http://x.onion:17767');
  assert.strictEqual(c.autoConnect, false);
});

test('debug log: balances, atoms, fees and short addresses are removed, version numbers stay', () => {
  const { redact } = require('../src/core/privacy');
  const out = redact('syncStartBals={"ZPH":1234.5678,"ZSD":0} relay 5000000000000 atoms ZPH (MAX) fee 123456 to ZEPHabcd...wxyz');
  assert.doesNotMatch(out, /1234|5000000|123456|abcd|wxyz/);
  assert.match(redact('Tor 0.4.9.18 Chrome/130.0.0.0 from 192.168.1.20'), /Tor 0\.4\.9\.18 Chrome\/130\.0\.0\.0 from \[ip\]/);
});

test('a stop that the engine missed is repeated, and a queued node change uses the newest node', async () => {
  const { WalletPlugin } = require('../src/main/wallet');
  const { EventEmitter } = require('events');
  const e = new EventEmitter();
  let stops = 0, endSync;
  const used = [];
  e.call = async (m, p) => {
    if (m === 'sync') return new Promise((r) => { endSync = () => r({ fetched: 0 }); });
    if (m === 'stop_syncing' && ++stops === 2) endSync();   // the first one comes too early
    if (m === 'set_daemon') used.push(p.uri);
    return {};
  };
  const s = { get: () => null, set() {} };
  const w = new WalletPlugin({ engine: e, gateway: { localBase: async (u) => u }, tor: {}, auth: { s }, vault: s, page: s,
    dataDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'aeo-')), emit() {}, log() {} });
  w.open = true; w.nodeUrl = 'https://old';
  const sync = w.sync();
  await new Promise((r) => setImmediate(r));
  w.setDaemon({ url: 'https://new' });
  const last = w.setDaemon({});
  await w.stopSyncing();
  await sync; await last;
  assert.strictEqual(stops, 2);
  assert.deepStrictEqual(used, ['https://new', 'https://new']);
});
