'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Sealer, SealedStore } = require('../src/core/sealed');
const { NativeAuth } = require('../src/core/auth');
const { WalletPlugin } = require('../src/main/wallet');
const { PaymentAlerts } = require('../src/main/background');

const PIN = '258147', TIP = 5000, START = 1000, SEED = 'seed words', ADDR = 'ZEPHYR_ADDR';
const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };
const err = (m, code) => Object.assign(new Error(m), { answered: true, code });

class FakeEngine extends EventEmitter {
  constructor(chain) { super(); this.chain = chain; this.calls = []; this.file = null; }
  get tip() { return this.chain.tip || TIP; }
  save() { fs.writeFileSync(this.file, JSON.stringify(this.st)); }
  async call(m, p = {}) {
    this.calls.push(m);
    if (this.hook) await this.hook(m, p);
    if (m === 'selftest') return { ok: true };
    if (m === 'create') { if (fs.existsSync(p.file)) throw err('exists', 7); this.file = p.file; this.st = { pw: p.password, h: 0, from: p.restoreHeight, seed: p.mnemonic }; this.save(); return {}; }
    if (m === 'open') {
      let st;
      try { st = JSON.parse(fs.readFileSync(p.file, 'utf8')); } catch (_) { throw err('wallet file: not a zephyr-wallet-rs wallet', 10); }
      if (st.pw !== p.password) throw err('wrong password, or the wallet file was modified', 9);
      this.file = p.file; this.st = st; return {};
    }
    if (m === 'close') { if (this.st) this.save(); this.st = null; return {}; }
    if (m === 'keys' || m === 'set_daemon' || m === 'stop_syncing' || m === 'discard_prepared' || m === 'create_subaddress') return {};
    if (!this.st) throw err('No wallet', 0);
    if (m === 'info') return { address: this.st.seed === SEED ? ADDR : 'ZEPHYR_OTHER', viewKey: 'VK', viewOnly: false };
    if (m === 'node') return { height: this.st.h, daemonHeight: this.chain.up ? this.tip : 0, restoreHeight: this.st.from, error: this.chain.up ? '' : 'down' };
    if (m === 'sync') {
      if (!this.chain.up) throw err('daemon: connection refused', 11);
      const at = this.st.h || Math.min(this.st.from, this.tip), to = Math.max(at, Math.min(this.tip, at + p.max));
      this.st.h = to; this.save();
      return { height: to, daemonHeight: this.tip, fetched: to - at, rolledBack: 0, found: 0, cancelled: false, done: to === this.tip };
    }
    if (m === 'rescan') { this.st.h = p.height; this.st.from = Math.min(this.st.from, p.height); this.save(); return { height: p.height, daemonHeight: this.tip, fetched: 0, cancelled: true, done: true }; }
    const coins = [1500, 4500].filter((h) => h >= this.st.from && h < this.st.h);
    if (m === 'balances') { const z = { ZSD: '0', ZRS: '0', ZYS: '0' }, b = Object.assign({ ZPH: String(coins.length) }, z); return { total: b, unlocked: b }; }
    if (m === 'tx_history') return { txs: coins.filter((h) => h >= (p.minHeight || 0)).map((h) => ({ hash: 'tx' + h, height: h, in: [{ asset: 'ZPH', amount: '1' }] })) };
    throw new Error('unexpected ' + m);
  }
}

function start(dir, chain = { up: true, synced: true }) {
  const sealer = new Sealer(path.join(dir, 'secure'), fakePlatform), st = (n) => new SealedStore(sealer, n);
  const engine = new FakeEngine(chain), events = [], notified = [];
  const alerts = new PaymentAlerts({ store: st('alerts'), enabled: () => true, userIsLooking: () => false, notify: (n) => notified.push(n), debounce: 1 });
  const w = new WalletPlugin({
    engine, gateway: { localBase: async (u) => u, post: async () => { if (!chain.up) throw new Error('down'); return { body: JSON.stringify({ result: { height: chain.tip || TIP, synchronized: chain.synced, block_header: { timestamp: Date.now() / 1000 - (chain.tipAge || 0) } } }) }; } },
    tor: null, auth: new NativeAuth(st('auth')), vault: st('vault'), sealer, page: st('web'), dataDir: dir, log: () => {},
    emit: (e) => events.push(e), onEvent: (e, quiet) => alerts.onEvent(e, quiet),
  });
  w.retryMs = 1; w.resetMs = 1;
  return { w, engine, events, chain, notified, open: (mnemonic = SEED, restoreHeight = START) => w.openWallet({ config: { mnemonic, restoreHeight }, expectAddress: ADDR }) };
}

function old() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-up-')), a = start(dir);
  assert.ok(a.w.enrollSendPin({ pin: PIN }).ok);
  for (const n of ['keys.bin', 'cache.bin']) fs.writeFileSync(path.join(a.w.dir, n), 'old ' + n);
  return dir;
}
async function unlocked(dir, chain) { const a = start(dir, chain); assert.ok((await a.w.unlock({ pin: PIN })).ok); return a; }
const oldFiles = (w) => ['keys.bin', 'cache.bin'].map((n) => fs.readFileSync(path.join(w.dir, n), 'utf8'));
const untouched = (w) => assert.deepStrictEqual(oldFiles(w), ['old keys.bin', 'old cache.bin']);
const zph = (e) => e.filter((x) => x.type === 'balancesChanged' && x.a3 === 'ZPH').map((x) => x.a1);

test('upgrade: one PIN unlock builds the wallet from the seed, one scan, and the old files stay until it is deleted', async () => {
  const a = await unlocked(old());
  assert.ok(a.w.needsPin && !a.w.hasWallet);
  assert.strictEqual((await a.open()).scanning, true);
  assert.deepStrictEqual([a.w.needsPin, a.engine.st.from], [false, START]);
  assert.deepStrictEqual([await a.w.getBalances(), await a.w.getTxHistory()], [{ scanning: true }, { scanning: true }]);
  await assert.rejects(a.w.prepareTxs({ txConfigJson: '{}' }), /still being scanned/);
  await assert.rejects(a.w.prepareCombine({ asset: 'ZPH' }), /still being scanned/);
  const r = await a.w.sync();
  assert.deepStrictEqual([r.unfinished, r.height], [false, TIP]);
  assert.deepStrictEqual(zph(a.events), ['2'], 'only the final balance');
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
  await new Promise((s) => setTimeout(s, 20));
  assert.deepStrictEqual(a.notified, [], 'old payments are no news');
  untouched(a.w);
  await a.w.shutdown();
  const b = await unlocked(path.dirname(a.w.dir));
  assert.strictEqual((await b.open('')).scanning, false);
  assert.ok(!b.engine.calls.includes('create'));
  untouched(b.w);
  await b.w.wipe();
  assert.deepStrictEqual(fs.readdirSync(b.w.dir), []);
});

test('upgrade: without the PIN or the right seed nothing is changed', async () => {
  const dir = old(), a = start(dir);
  assert.strictEqual((await a.w.unlock({ pin: '111222' })).ok, false);
  await assert.rejects(a.open(), /locked/);
  assert.ok((await a.w.unlock({ pin: PIN })).ok);
  await a.w.lock();
  await assert.rejects(a.open(''), /old wallet files are still here/);
  await assert.rejects(a.open('someone else'), /different address/);
  assert.ok(a.w.needsPin && !a.w.hasWallet);
  untouched(a.w);
  await a.open();
});

test('upgrade: cut off at every engine call and every write, it still ends with the full balance', async () => {
  const rename = fs.renameSync;
  for (const kind of ['engine', 'write']) {
    for (let at = 1, hit = true; hit; at++) {
      hit = false;
      const dir = old();
      let a = await unlocked(dir), n = 0;
      const cut = () => { if (hit || ++n === at) { hit = true; throw new Error('cut off'); } };
      if (kind === 'engine') a.engine.hook = cut;
      else fs.renameSync = (...x) => { cut(); return rename(...x); };
      try { await a.open(); await a.w.sync(); } catch (_) {} finally { fs.renameSync = rename; }
      const where = kind + ' ' + at;
      untouched(a.w);
      a = await unlocked(dir);
      if (a.w.hasWallet && !a.w.scan) assert.strictEqual(JSON.parse(fs.readFileSync(a.w.walletFile, 'utf8')).h, TIP, where + ': marked as finished too early');
      await a.open();
      const b = await a.w.getBalances();
      assert.ok(b.scanning || b.total.ZPH === '2', where + ' shows ' + JSON.stringify(b));
      assert.strictEqual((await a.w.sync()).unfinished, false, where);
      assert.strictEqual((await a.w.getBalances()).total.ZPH, '2', where);
      untouched(a.w);
      assert.ok(at < 60);
    }
  }
});

test('upgrade: with the node offline, or itself still syncing, no balance is shown as final', async () => {
  const chain = { up: false, synced: false }, a = await unlocked(old(), chain);
  await a.open();
  await assert.rejects(a.w.sync(), /connection refused/);
  chain.up = true;
  const r = await a.w.sync();
  assert.deepStrictEqual([r.unfinished, r.daemonSynced], [true, false]);
  assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
  chain.synced = true;
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.deepStrictEqual(zph(a.events), ['2']);
});

test('a new import shows what was found so far, but is not called finished', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-up-')), a = start(dir);
  a.w.enrollSendPin({ pin: PIN });
  assert.strictEqual((await a.open()).scanning, false);
  let seen = null;
  a.engine.hook = async (m) => { if (m === 'sync' && a.engine.st.h > 2000 && !seen) { seen = 1; a.w.stopSyncing(); } };
  assert.strictEqual((await a.w.sync()).unfinished, true);
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '1');
  await assert.rejects(a.w.prepareTxs({ txConfigJson: '{}' }), /still being scanned/);
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.deepStrictEqual(zph(a.events), ['1', '2']);
});

test('rescan: set back, then the normal sync goes on; the last balance stays meanwhile, and a crash does not matter', async () => {
  const dir = old(), chain = { up: true, synced: true };
  let a = await unlocked(dir, chain);
  await a.open(); await a.w.sync();
  chain.up = false;
  await assert.rejects(a.w.rescanWallet({ height: 1200 }), /Not connected to a node\. Nothing was changed/);
  assert.strictEqual(a.w.scan, null);
  chain.up = true; chain.synced = false;
  await assert.rejects(a.w.rescanWallet({ height: 1200 }), /still syncing\. Nothing was changed/);
  chain.synced = true;
  assert.deepStrictEqual(await a.w.rescanWallet({ height: 1200 }), { ok: true, height: 1200 });
  assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
  a = await unlocked(dir, chain);
  await a.open('');
  assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
  assert.strictEqual((await a.w.rescanWallet({ height: 1e9 })).height, TIP, 'never past what was scanned');
});

test('rescan: a stop that came before the reset is not taken for one', async () => {
  const a = await unlocked(old());
  await a.open(); await a.w.sync();
  const call = a.engine.call;
  let tries = 0;
  a.engine.call = async function (m, p) { return m === 'rescan' && ++tries < 3 ? { height: TIP, daemonHeight: TIP, fetched: 0, cancelled: true, done: true } : call.call(this, m, p); };
  assert.strictEqual((await a.w.rescanWallet({ height: 1200 })).height, 1200);
  assert.strictEqual(tries, 3);
});

test('a file that got damaged is set aside and built again; one that is only busy is left alone', async () => {
  const dir = old();
  let a = await unlocked(dir);
  await a.open(); await a.w.sync(); await a.w.shutdown();
  fs.writeFileSync(a.w.walletFile, '');
  a = await unlocked(dir);
  assert.strictEqual((await a.open()).scanning, true);
  await a.w.sync();
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
  await a.w.shutdown();
  const b = await unlocked(dir), good = fs.readFileSync(b.w.walletFile);
  let tries = 0;
  b.engine.hook = (m) => { if (m === 'open' && ++tries < 3) throw err('wallet file: the wallet is open in another process', 10); };
  await b.open('');
  assert.strictEqual(tries, 3);
  assert.deepStrictEqual(fs.readFileSync(b.w.walletFile), good);
});

test('an engine that crashed is opened again and nothing is lost', async () => {
  const a = await unlocked(old());
  await a.open(); await a.w.sync();
  a.engine.st = null;
  a.engine.emit('exit', {});
  await assert.rejects(a.w.sync(), /No wallet/);
  await a.open('');
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
});

test('a connection left idle is replaced, and a slow node gets more time each try', async () => {
  const a = await unlocked(old());
  await a.open();
  const asked = [];
  let down = 3;
  a.engine.hook = (m, p) => { if (m === 'set_daemon') asked.push(p.timeout); if (m === 'sync' && down-- > 0) throw err('daemon: timed out', 11); };
  await a.w.sync();
  assert.deepStrictEqual(asked, [90, 180, 180]);
  await a.w.sync();
  assert.strictEqual(asked.length, 3, 'still fresh');
  a.w.nodeUsedAt -= 30_000;
  await a.w.sync();
  assert.deepStrictEqual(asked.slice(3), [60]);
  a.w.nodeUsedAt -= 30_000; a.w.gateway.getTorMode = () => 'all';
  await a.w.sync();
  assert.deepStrictEqual(asked.slice(4), [180], 'Tor is slower');
});

const DAYS = 86400;
const short = (tip) => ({ up: true, synced: true, tip, tipAge: 30 * DAYS });
const healthy = (chain) => Object.assign(chain, { tip: TIP, tipAge: 60 });

test('a node shorter than the start block never ends the scan, a healthy one does, also after a restart', async () => {
  for (const tip of [START - 1, 200]) {
    const dir = old(), chain = short(tip);
    let a = await unlocked(dir, chain);
    await a.open();
    const r = await a.w.sync();
    assert.deepStrictEqual([r.unfinished, r.daemonSynced], [true, false]);
    a = await unlocked(dir, chain);
    await a.open('');
    assert.strictEqual((await a.w.sync()).unfinished, true);
    assert.deepStrictEqual([await a.w.getBalances(), zph(a.events)], [{ scanning: true }, []]);
    healthy(chain);
    assert.strictEqual((await a.w.sync()).unfinished, false);
    assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
  }
});

test('a wallet made at the tip is ready at once, and one block behind it waits for that block only', async () => {
  const chain = healthy({ up: true, synced: true }), a = await unlocked(old(), chain);
  await a.open(SEED, TIP);
  assert.strictEqual((await a.w.sync()).unfinished, false);
  const b = await unlocked(old(), chain);
  await b.open(SEED, TIP + 1);
  assert.strictEqual((await b.w.sync()).unfinished, true);
  chain.tip = TIP + 1;
  assert.strictEqual((await b.w.sync()).unfinished, false);
});

test('a rescan is not finished by a node shorter than what was scanned before', async () => {
  const chain = healthy({ up: true, synced: true }), a = await unlocked(old(), chain);
  await a.open(); await a.w.sync();
  for (const height of [500, 1200, 3000]) {
    await a.w.rescanWallet({ height });
    assert.deepStrictEqual(a.w.scan, { hold: true, from: TIP });
    Object.assign(chain, short(4000));
    assert.strictEqual((await a.w.sync()).unfinished, true, 'from ' + height);
    assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
    healthy(chain);
    assert.strictEqual((await a.w.sync()).unfinished, false);
    assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
  }
});

test('a rescan on a short node keeps the start block as the least to reach', async () => {
  const chain = short(800), a = await unlocked(old(), chain);
  await a.open(); await a.w.sync();
  await a.w.rescanWallet({ height: 300 });
  assert.strictEqual(a.w.scan.from, START);
  assert.strictEqual((await a.w.sync()).unfinished, true);
  healthy(chain);
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
});

test('a start block that does not exist is named by a healthy node, and a rescan repairs it', async () => {
  const chain = healthy({ up: true, synced: true }), a = await unlocked(old(), chain);
  await a.open(SEED, 99_999_999);
  await assert.rejects(a.w.sync(), /start block of this wallet does not exist yet/);
  assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
  await a.w.rescanWallet({ height: START });
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
});

test('a scan mark without a start block, from an earlier build, still ends', async () => {
  for (const mark of ['{"hold":true}', '', 'null']) {
    const dir = old();
    let a = await unlocked(dir);
    await a.open();
    fs.writeFileSync(a.w.scanFile, mark);
    a = await unlocked(dir);
    await a.open('');
    assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
    assert.strictEqual((await a.w.sync()).unfinished, false);
    assert.strictEqual((await a.w.getBalances()).total.ZPH, '2');
  }
});
