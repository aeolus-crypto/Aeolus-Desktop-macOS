'use strict';
// The ZephyrWallet plugin for the desktop shell: the same methods, results and "wallet" events as
// the iOS (ZephyrWalletPlugin.swift) and Android plugins, so index.html and zephyr-native.js run
// unchanged. Wallet work runs on the aeolus-engine helper; this file holds the rules around it:
//
//  - every wallet call is serialized (one queue), stopSyncing is not (it must reach a running sync);
//  - the wallet lives as keys.bin + cache.bin (encrypted by the core with the vault password); the
//    vault password is 32 random bytes, stored only WRAPPED with the user's PIN/passphrase
//    (core/vaultkey.js) inside the sealed 'vault' store, so the keyring alone can't open the spend
//    key. After the first PIN unlock of an app run it stays in memory (one Buffer) until quit or
//    wipe, so the open wallet keeps syncing and saving while the app is locked. Before the first PIN
//    of a run nothing can open the wallet, so background sync starts after that first PIN;
//  - unlock() has its own native limiter (core/vaultkey.js UnlockGuard) the page can't reset;
//  - two-step send: prepareTxs builds and signs without broadcasting; relayPrepared needs the
//    review's token, < 180 s, and a native authorization (core/auth.js) that it uses up;
//  - every node connection goes through the encrypted gateway (core/gateway.js).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The page's send config must be a JSON object of at most 64 KiB before it goes to the engine.
const txConfigShape = (j) => {
  if (typeof j !== 'string' || Buffer.byteLength(j) > 64 * 1024) return false;
  try { const v = JSON.parse(j); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch (_) { return false; }
};
const { writeAtomic } = require('../core/sealed');
const nodes = require('../core/nodes');
const vaultkey = require('../core/vaultkey');

const V2 = new Set(['ZPH', 'ZSD', 'ZRS', 'ZYS']);
const PREPARED_TTL = 180_000;

class WalletPlugin {
  constructor({ engine, gateway, tor, auth, vault, dataDir, emit, log, onPayment, sealer = null, stores = [], onWipe = null }) {
    this.engine = engine;
    this.gateway = gateway;
    this.tor = tor;
    this.auth = auth;
    this.vault = vault;
    this.dir = path.join(dataDir, 'zephyr');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.emit = emit;
    this.log = log;
    this.onPayment = onPayment;
    this.q = Promise.resolve();
    this.open = false;
    this.prepared = null;
    this.selfTestPassed = false;
    this.stopRequested = false;
    this.wiped = false;
    this.lastProgress = 0;
    this.ownTx = new Set();
    this.nodeUrl = '';
    this.sealer = sealer;       // for lock(): drop the master key
    this.stores = stores;       // for lock(): every SealedStore whose cache to drop
    this.onWipe = onWipe;       // () => Promise: full wipe (wallet + page secrets), for the 10th wrong PIN
    this.guard = new vaultkey.UnlockGuard(auth.s);
    this.sessionPw = null;      // Buffer: the unwrapped vault password, from first PIN unlock to quit
    this._unlocked = false;     // the app is unlocked right now (main-side truth)
    this.pinThisRun = false;    // the PIN was entered at least once since the app started

    engine.on('wallet', (e) => this._event(e));
    engine.on('exit', () => { this.open = false; this.prepared = null; });
  }

  _serial(fn) {
    const run = this.q.then(fn, fn);
    this.q = run.catch(() => {});
    return run;
  }

  get keysFile() { return path.join(this.dir, 'keys.bin'); }
  get cacheFile() { return path.join(this.dir, 'cache.bin'); }
  get hasWallet() { return fs.existsSync(this.keysFile) && fs.existsSync(this.cacheFile); }

  get unlocked() { return this._unlocked; }
  get sessionReady() { return this.pinThisRun && !!this.sessionPw; }
  get wrapped() { return !!this.vault.get('wallet_password_wrapped'); }

  /**
   * The wallet-file password. A wrapped wallet needs a PIN unlock first in this app run.
   * A v1.0 wallet (plain 'wallet_password') still opens until its first PIN unlock wraps it.
   * A brand-new wallet gets a fresh password, kept in memory until enrollSendPin() wraps it.
   */
  _vaultPassword() {
    if (this.sessionPw) return this.sessionPw.toString('utf8');
    if (this.wrapped) throw new Error('Wallet is locked — enter your PIN');
    const legacy = this.vault.get('wallet_password');
    this.sessionPw = Buffer.from(legacy || crypto.randomBytes(32).toString('base64').replace(/=+$/, ''), 'utf8');
    return this.sessionPw.toString('utf8');
  }

  _setSession(pwBuf) {
    if (this.sessionPw && this.sessionPw !== pwBuf) this.sessionPw.fill(0);
    this.sessionPw = pwBuf;
  }

  _dropSession() {
    if (this.sessionPw) this.sessionPw.fill(0);
    this.sessionPw = null;
    this._unlocked = false;
    this.pinThisRun = false;
  }

  /** Stores the wallet password wrapped under secret and deletes any plain copy. */
  _wrapWith(secret) {
    if (!this.sessionPw) this._vaultPassword();
    this.vault.set('wallet_password_wrapped', vaultkey.wrap(secret, this.sessionPw));
    if (this.vault.has('wallet_password')) this.vault.remove('wallet_password');
  }

  _wipeFiles() {
    for (const f of [this.keysFile, this.cacheFile]) {
      try {
        if (fs.existsSync(f)) { fs.writeFileSync(f, crypto.randomBytes(fs.statSync(f).size)); fs.rmSync(f, { force: true }); }
      } catch (_) {}
    }
  }

  async _persist() {
    if (!this.open || this.wiped) return;
    const d = await this.engine.call('get_data', { password: this._vaultPassword() });
    writeAtomic(this.cacheFile, Buffer.from(d.cache, 'base64'));
    writeAtomic(this.keysFile, Buffer.from(d.keys, 'base64'));
  }

  async _connect(url) {
    if (!url) { await this.engine.call('set_daemon', { uri: '' }); return; }
    const local = await this.gateway.localBase(url);
    this.nodeUrl = url;
    await this.engine.call('set_daemon', { uri: local });
  }

  async _selfTest() {
    if (this.selfTestPassed) return;
    const r = await this.engine.call('selftest');
    if (!r || r.ok !== true) throw new Error('Wallet engine self-test failed on this computer');
    this.selfTestPassed = true;
  }

  async _clearPrepared() {
    this.prepared = null;
    if (this.open) { try { await this.engine.call('discard_prepared'); } catch (_) {} }
  }

  _event(e) {
    if (!e || !e.type) return;
    if (e.type === 'progress') {
      const now = Date.now();
      if (now - this.lastProgress < 500 && e.height < e.endHeight) return;
      this.lastProgress = now;
    }
    if (e.type === 'balancesChanged' && !V2.has(e.a3)) return;
    if (e.type === 'outputReceived' && e.txid && !this.ownTx.has(e.txid)) this.onPayment(e);
    this.emit(e);
  }

  warmUp() { return this._serial(async () => { await this._selfTest(); return { ready: true }; }); }

  openWallet({ config, expectAddress = '' }) {
    return this._serial(async () => {
      await this._selfTest();
      if (!config) throw new Error('No wallet config');
      const password = this._vaultPassword();   // throws while a wrapped wallet has had no PIN this run
      await this._closeNow();
      this.wiped = false;
      const uri = (config.server && config.server.uri) || this.nodeUrl || 'https://node.lateo.dev:443';   // never open without a node
      const mnemonic = String(config.mnemonic || '').trim();
      const wantSpend = !!mnemonic;
      const restoreHeight = Math.max(0, Number(config.restoreHeight) || 0);
      let opened = false;

      if (this.hasWallet) {
        try {
          await this.engine.call('open_data', {
            password,
            keys: fs.readFileSync(this.keysFile).toString('base64'),
            cache: fs.readFileSync(this.cacheFile).toString('base64'),
          });
          this.open = true;
          const info = await this.engine.call('info');
          const other = expectAddress && expectAddress !== info.address;
          if (other || (wantSpend && info.viewOnly)) {
            await this.engine.call('close'); this.open = false; this._wipeFiles();
          } else opened = true;
        } catch (_) {
          try { await this.engine.call('close'); } catch (__) {}
          this.open = false;
          this._wipeFiles();
        }
      }

      // 2) cold start from the seed (or view key), scanning from the birthday
      if (!opened) {
        const c = { password, networkType: 0, restoreHeight };
        if (wantSpend) c.mnemonic = mnemonic;
        else {
          if (!config.primaryAddress || !config.privateViewKey) throw new Error('No wallet keys');
          c.primaryAddress = config.primaryAddress;
          c.privateViewKey = config.privateViewKey;
        }
        await this.engine.call('create', { config: JSON.stringify(c) });
        this.open = true;
        await this._persist();
      }
      try { await this._connect(uri); } catch (e) { await this._closeNow(); throw e; }
      this.lastProgress = 0;
      const info = await this.engine.call('info');
      return { address: info.address || '', viewKey: info.viewKey || '', viewOnly: !!info.viewOnly };
    });
  }

  setDaemon({ url = '' }) {
    return this._serial(async () => { if (this.open && url) await this._connect(url); return { ok: true }; });
  }

  setListener() { return { ok: true }; }

  sync() {
    return this._serial(async () => {
      this.stopRequested = false;
      try {
        if (!this.open) throw new Error('No wallet');
        let r;
        try { r = await this.engine.call('sync'); }
        catch (e) {
          // The local gateway port can change (Tor mode switch, gateway restart): point the engine at
          // the current one and try once more, so the user never has to reconnect by hand.
          if (!/not connected|no connection/i.test(String(e && e.message))) throw e;
          await this._connect(this.nodeUrl || 'https://node.lateo.dev:443');
          r = await this.engine.call('sync');
        }
        if (r.fetched > 0) await this._persist();
        delete r.receivedMoney;
        r.ok = true;
        return r;
      } catch (e) {
        if (this.stopRequested || this.wiped) return this.stopRequested ? { ok: true } : { ok: true, cancelled: true };
        throw e;
      }
    });
  }

  async stopSyncing() {
    this.stopRequested = true;
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    return { ok: true };
  }

  async _keys(phrase) {
    if (phrase !== undefined && !String(phrase).trim()) throw new Error('Enter your seed phrase');
    return this.engine.call('keys', phrase === undefined ? {} : { phrase: String(phrase).trim() });
  }
  createKeys() { return this._keys(undefined); }
  restoreKeys({ phrase = '' }) { return this._keys(phrase); }

  createSubaddress({ label = '', minCount = 0 }) {
    return this._serial(async () => {
      if (!this.open) throw new Error('No wallet');
      const r = await this.engine.call('create_subaddress', { label, minCount });
      await this._persist();
      r.ok = true;
      return r;
    });
  }

  async getPrices({ nodeUrl = '' }) {
    if (!nodeUrl) throw new Error('No node');
    const onion = nodes.check(nodeUrl).onion;
    const base = nodeUrl.replace(/\/+$/, '');
    const r = await this.gateway.post(base + '/json_rpc', { jsonrpc: '2.0', id: '0', method: 'get_last_block_header' }, onion ? 45_000 : 12_000);
    const o = JSON.parse(r.body);
    const pr = o && o.result && o.result.block_header && o.result.block_header.pricing_record;
    if (!pr) throw new Error('The block header has no pricing record');
    const rate = (k) => { if (typeof pr[k] !== 'number') throw new Error('The pricing record has no ' + k); return pr[k] / 1e12; };
    const spot = rate('spot'), stable = rate('stable'), reserve = rate('reserve'), y = rate('yield_price');
    return { ok: true, ZPH: spot, ZSD: stable * spot, ZRS: reserve * spot, ZYS: y * stable * spot };
  }

  _query(m) { return this._serial(async () => { if (!this.open) throw new Error('No wallet'); return this.engine.call(m); }); }
  async getTxHistory() { const r = await this._query('tx_history'); try { process.stdout.write('[engine] history rows ' + ((r && (r.txs || r.transactions || r).length) || 0) + '\n'); } catch (_) {} return r; }
  getBalances() { return this._query('balances'); }
  getReserveInfo() { return this._query('reserve_info'); }

  async validateAddress({ address = '' }) {
    const r = await this.engine.call('validate_address', { address: String(address) });
    return r.valid ? { valid: true } : { valid: false, reason: r.reason || 'invalid address' };
  }

  /**
   * The unlock PIN, checked in the main process. Counted before the check; the 10th miss wipes.
   * A right PIN opens the wrapped wallet password for this app run. Result: { ok:true } or
   * { ok:false, reason:'wrong'|'locked'|'wiped', retryMs?, left? }.
   */
  async unlock({ pin = '' }) {
    const secret = String(pin);
    const l = this.guard.lockedFor();
    if (l) return { ok: false, reason: 'locked', retryMs: l, left: vaultkey.WIPE_AT - this.guard.fails };
    this.guard.begin();
    let ok = false;
    const rec = this.vault.get('wallet_password_wrapped');
    if (rec) {
      const pw = vaultkey.unwrap(secret, rec);
      if (pw) { this._setSession(pw); ok = true; }
    } else if (this.auth.enrolled) {
      // v1.0 wallet: the send-PIN verifier vouches for the secret; wrap the password now.
      ok = this.auth.verify(secret);
      if (ok) this._wrapWith(secret);
    } else {
      // Nothing native to check against (wallet older than the send PIN): the page checks it and
      // enrollSendPin() wraps the password right after. Not counted as a success here.
      return { ok: true, unverified: true };
    }
    if (ok) {
      this.guard.clear();
      this._unlocked = true;
      this.pinThisRun = true;
      return { ok: true };
    }
    const r = this.guard.failed();
    if (r.reason === 'wiped') {
      this.log('unlock: too many wrong PINs, wiping');
      if (this.onWipe) await this.onWipe(); else await this.wipe();
    }
    return r;
  }

  /** Fingerprint unlock: allowed only after the PIN was entered once in this app run. */
  bioUnlock() {
    if (!this.sessionReady) return false;
    this._unlocked = true;
    return true;
  }

  /**
   * Locks: no sends, drops every cached secret the main process can re-read from disk.
   * The open wallet and the session password stay, so syncing (and saving) continues.
   */
  async lock() {
    this._unlocked = false;
    this.auth.disarm();
    if (this.prepared) {
      this.prepared = null;   // a prepared send can't be relayed any more; drop the engine's copy too
      if (this.open) this.engine.call('discard_prepared').catch(() => {});
    }
    for (const s of this.stores) { try { s.forget(); } catch (_) {} }
    if (this.sealer) this.sealer.forgetKey();
    return { ok: true };
  }

  isUnlocked() { return { unlocked: this._unlocked, sessionReady: this.sessionReady }; }

  // native send authorization (the same secret also wraps the wallet password)
  enrollSendPin({ pin = '', oldPin = '' }) {
    const secret = String(pin), old = String(oldPin);
    // A wrapped wallet is re-wrapped only while unlocked (after unlock() passed its limiter), so
    // this call can never be used to test PINs or to open the wallet key. The old PIN is still
    // checked by auth.enroll(), under the send limiter.
    if (this.wrapped && !(this._unlocked && this.sessionPw)) return { ok: false, reason: 'locked' };
    const r = this.auth.enroll(secret, old);
    if (r && r.ok) {
      this._wrapWith(secret);
      this.guard.clear();
      this._unlocked = true;
      this.pinThisRun = true;
    }
    return r;
  }

  authorizeSend({ pin = '', bio = false }) {
    if (!this._unlocked) return { ok: false, reason: 'locked-app' };
    return bio ? this.auth.authorizeBio() : this.auth.authorize(String(pin));
  }

  prepareTxs({ txConfigJson = '{}', nodeUrl = '', sweep = false }) {
    this.auth.disarm();
    if (!txConfigShape(txConfigJson)) return Promise.reject(new Error('Bad transaction config'));
    if (!this._unlocked) return Promise.reject(new Error('Wallet is locked — enter your PIN'));
    return this._serial(async () => {
      await this._clearPrepared();
      try {
        if (!this.open) throw new Error('No wallet');
        if (nodeUrl) await this._connect(nodeUrl);
        const r = await this.engine.call('prepare_txs', { json: String(txConfigJson), sweep: sweep ? 1 : 0 });
        const token = crypto.randomBytes(16).toString('hex');
        this.prepared = { token, at: Date.now() };
        r.token = token;
        r.ttlMs = PREPARED_TTL;
        return r;
      } catch (e) {
        await this._clearPrepared();
        throw e;
      }
    });
  }

  relayPrepared({ token = '', nodeUrl = '' }) {
    if (!this._unlocked) { this.auth.disarm(); return Promise.reject(new Error('Wallet is locked — enter your PIN')); }
    if (!this.auth.consume()) return Promise.reject(new Error('Send not authorized — enter your PIN again'));
    return this._serial(async () => {
      if (!this.open) throw new Error('No wallet');
      const p = this.prepared;
      const same = p && token && p.token.length === token.length && crypto.timingSafeEqual(Buffer.from(p.token), Buffer.from(token));
      if (!same) throw new Error('This send is no longer ready — review it again');
      if (Date.now() - p.at > PREPARED_TTL) { await this._clearPrepared(); throw new Error('This send expired — review it again'); }
      this.prepared = null;
      if (nodeUrl) {
        try { await this._connect(nodeUrl); } catch (e) { await this.engine.call('discard_prepared'); throw e; }
      }
      const r = await this.engine.call('relay_prepared');
      (r.txs || []).forEach((t) => t.hash && this.ownTx.add(t.hash));
      try { await this._persist(); } catch (_) {}
      return r;
    });
  }

  discardPrepared() {
    this.auth.disarm();
    return this._serial(async () => { await this._clearPrepared(); return { ok: true }; });
  }

  async rescanWallet({ height = 0 }) {
    let h = Number(height);
    h = Number.isFinite(h) && h > 0 ? Math.min(Math.floor(h), 1e15) : 0;
    this.stopRequested = true;
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    return this._serial(async () => {
      if (!this.open) throw new Error('No wallet');
      await this._clearPrepared();
      this.auth.disarm();
      this.stopRequested = false;
      try { await this._connect(this.nodeUrl || 'https://node.lateo.dev:443'); } catch (_) {}
      process.stdout.write('[engine] rescan start at ' + h + '\n'); const t0 = Date.now();
      let r;
      try { r = await this.engine.call('rescan', { height: h }); }
      catch (e) { process.stdout.write('[engine] rescan error: ' + (e && e.message) + '\n'); throw e; }
      process.stdout.write('[engine] rescan done, height ' + (r && r.height) + ' in ' + Math.round((Date.now() - t0) / 1000) + 's\n');
      try { await this._persist(); } catch (_) {}
      r.ok = true;
      return r;
    });
  }

  async _closeNow() {
    this.prepared = null;
    if (!this.open) return;
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    if (!this.wiped) { try { await this._persist(); } catch (_) {} }
    try { await this.engine.call('close'); } catch (_) {}
    this.open = false;
  }

  async closeWallet() {
    this.stopRequested = true;
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    return this._serial(async () => { await this._closeNow(); return { ok: true }; });
  }

  /** Deletes the stored wallet and closes the open one WITHOUT saving it. */
  async wipe() {
    this.auth.clear();
    this.wiped = true;
    this.stopRequested = true;
    this._wipeFiles();
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    await this._serial(async () => {
      this.prepared = null;
      if (this.open) { try { await this.engine.call('close'); } catch (_) {} this.open = false; }
      this._wipeFiles();
      this.vault.clear();
      this._dropSession();
    });
    return { ok: true };
  }

  // node HTTP for the UI (through the gateway)
  async httpPost({ url = '', body = '', timeoutMs = 12000 }) {
    const t = Math.max(1000, Math.min(Number(timeoutMs) || 12000, 60000));
    return this.gateway.post(url, String(body), t);
  }

  async torStart() { this.tor.start(); return { status: this.tor.status, progress: this.tor.progress }; }
  async torStatus() { return { status: this.tor.status, progress: this.tor.progress }; }

  async shutdown() {
    this.stopRequested = true;
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    await Promise.race([this._serial(() => this._closeNow()), new Promise((r) => setTimeout(r, 4000))]);
    this._dropSession();
  }
}

module.exports = { WalletPlugin };
