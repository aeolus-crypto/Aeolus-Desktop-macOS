'use strict';
// The rules around the engine: one queue for wallet calls (stopSyncing skips it to reach a running sync), and
// sends in two steps, where relayPrepared needs the review's token and a fresh authorization (core/auth.js).
// After the first PIN the wallet password stays in memory until quit, so sync goes on while locked.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The page's send config must be a JSON object of at most 64 KiB before it goes to the engine.
const txConfigShape = (j) => {
  if (typeof j !== 'string' || Buffer.byteLength(j) > 64 * 1024) return false;
  try { const v = JSON.parse(j); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch (_) { return false; }
};
const { writeAtomic, withTemps } = require('../core/sealed');
const nodes = require('../core/nodes');
const vaultkey = require('../core/vaultkey');
const { Combine } = require('./combine');

const V2 = new Set(['ZPH', 'ZSD', 'ZRS', 'ZYS']);
const PREPARED_TTL = 180_000;
const SAVE_EVERY = 10 * 60_000;
// What the engine accepts in open_data (engine/aeolus_engine_main.cpp).
const MAX_KEYS_B64 = 1 << 20;
const MAX_CACHE_B64 = 62 << 20;

class WalletPlugin {
  constructor({ engine, gateway, tor, auth, vault, dataDir, emit, log, sealer = null, page = null, stores = [], onWipe = null, onCombine }) {
    this.engine = engine;
    this.gateway = gateway;
    this.tor = tor;
    this.auth = auth;
    this.vault = vault;
    this.dir = path.join(dataDir, 'zephyr');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.emit = emit;
    this.log = log;
    this.q = Promise.resolve();
    this.open = false;
    this.prepared = null;
    this.selfTestPassed = false;
    this.stopRequested = false;
    this.stops = 0;
    this.openFailed = false;
    this.wiped = false;
    this.lastProgress = 0;
    this.saveEvery = SAVE_EVERY;
    this.stopRepeat = 1000;
    this.nodeUrl = '';
    this.sealer = sealer;
    this.stores = stores;
    this.page = page;
    this.onWipe = onWipe;
    this.combine = new Combine(this, { onEvent: onCombine });
    this.guard = new vaultkey.UnlockGuard(auth.s);
    this.sessionPw = null;
    this._unlocked = false;
    this.pinThisRun = false;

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

  _wrapWith(secret) {
    if (!this.sessionPw) this._vaultPassword();
    this.vault.update({ wallet_password_wrapped: vaultkey.wrap(secret, this.sessionPw), wallet_password: undefined, held: undefined });
  }

  /** Keeps the page's old secrets until enrollSendPin() has moved the wallet key to the new PIN. */
  holdSecrets(pinMode) {
    if (!this.wrapped || !this._unlocked) throw new Error('Wallet is locked — enter your PIN');
    const held = { zw_pin_mode: pinMode };
    for (const k of ['zw_pin_hash', 'zw_enc_mnemonic', 'zw_enc_viewkey']) { const v = this.page.get(k); if (v !== null) held[k] = v; }
    this.vault.set('held', held);
    return { ok: true };
  }

  /** While 'held' exists, a PIN change was cut short and the old PIN counts. */
  restoreHeld() {
    const held = this.vault.get('held');
    if (held) this.page.update(held);
    return !!held;
  }

  _wipeFiles() {
    for (const f of [...withTemps(this.keysFile), ...withTemps(this.cacheFile)]) {
      try { fs.writeFileSync(f, crypto.randomBytes(fs.statSync(f).size)); } catch (_) {}
      try { fs.rmSync(f, { force: true }); } catch (e) { this.log('could not delete ' + path.basename(f) + ': ' + e.code); }
    }
  }

  async _persist() {
    if (!this.open || this.wiped) return;
    const d = await this.engine.call('get_data', { password: this._vaultPassword() });
    if (d.keys.length > MAX_KEYS_B64 || d.cache.length > MAX_CACHE_B64) {
      this.log('wallet too large to open again, keeping the last saved copy');
      return;
    }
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
    this.combine.cleared();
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
    this.emit(e);
  }

  warmUp() { return this._serial(async () => { await this._selfTest(); return { ready: true }; }); }

  openWallet({ config, expectAddress = '' }) {
    return this._serial(async () => {
      await this._selfTest();
      if (!config) throw new Error('No wallet config');
      const password = this._vaultPassword();   // throws while a wrapped wallet has had no PIN this run
      // The page opens the wallet again after a failed sync. Closing it here would end a combine.
      if (this.combine.running && this.open) {
        const info = await this.engine.call('info');
        if (expectAddress && expectAddress === info.address && !info.viewOnly) {
          await this._connect((config.server && config.server.uri) || this.nodeUrl);
          return { address: info.address, viewKey: info.viewKey || '', viewOnly: false };
        }
      }
      await this._closeNow();
      this.wiped = false;
      const uri = (config.server && config.server.uri) || this.nodeUrl || 'https://node.lateo.dev:443';   // never open without a node
      const mnemonic = String(config.mnemonic || '').trim();
      const wantSpend = !!mnemonic;
      const restoreHeight = Math.max(0, Number(config.restoreHeight) || 0);
      let opened = false;

      if (this.hasWallet) {
        const keys = fs.readFileSync(this.keysFile).toString('base64');
        const cache = fs.readFileSync(this.cacheFile).toString('base64');
        try {
          await this.engine.call('open_data', { password, keys, cache });
          this.open = true;
          const info = await this.engine.call('info');
          const other = expectAddress && expectAddress !== info.address;
          if (other || (wantSpend && info.viewOnly)) {
            await this.engine.call('close'); this.open = false;
          } else opened = true;
          this.openFailed = false;
        } catch (e) {
          try { await this.engine.call('close'); } catch (_) {}
          this.open = false;
          // The engine died instead of refusing the files: rebuild only if it happens again. The old files stay
          // until the new wallet is saved over them.
          if (!e.answered && !this.openFailed) { this.openFailed = true; throw e; }
          this.openFailed = false;
        }
      }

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
    return this._serial(async () => {
      const to = url || this.nodeUrl;   // read when it runs: a node picked meanwhile must not be undone
      if (this.open && to) await this._connect(to);
      return { ok: true };
    });
  }

  setListener() { return { ok: true }; }

  /** The engine forgets a stop that comes before it starts reading blocks, so a stop is repeated until the call ends. */
  async _scan(method, params, wantStop = () => this.stopRequested) {
    const timer = setInterval(() => { if (wantStop()) this.engine.call('stop_syncing').catch(() => {}); }, this.stopRepeat);
    try { return await this.engine.call(method, params); } finally { clearInterval(timer); }
  }

  /** A long sync is paused and saved now and then, or a crash or a quick quit would lose hours of it. */
  async _syncAndSave() {
    for (;;) {
      const start = Date.now();
      let pause = false;
      const r = await this._scan('sync', undefined, () => {
        pause = pause || Date.now() - start >= this.saveEvery;
        return pause || this.stopRequested;
      });
      if (r.fetched > 0) await this._persist();
      if (!pause || !(r.fetched > 0) || this.stopRequested || this.wiped) return r;
    }
  }

  sync() {
    const stops = this.stops;
    return this._serial(async () => {
      if (stops !== this.stops) return { ok: true };   // stopped while it was waiting
      this.stopRequested = false;
      try {
        if (!this.open) throw new Error('No wallet');
        let r;
        try { r = await this._syncAndSave(); }
        catch (e) {
          // The local gateway port can change (Tor mode switch, gateway restart): point the engine at
          // the current one and try once more, so the user never has to reconnect by hand.
          if (!/not connected|no connection/i.test(String(e && e.message))) throw e;
          await this._connect(this.nodeUrl || 'https://node.lateo.dev:443');
          if (this.stopRequested) return { ok: true };
          r = await this._syncAndSave();
        }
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
    this.stops++;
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
    const opt = (k) => (typeof pr[k] === 'number' && pr[k] > 0 ? pr[k] / 1e12 : 0);
    const rates = { stable, stableMa: opt('stable_ma'), reserve, reserveMa: opt('reserve_ma'), yield: y };
    return { ok: true, ZPH: spot, ZSD: stable * spot, ZRS: reserve * spot, ZYS: y * stable * spot, rates };
  }

  _query(m) { return this._serial(async () => { if (!this.open) throw new Error('No wallet'); return this.engine.call(m); }); }
  getTxHistory() { return this._query('tx_history'); }
  getBalances() { return this._query('balances'); }
  getReserveInfo() { return this._query('reserve_info'); }

  async validateAddress({ address = '' }) {
    const r = await this.engine.call('validate_address', { address: String(address) });
    return r.valid ? { valid: true } : { valid: false, reason: r.reason || 'invalid address' };
  }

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
      ok = this.auth.verify(secret);
      if (ok) this._wrapWith(secret);
    } else {
      // Nothing native to check against (wallet older than the send PIN): the page checks it and
      // enrollSendPin() wraps the password right after. Not counted as a success here.
      return { ok: true, unverified: true };
    }
    if (ok) {
      if (this.restoreHeld()) { this.auth.adopt(secret); this.vault.remove('held'); }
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

  async lock() {
    this._unlocked = false;
    this.auth.disarm();
    if (this.combine.dropReview() || this.prepared) {
      this.prepared = null;   // a prepared send can't be relayed any more; drop the engine's copy too
      if (this.open) this.engine.call('discard_prepared').catch(() => {});
    }
    for (const s of this.stores) { try { s.forget(); } catch (_) {} }
    if (this.sealer) this.sealer.forgetKey();
    return { ok: true };
  }

  enrollSendPin({ pin = '', oldPin = '' }) {
    const secret = String(pin), old = String(oldPin);
    // A wrapped wallet is re-wrapped only while unlocked (after unlock() passed its limiter), so
    // this call can never be used to test PINs or to open the wallet key. The old PIN is still
    // checked by auth.enroll(), under the send limiter.
    if (this.wrapped && !(this._unlocked && this.sessionPw)) return { ok: false, reason: 'locked' };
    const r = this.auth.enroll(secret, old);
    if (r && r.ok) {
      try { this._wrapWith(secret); } catch (e) {
        if (this.wrapped) this.auth.adopt(old);
        throw e;
      }
      try { this.guard.clear(); } catch (_) {}   // the change is final now, so it must not report a failure
      this._unlocked = true;
      this.pinThisRun = true;
    }
    return r;
  }

  authorizeSend({ pin = '' }) {
    if (!this._unlocked) return { ok: false, reason: 'locked-app' };
    return this.auth.authorize(String(pin));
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
      try { await this._persist(); } catch (_) {}
      return r;
    });
  }

  discardPrepared() {
    this.auth.disarm();
    return this._serial(async () => { await this._clearPrepared(); return { ok: true }; });
  }

  prepareCombine(a) { return this.combine.prepare(a); }
  startCombine(a) { return this.combine.start(a); }
  stopCombine() { return this.combine.stop(); }

  async rescanWallet({ height = 0 }) {
    if (this.combine.running) throw new Error('Your coins are being combined. Stop that first, then rescan.');
    let h = Number(height);
    h = Number.isFinite(h) && h > 0 ? Math.min(Math.floor(h), 1e15) : 0;
    await this.stopSyncing();
    return this._serial(async () => {
      if (!this.open) throw new Error('No wallet');
      await this._clearPrepared();
      this.auth.disarm();
      this.stopRequested = false;
      try { await this._connect(this.nodeUrl || 'https://node.lateo.dev:443'); } catch (_) {}
      const r = await this._scan('rescan', { height: h });
      try { await this._persist(); } catch (_) {}
      r.ok = true;
      return r;
    });
  }

  async _closeNow() {
    this.prepared = null;
    this.combine.close();
    if (!this.open) return;
    try { await this.engine.call('stop_syncing'); } catch (_) {}
    if (!this.wiped) { try { await this._persist(); } catch (_) {} }
    try { await this.engine.call('close'); } catch (_) {}
    this.open = false;
  }

  async closeWallet() {
    this.stopSyncing();
    return this._serial(async () => { await this._closeNow(); return { ok: true }; });
  }

  /** Removes the stored wallet files only; the page rebuilds them from the seed. */
  async clearCache() {
    this.stopSyncing();
    return this._serial(async () => {
      this.prepared = null;
      this.combine.close();
      if (this.open) { try { await this.engine.call('close'); } catch (_) {} this.open = false; }
      this._wipeFiles();
      return { ok: true };
    });
  }

  // The secrets go at once and only once: a wallet made while the old one still closes keeps its own.
  async wipe() {
    this.wiped = true;
    this.combine.close();
    this.vault.clear();
    this.auth.clear();
    this._dropSession();
    this._wipeFiles();
    return this.clearCache();
  }

  async httpPost({ url = '', body = '', timeoutMs = 12000 }) {
    const t = Math.max(1000, Math.min(Number(timeoutMs) || 12000, 60000));
    return this.gateway.post(url, String(body), t);
  }

  async torStart() { this.tor.start(); return { status: this.tor.status, progress: this.tor.progress }; }
  async torStatus() { return { status: this.tor.status, progress: this.tor.progress }; }

  async shutdown() {
    this.combine.quit();
    this.stopSyncing();
    await Promise.race([this._serial(() => this._closeNow()), new Promise((r) => setTimeout(r, 4000))]);
    this._dropSession();
  }
}

module.exports = { WalletPlugin };
