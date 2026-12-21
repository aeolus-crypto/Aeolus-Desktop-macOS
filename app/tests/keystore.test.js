'use strict';
// Key storage and unlock PIN (audit: "Key storage at rest", "PIN, passphrase and lockout",
// "Memory handling of secrets"). Every test here fails on 42ff619 and passes with the fix.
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
    engine, gateway: { localBase: async () => '' }, tor: null, auth: new NativeAuth(authStore, () => false),
    vault, dataDir: dir, emit: () => {}, log: () => {}, onPayment: () => {}, sealer, stores: [authStore, vault, web],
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
  // every file on disk, decrypted with the keyring key, does not contain the password
  const s = make(dir);
  assert.strictEqual(s.vault.get('wallet_password'), null);
  assert.ok(s.vault.get('wallet_password_wrapped'));
  for (const k of s.vault.keys()) assert.ok(!JSON.stringify(s.vault.get(k)).includes(pw), k);
  // and a fresh run without the PIN can't open it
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
  assert.ok(r5.retryMs >= 29_000);
  assert.strictEqual((await s.w.unlock({ pin: PIN })).reason, 'locked', 'even the right PIN waits');
  const s2 = make(dir);
  assert.strictEqual((await s2.w.unlock({ pin: PIN })).reason, 'locked');
  // jump past the lockouts to the 10th try
  s2.w.guard.s.set('u_fails', 9); s2.w.guard.s.set('u_lock_until', 0);
  assert.strictEqual((await s2.w.unlock({ pin: '000111' })).reason, 'wiped');
  assert.ok(!fs.existsSync(path.join(dir, 'zephyr', 'keys.bin')));
  assert.strictEqual(make(dir).vault.get('wallet_password_wrapped'), null);
});

test('v1.0 wallet migrates: plain password is wrapped on the first PIN unlock', async () => {
  const dir = tmp();
  const v1 = make(dir);
  v1.vault.set('wallet_password', 'v1-password');
  v1.w.auth.enroll(PIN, '');   // v1.0 enrolled the send PIN on first unlock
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
  assert.ok(s.w.bioUnlock(), 'fingerprint may unlock after a PIN this run');
  const fresh = make(dir);
  assert.ok(!fresh.w.bioUnlock(), 'but not before the first PIN of a run');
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
  // after lock (not just a fresh run) it is refused too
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
