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

const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-ks-'));
const PIN = '258147', NEW_PIN = '369258';

// A stand-in engine: the "keys file" is the password it was saved with, so opening with any other
// password fails, as the real core does.
class FakeEngine extends EventEmitter {
  constructor() { super(); this.passwords = []; this.wallet = null; }
  async call(m, p = {}) {
    if (m === 'selftest') return { ok: true };
    if (m === 'create') { const c = JSON.parse(p.config); this.passwords.push(c.password); this.wallet = { pw: c.password }; return {}; }
    if (m === 'open_data') {
      this.passwords.push(p.password);
      const saved = JSON.parse(Buffer.from(p.keys, 'base64').toString());
      if (saved.pw !== p.password) throw new Error('invalid password');
      this.wallet = { pw: p.password };
      return {};
    }
    if (m === 'get_data') {
      const blob = Buffer.from(JSON.stringify({ pw: p.password })).toString('base64');
      return { keys: blob, cache: blob };
    }
    if (m === 'info') return { address: 'ZEPHYR_ADDR', viewKey: 'VK', viewOnly: false };
    if (m === 'close') { this.wallet = null; return {}; }
    return { ok: true };
  }
}

function make(dir) {
  const sealer = new Sealer(path.join(dir, 'secure'), fakePlatform);
  const authStore = new SealedStore(sealer, 'auth');
  const vault = new SealedStore(sealer, 'vault');
  const web = new SealedStore(sealer, 'web');
  const engine = new FakeEngine();
  const w = new WalletPlugin({
    engine, gateway: { localBase: async () => '' }, tor: null, auth: new NativeAuth(authStore),
    vault, dataDir: dir, emit: () => {}, log: () => {}, sealer, page: web, stores: [authStore, vault, web],
  });
  return { w, engine, vault, sealer, web };
}

async function setUpWallet(dir) {
  const a = make(dir);
  assert.ok(a.w.enrollSendPin({ pin: PIN, oldPin: '' }).ok);
  await a.w.openWallet({ config: { mnemonic: 'seed words', restoreHeight: 1 } });
  await a.w.shutdown();
  return a;
}

test('keyring alone cannot open the spend wallet: the vault password is only stored wrapped', async () => {
  const dir = tmp();
  const first = await setUpWallet(dir);
  const pw = first.engine.passwords[0];
  const s = make(dir);
  assert.strictEqual(s.vault.get('wallet_password'), null);
  assert.ok(s.vault.get('wallet_password_wrapped'));
  for (const k of s.vault.keys()) assert.ok(!JSON.stringify(s.vault.get(k)).includes(pw), k);
  await assert.rejects(s.w.openWallet({ config: {} }), /locked/);
  assert.strictEqual(s.engine.passwords.length, 0);
});

test('the right PIN opens the same wallet; a wrong one does not', async () => {
  const dir = tmp();
  const first = await setUpWallet(dir);
  const s = make(dir);
  assert.strictEqual((await s.w.unlock({ pin: '111222' })).reason, 'wrong');
  assert.ok(!s.w.sessionReady);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  await s.w.openWallet({ config: {} });
  assert.strictEqual(s.engine.passwords[0], first.engine.passwords[0]);
});

test('native unlock limiter: counted before the check, locks at 5, wipes on the 10th miss', async () => {
  const dir = tmp();
  await setUpWallet(dir);
  const s = make(dir);
  for (let i = 1; i <= 4; i++) assert.strictEqual((await s.w.unlock({ pin: '000111' })).reason, 'wrong');
  const r5 = await s.w.unlock({ pin: '000111' });
  assert.strictEqual(r5.reason, 'locked');
  assert.ok(r5.retryMs > 0 && r5.retryMs <= 30_000);
  assert.strictEqual((await s.w.unlock({ pin: PIN })).reason, 'locked', 'even the right PIN waits');
  const s2 = make(dir);
  assert.strictEqual((await s2.w.unlock({ pin: PIN })).reason, 'locked');
  s2.w.guard.s.set('u_fails', 9); s2.w.guard.s.set('u_lock_until', 0);
  assert.strictEqual((await s2.w.unlock({ pin: '000111' })).reason, 'wiped');
  assert.ok(!fs.existsSync(path.join(dir, 'zephyr', 'keys.bin')));
  assert.strictEqual(make(dir).vault.get('wallet_password_wrapped'), null);
});

test('v1.0 wallet migrates: plain password is wrapped on the first PIN unlock', async () => {
  const dir = tmp();
  const v1 = make(dir);
  v1.vault.set('wallet_password', 'v1-password');
  v1.w.auth.enroll(PIN, '');
  await v1.w.openWallet({ config: { mnemonic: 'seed words' } });
  await v1.w.shutdown();
  const s = make(dir);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  assert.strictEqual(s.vault.get('wallet_password'), null);
  await s.w.openWallet({ config: {} });
  assert.strictEqual(s.engine.passwords[0], 'v1-password');
  const s2 = make(dir);
  assert.strictEqual((await s2.w.unlock({ pin: '999000' })).reason, 'wrong');
  assert.ok((await s2.w.unlock({ pin: PIN })).ok);
});

test('PIN change re-wraps: new PIN opens, old one no longer does', async () => {
  const dir = tmp();
  await setUpWallet(dir);
  const s = make(dir);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  assert.ok(s.w.enrollSendPin({ pin: NEW_PIN, oldPin: PIN }).ok);
  const s2 = make(dir);
  assert.strictEqual((await s2.w.unlock({ pin: PIN })).reason, 'wrong');
  assert.ok((await s2.w.unlock({ pin: NEW_PIN })).ok);
  await s2.w.openWallet({ config: {} });
});

test('lock keeps the wallet syncing but blocks sends and drops cached secrets', async () => {
  const dir = tmp();
  await setUpWallet(dir);
  const s = make(dir);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  await s.w.openWallet({ config: {} });
  s.web.set('zw_enc_mnemonic', 'blob');
  const key = s.sealer.key();
  await s.w.lock();
  assert.ok(!s.w.unlocked);
  assert.ok(key.equals(Buffer.alloc(32)), 'master key zeroed');
  assert.strictEqual(s.sealer._key, null);
  assert.strictEqual(s.vault._data, null);
  assert.strictEqual(s.web._data, null);
  assert.ok((await s.w.sync()).ok, 'sync still runs while locked');
  await assert.rejects(s.w.prepareTxs({}), /locked/);
  assert.strictEqual(s.w.authorizeSend({ pin: PIN }).reason, 'locked-app');
});

test('session password is zeroed on quit and on wipe', async () => {
  const dir = tmp();
  await setUpWallet(dir);
  const s = make(dir);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  let buf = s.w.sessionPw;
  await s.w.shutdown();
  assert.ok(buf.every((b) => b === 0));
  assert.strictEqual(s.w.sessionPw, null);
  const s2 = make(dir);
  assert.ok((await s2.w.unlock({ pin: PIN })).ok);
  buf = s2.w.sessionPw;
  await s2.w.wipe();
  assert.ok(buf.every((b) => b === 0));
  assert.strictEqual(s2.w.sessionPw, null);
});

test('enrollSendPin is no PIN oracle: refused on a locked wrapped wallet, never opens the key', async () => {
  const dir = tmp();
  await setUpWallet(dir);
  const s = make(dir);
  for (let i = 0; i < 12; i++) assert.strictEqual(s.w.enrollSendPin({ pin: NEW_PIN, oldPin: '1000' + (10 + i) }).reason, 'locked');
  const right = s.w.enrollSendPin({ pin: NEW_PIN, oldPin: PIN });
  assert.strictEqual(right.reason, 'locked', 'the right old PIN gets the same answer');
  assert.strictEqual(s.w.sessionPw, null);
  await assert.rejects(s.w.openWallet({ config: {} }), /locked/);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  await s.w.lock();
  assert.strictEqual(s.w.enrollSendPin({ pin: NEW_PIN, oldPin: PIN }).reason, 'locked');
  const s2 = make(dir);
  assert.ok((await s2.w.unlock({ pin: PIN })).ok, 'still wrapped under the original PIN');
});

test('PIN change with a wrong old PIN fails and leaves the wallet on the old PIN', async () => {
  const dir = tmp();
  await setUpWallet(dir);
  const s = make(dir);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
  assert.strictEqual(s.w.enrollSendPin({ pin: NEW_PIN, oldPin: '147036' }).ok, false);
  const s2 = make(dir);
  assert.strictEqual((await s2.w.unlock({ pin: NEW_PIN })).reason, 'wrong');
  assert.ok((await s2.w.unlock({ pin: PIN })).ok);
});

test('native enroll refuses a weak new PIN (it would also guard the wallet file)', async () => {
  const dir = tmp();
  const a = make(dir);
  for (const weak of ['111111', '123456', '121212']) assert.strictEqual(a.w.enrollSendPin({ pin: weak, oldPin: '' }).reason, 'weak', weak);
  assert.strictEqual(a.vault.get('wallet_password_wrapped'), null);
  assert.ok(a.w.enrollSendPin({ pin: PIN, oldPin: '' }).ok);
  assert.strictEqual(a.w.enrollSendPin({ pin: '987654', oldPin: PIN }).reason, 'weak', 'nor on a PIN change');
  const s = make(dir);
  assert.ok((await s.w.unlock({ pin: PIN })).ok);
});

function busy(engine, method) {
  const call = engine.call;
  let release;
  const held = new Promise((r) => { release = r; });
  engine.call = async function (m, p) { if (m === method) await held; return call.call(this, m, p); };
  return release;
}

test('rebuilding the stored wallet keeps the PIN and the page\'s secrets', async () => {
  const { w, web } = await setUpWallet(tmp());
  web.set('zw_enc_mnemonic', 'blob');
  await w.unlock({ pin: PIN });
  await w.clearCache();
  assert.ok(!w.hasWallet && w.wrapped && w.unlocked);
  assert.strictEqual(web.get('zw_enc_mnemonic'), 'blob');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(main, /case 'clearWalletCache': await ctx\.wallet\.clearCache\(\)/);
});

test('a wipe that waits for the engine does not touch the wallet made meanwhile', async () => {
  const { w, engine } = await setUpWallet(tmp());
  await w.unlock({ pin: PIN });
  await w.openWallet({ config: { mnemonic: 'seed words' } });
  const release = busy(engine, 'close');
  const wiped = w.wipe();
  assert.ok(!w.wrapped, 'the old key goes at once');
  assert.ok(w.enrollSendPin({ pin: NEW_PIN }).ok);
  release();
  await wiped;
  assert.ok(w.wrapped && w.unlocked);
  assert.ok((await w.unlock({ pin: NEW_PIN })).ok);
});

test('a sync that was still waiting does not start after a stop', async () => {
  const { w, engine } = await setUpWallet(tmp());
  await w.unlock({ pin: PIN });
  await w.openWallet({ config: { mnemonic: 'seed words' } });
  const release = busy(engine, 'balances');
  w.getBalances();
  const s = w.sync();
  const closed = w.closeWallet();
  engine.call = ((call) => function (m, p) { assert.notStrictEqual(m, 'sync'); return call.call(this, m, p); })(engine.call);
  release();
  assert.deepStrictEqual(await s, { ok: true });
  await closed;
});

test('an engine crash while opening keeps the wallet files; a second one rebuilds them', async () => {
  const { w, engine } = await setUpWallet(tmp());
  await w.unlock({ pin: PIN });
  const call = engine.call;
  engine.call = async function (m, p) { if (m === 'open_data') throw new Error('Wallet engine stopped'); return call.call(this, m, p); };
  const open = () => w.openWallet({ config: { mnemonic: 'seed words' } });
  await assert.rejects(open(), /stopped/);
  assert.ok(w.hasWallet);
  await open();
  assert.ok(w.hasWallet);
});

test('a PIN change cut short goes back to the old PIN everywhere', async () => {
  const dir = tmp();
  const { w, web } = await setUpWallet(dir);
  await w.unlock({ pin: PIN });
  web.update({ zw_pin_hash: 'old', zw_enc_mnemonic: 'old' });
  w.holdSecrets('pin');
  web.update({ zw_pin_hash: 'new', zw_enc_mnemonic: 'new', zw_pin_mode: 'pin8' });
  assert.ok(w.auth.enroll(NEW_PIN, PIN).ok);   // killed before the wallet key was wrapped again

  const b = make(dir);
  b.w.restoreHeld();
  assert.deepStrictEqual(['zw_pin_hash', 'zw_enc_mnemonic', 'zw_pin_mode'].map((k) => b.web.get(k)), ['old', 'old', 'pin']);
  assert.ok((await b.w.unlock({ pin: PIN })).ok);
  assert.ok(b.w.authorizeSend({ pin: PIN }).ok);

  b.w.holdSecrets('pin');
  b.web.set('zw_pin_hash', 'new');
  assert.ok(b.w.enrollSendPin({ pin: NEW_PIN, oldPin: PIN }).ok);
  const c = make(dir);
  c.w.restoreHeld();
  assert.strictEqual(c.web.get('zw_pin_hash'), 'new', 'a finished change is kept');
  assert.ok((await c.w.unlock({ pin: NEW_PIN })).ok);
});

test('a write that fails keeps the old file, the old values and no temporary file', () => {
  const dir = tmp();
  const { vault } = make(dir);
  vault.set('a', 1);
  const fsync = fs.fsyncSync;
  fs.fsyncSync = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  try { assert.throws(() => vault.set('a', 2), /full/); } finally { fs.fsyncSync = fsync; }
  assert.strictEqual(vault.get('a'), 1);
  assert.strictEqual(make(dir).vault.get('a'), 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'secure')).filter((f) => f.endsWith('.tmp')), []);
});

test('a PIN change that fails at any write leaves one PIN that unlocks and sends', async () => {
  const PAGE = { [PIN]: 'old', [NEW_PIN]: 'new' };
  const real = fs.renameSync;
  for (const crash of [true, false]) {
    for (let failAt = 1; ; failAt++) {
      const dir = tmp();
      const { w, web } = await setUpWallet(dir);
      const save = (pin) => { for (const k of ['zw_enc_mnemonic', 'zw_enc_viewkey', 'zw_pin_hash']) web.set(k, PAGE[pin]); };
      save(PIN);
      await w.unlock({ pin: PIN });
      let writes = 0, failed = false, changed = false;
      fs.renameSync = (...a) => { if (++writes === failAt || (crash && failed)) { failed = true; throw new Error('disk'); } return real(...a); };
      try {
        w.holdSecrets('pin');
        save(NEW_PIN);
        changed = w.enrollSendPin({ pin: NEW_PIN, oldPin: PIN }).ok;
      } catch (_) { if (!crash) save(PIN); } finally { fs.renameSync = real; }
      const where = (crash ? 'crash' : 'error') + ' at write ' + failAt;
      const check = async (s) => {
        const good = PAGE[PIN] === s.web.get('zw_pin_hash') ? PIN : NEW_PIN;
        assert.strictEqual(s.web.get('zw_enc_mnemonic'), PAGE[good], where);
        assert.strictEqual((await s.w.unlock({ pin: good === PIN ? NEW_PIN : PIN })).ok, false, where);
        assert.ok((await s.w.unlock({ pin: good })).ok, where);
        assert.ok(s.w.authorizeSend({ pin: good }).ok, where);
      };
      if (!crash) {
        assert.ok(w.authorizeSend({ pin: changed ? NEW_PIN : PIN }).ok, where + ', without a restart');
        await check({ w, web });
      }
      const b = make(dir);
      b.w.restoreHeld();
      await check(b);
      if (!failed) break;
    }
  }
});

test('deleting removes copies left by a crash; a failed rebuild keeps the wallet', async () => {
  const dir = tmp();
  const { w, vault } = await setUpWallet(dir);
  await w.unlock({ pin: PIN });
  await assert.rejects(w.openWallet({ config: { primaryAddress: 'x' }, expectAddress: 'other' }), /No wallet keys/);
  assert.ok(w.hasWallet);
  const left = [path.join(dir, 'zephyr', 'keys.bin.0a1b.tmp'), path.join(dir, 'zephyr', 'cache.bin.0a1b.tmp'), vault.file + '.0a1b.tmp'];
  for (const f of left) fs.writeFileSync(f, 'x');
  await w.wipe();
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'zephyr')), []);
  for (const f of left) assert.ok(!fs.existsSync(f), f);
});

test('a wallet the engine would refuse to open again is not saved over the good copy', async () => {
  const cpp = fs.readFileSync(path.join(__dirname, '..', '..', 'engine', 'aeolus_engine_main.cpp'), 'utf8');
  assert.match(cpp, /kMaxKeysB64 = 1u << 20;/);
  assert.match(cpp, /kMaxCacheB64 = 62u << 20;/);
  const { w, engine } = await setUpWallet(tmp());
  await w.unlock({ pin: PIN });
  await w.openWallet({ config: { mnemonic: 'seed words' } });
  const good = fs.readFileSync(w.cacheFile);
  const call = engine.call;
  engine.call = async function (m, p) { return m === 'get_data' ? { keys: 'AAAA', cache: 'A'.repeat((62 << 20) + 4) } : call.call(this, m, p); };
  await w.closeWallet();
  assert.deepStrictEqual(fs.readFileSync(w.cacheFile), good);
});

test('writeAtomic writes everything when the system writes in small pieces', () => {
  const { writeAtomic } = require('../src/core/sealed');
  const file = path.join(tmp(), 'x'), data = Buffer.from('a longer text');
  const write = fs.writeSync;
  fs.writeSync = (fd, b, off = 0, len = b.length - off, pos = null) => write(fd, b, off, Math.min(3, len), pos);
  try { writeAtomic(file, data); } finally { fs.writeSync = write; }
  assert.deepStrictEqual(fs.readFileSync(file), data);
});

test('a key file the Keychain can no longer open is reported, and a reset makes storage usable again', () => {
  const dir = tmp();
  let lost = false, backend = 'keychain';
  const platform = {
    secureBackend: () => backend, seal: fakePlatform.seal,
    unseal: (b) => { if (lost) throw new Error('decrypt failed'); return fakePlatform.unseal(b); },
  };
  const first = new Sealer(dir, platform);
  assert.equal(first.unreadable, false);
  new SealedStore(first, 'web').set('a', '1');
  const s = new Sealer(dir, platform), web = new SealedStore(s, 'web');
  assert.equal(s.unreadable, false);
  lost = true;
  assert.equal(s.unreadable, true);
  backend = 'weak';
  assert.equal(s.unreadable, false);   // the Keychain itself is unavailable: nothing is known to be lost
  backend = 'keychain';
  web.clear(); s.reset(); lost = false;
  web.set('b', '2');
  assert.equal(web.get('b'), '2');
  assert.equal(web.get('a'), null);
});

// Like the real core: a stop is forgotten until the scan has started reading blocks.
function slowScan(engine, method, connectMs, scanMs) {
  const call = engine.call;
  let running = false, end = null;
  engine.scans = 0;
  engine.call = async function (m, p) {
    if (m === 'stop_syncing') { if (running) end(); return {}; }
    if (m !== method) return call.call(this, m, p);
    engine.scans++;
    await new Promise((r) => setTimeout(r, connectMs));
    return new Promise((resolve) => {
      let t = null;
      end = () => { clearTimeout(t); running = false; resolve({ fetched: 5, height: 10 }); };
      running = true;
      t = setTimeout(end, scanMs);
    });
  };
}

test('a stop sent while the engine is still connecting ends the sync and the rescan', async () => {
  for (const [method, run] of [['sync', (w) => w.sync()], ['rescan', (w) => w.rescanWallet({ height: 1 })]]) {
    const { w, engine } = await setUpWallet(tmp());
    await w.unlock({ pin: PIN });
    await w.openWallet({ config: { mnemonic: 'seed words' } });
    slowScan(engine, method, 60, 3000);
    w.stopRepeat = 20;
    const start = Date.now(), done = run(w);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(engine.scans, 1);
    await w.stopSyncing();
    await done;
    assert.ok(Date.now() - start < 1500, method + ' went on after the stop');
  }
});

test('a long sync is saved while it runs, not only at the end', async () => {
  const { w, engine } = await setUpWallet(tmp());
  await w.unlock({ pin: PIN });
  await w.openWallet({ config: { mnemonic: 'seed words' } });
  slowScan(engine, 'sync', 1, 1000);
  w.stopRepeat = 20; w.saveEvery = 100;
  let saves = 0;
  const persist = w._persist;
  w._persist = function () { saves++; return persist.call(this); };
  const done = w.sync();
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(saves >= 2, 'saved ' + saves + ' times');
  await w.stopSyncing();
  assert.strictEqual((await done).ok, true);
  const scans = engine.scans;
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(engine.scans, scans, 'a stop ends it for good');
});
