'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const txConfigShape = (j) => {
  if (typeof j !== 'string' || Buffer.byteLength(j) > 64 * 1024) return false;
  try { const v = JSON.parse(j); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch (_) { return false; }
};
const { writeAtomic, retryBusy } = require('../core/sealed');
const nodes = require('../core/nodes');
const vaultkey = require('../core/vaultkey');
const { Combine } = require('./combine');

const ASSETS = ['ZPH', 'ZSD', 'ZRS', 'ZYS'];
const PREPARED_TTL = 180_000;
const DEFAULT_NODE = 'https://node.lateo.dev:443';
// error numbers of the engine
const NOT_FOUND = 8, WRONG_PASSWORD = 9, STORAGE = 10, DAEMON = 11, NO_WALLET = 18, BROKEN = 99;
// a node sends up to 1000 blocks at a time, the first one already known
const STEP = 999;
const NODE_IDLE = 20_000;           // an idle connection may have died silently
const LONG_SCAN = 720;              // blocks; older payments are no news
const USES_NODE = new Set(['sync', 'rescan', 'node', 'prepare_txs', 'prepare_combine', 'relay_prepared', 'reserve_info']);
const NEEDS_PIN = 'Enter your PIN or passphrase to set up your wallet for this version';
const NO_SEED = 'The seed phrase saved on this computer could not be read. Your old wallet files are still here. Restore the wallet with your written seed phrase';
const SCANNING = 'Your wallet is still being scanned. Wait until the scan is finished, then try again';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

class WalletPlugin {
  constructor({ engine, gateway, tor, auth, vault, dataDir, emit, log, sealer = null, page = null, stores = [], onWipe = null, onCombine, onEvent = () => {} }) {
    this.engine = engine;
    this.gateway = gateway;
    this.tor = tor;
    this.auth = auth;
    this.vault = vault;
    this.dir = path.join(dataDir, 'zephyr');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.dir = fs.realpathSync(this.dir);   // the engine's sandbox follows no links
    this.emit = emit;
    this.onEvent = onEvent;
    this.log = log;
    this.q = Promise.resolve();
    this.open = false;
    this.prepared = null;
    this.selfTestPassed = false;
    this.stopRequested = false;
    this.stops = 0;
    this.closing = 0;
    this.openFailed = false;
    this.wiped = false;
    this.lastProgress = 0;
    this.lastBalances = '';
    this.stopRepeat = 500;
    this.resetMs = 3000;
    this.retryMs = 1000;
    this.nodeUrl = '';
    this.nodeLocal = '';
    this.nodeUsedAt = 0;
    this._scan = undefined;
    this.sealer = sealer;
    this.stores = stores;
    this.page = page;
    this.onWipe = onWipe;
    this.combine = new Combine(this, { onEvent: onCombine });
    this.guard = new vaultkey.UnlockGuard(auth.s);
    this.sessionPw = null;
    this._unlocked = false;
    this.pinThisRun = false;

    this._remove((n) => n.startsWith('keys-'));   // left by a crash
    engine.on('exit', () => this._lost());
  }

  _serial(fn) {
    const run = this.q.then(fn, fn);
    this.q = run.catch(() => {});
    return run;
  }

  get walletFile() { return path.join(this.dir, 'wallet.zph'); }
  get scanFile() { return path.join(this.dir, 'scan.json'); }
  get hasWallet() { return fs.existsSync(this.walletFile); }
  // files of 1.3.2 and older; only that version can read them, and they stay until the wallet is deleted
  get hasOldWallet() { return fs.existsSync(path.join(this.dir, 'keys.bin')); }
  get needsPin() { return !this.hasWallet && (this.wrapped || this.hasOldWallet); }

  // Set before a wallet is made or reset, gone when it was scanned to the end. With `hold` the last known balance stays.
  get scan() {
    if (this._scan === undefined) {
      try { this._scan = Object.assign({ hold: true }, JSON.parse(fs.readFileSync(this.scanFile, 'utf8'))); } catch (e) {
        this._scan = e.code === 'ENOENT' ? null : { hold: true };
      }
    }
    return this._scan;
  }

  _setScan(scan) {
    if (scan) writeAtomic(this.scanFile, JSON.stringify(scan));
    else retryBusy(() => fs.rmSync(this.scanFile, { force: true }));
    this._scan = scan;
  }

  _lost() { this.open = false; this.prepared = null; this.nodeLocal = ''; this.lastBalances = ''; }

  async _call(m, p) {
    try { return await this.engine.call(m, p); } catch (e) {
      if (e.code === NO_WALLET || e.code >= BROKEN) this._lost();
      throw e;
    } finally { if (USES_NODE.has(m)) this.nodeUsedAt = Date.now(); }
  }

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

  holdSecrets(pinMode) {
    if (!this.wrapped || !this._unlocked) throw new Error('Wallet is locked — enter your PIN');
    const held = { zw_pin_mode: pinMode };
    for (const k of ['zw_pin_hash', 'zw_enc_mnemonic', 'zw_enc_viewkey']) { const v = this.page.get(k); if (v !== null) held[k] = v; }
    this.vault.set('held', held);
    return { ok: true };
  }

  restoreHeld() {
    const held = this.vault.get('held');
    if (held) this.page.update(held);
    return !!held;
  }

  _remove(match) {
    let names = [];
    try { names = fs.readdirSync(this.dir).filter(match); } catch (_) {}
    for (const n of names) {
      const f = path.join(this.dir, n);
      try { fs.writeFileSync(f, crypto.randomBytes(fs.statSync(f).size)); } catch (_) {}
      try { retryBusy(() => fs.rmSync(f, { force: true })); } catch (e) { this.log('could not delete ' + n + ': ' + e.code); }
    }
  }

  _wipeFiles() {
    this._remove(() => true);
    this._scan = undefined;
  }

  _viaTor(url) {
    const mode = typeof this.gateway.getTorMode === 'function' ? this.gateway.getTorMode() : 'off';
    return mode === 'all' || nodes.isOnion(new URL(url).hostname);
  }

  // The engine only ever talks to the local gateway, which does TLS, pinning and Tor.
  async _connect(url, { fresh = false, timeout = 0 } = {}) {
    if (!url) throw new Error('No node configured');
    const local = await this.gateway.localBase(url);
    this.nodeUrl = url;
    if (!fresh && local === this.nodeLocal && Date.now() - this.nodeUsedAt < NODE_IDLE) return;
    this.nodeLocal = '';
    await this._call('set_daemon', { uri: local, timeout: Math.max(timeout, this._viaTor(url) ? 180 : 60) });
    this.nodeLocal = local;
    this.nodeUsedAt = Date.now();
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

  _event(e, quiet = false) {
    try { this.onEvent(e, quiet); } catch (err) { this.log('event: ' + ((err && err.message) || err)); }
    if (e.type === 'progress') {
      const now = Date.now();
      if (now - this.lastProgress < 500 && e.height < e.endHeight) return;
      this.lastProgress = now;
    }
    this.emit(e);
  }

  // tells the page that a long engine call is still at work
  async _busy(work) {
    const until = Date.now() + 600_000;
    const t = setInterval(() => { if (Date.now() < until) this.emit({ type: 'busy' }); }, 5000);
    try { return await work(); } finally { clearInterval(t); }
  }

  warmUp() { return this._serial(async () => { await this._selfTest(); return { ready: true }; }); }

  openWallet({ config, expectAddress = '' }) {
    return this._serial(async () => {
      await this._selfTest();
      if (!config) throw new Error('No wallet config');
      const password = this._vaultPassword();
      // closing it would end the combine
      if (this.combine.running && this.open) {
        const info = await this._call('info');
        if (expectAddress && expectAddress === info.address && !info.viewOnly) {
          await this._connect((config.server && config.server.uri) || this.nodeUrl);
          return { address: info.address, viewKey: info.viewKey || '', viewOnly: false };
        }
      }
      await this._closeNow();
      this.wiped = false;
      const uri = (config.server && config.server.uri) || this.nodeUrl || DEFAULT_NODE;
      if (!(await this._openStored(password, expectAddress))) await this._restore(password, config, expectAddress);
      try {
        const count = Math.min(4999, Math.floor(Number(config.subaddresses)) || 0);
        if (count > 0) await this._call('create_subaddress', { minCount: count + 1 });
        await this._connect(uri);
        this.lastProgress = 0;
        const info = await this._call('info');
        return { address: info.address || '', viewKey: info.viewKey || '', viewOnly: !!info.viewOnly, scanning: !!(this.scan && this.scan.hold), unfinished: !!this.scan };
      } catch (e) { await this._closeNow(); throw e; }
    });
  }

  // false: there is no usable file, build it from the seed
  async _openStored(password, expectAddress) {
    if (!this.hasWallet) return false;
    for (let tries = 0; ; tries++) {
      try {
        await this._call('open', { file: this.walletFile, password });
        this.open = true;
        this.openFailed = false;
        break;
      } catch (e) {
        if (!e.answered && !this.openFailed) { this.openFailed = true; throw e; }
        const damaged = !e.answered || e.code === WRONG_PASSWORD || (e.code === STORAGE && /unreadable|inconsistent|not a zephyr|too large/i.test(e.message));
        if (damaged || e.code === NOT_FOUND) { this.openFailed = false; this.log('stored wallet not usable: ' + e.message); return false; }
        if (e.code !== STORAGE || tries >= 4) throw e;
        await pause(500);
      }
    }
    if (!expectAddress || (await this._call('info')).address === expectAddress) return true;
    await this._call('close');
    this._lost();
    return false;
  }

  // Each step can be cut short: until the new file is complete, the next open starts here again.
  async _restore(password, config, expectAddress) {
    const mnemonic = String(config.mnemonic || '').trim();
    if (!mnemonic) throw new Error(this.pinThisRun ? NO_SEED : NEEDS_PIN);
    const restoreHeight = Math.max(0, Math.floor(Number(config.restoreHeight)) || 0);
    const before = this.scan, aside = this.walletFile + '.old', had = this.hasWallet;
    this._setScan({ hold: had || this.hasOldWallet || !!(before && before.hold), from: restoreHeight });
    if (had) retryBusy(() => fs.renameSync(this.walletFile, aside));
    try {
      await this._call('create', { file: this.walletFile, password, mnemonic, restoreHeight });
      this.open = true;
      if (expectAddress && (await this._call('info')).address !== expectAddress) {
        throw new Error('The seed phrase gives a different address than this wallet\u2019s');
      }
      this.log('wallet built from the seed, scanning from block ' + restoreHeight);
    } catch (e) {
      try { await this.engine.call('close'); } catch (_) {}
      this._lost();
      this._remove((n) => n === 'wallet.zph' || /^wallet\.zph\..*\.tmp$/.test(n));
      if (had) retryBusy(() => fs.renameSync(aside, this.walletFile));
      try { this._setScan(had ? before : this._scan); } catch (_) {}
      throw e;
    }
  }

  setDaemon({ url = '' }) {
    return this._serial(async () => {
      const to = url || this.nodeUrl;
      if (this.open && to) await this._connect(to);
      return { ok: true };
    });
  }

  setListener() { return { ok: true }; }

  // One engine step. A node that is slow or hung up gets up to three more tries, with more time each.
  async _step(max = STEP) {
    for (let tries = 0; ; tries++) {
      try { return await this._call('sync', { max }); } catch (e) {
        if (e.code !== DAEMON || this.stopRequested || tries >= 3) throw e;
        this.log('node problem, trying again: ' + e.message);
        await this._connect(this.nodeUrl, { fresh: true, timeout: tries ? 180 : 90 });
        await pause(this.retryMs * (tries + 1));
        if (this.stopRequested) throw e;
      }
    }
  }

  async _syncAll() {
    let start = null, r;
    for (;;) {
      r = await this._step();
      if (this.stopRequested && !r.height) return r;
      if (start === null) start = r.height - r.fetched;
      const quiet = !!this.scan || r.daemonHeight - start > LONG_SCAN;
      if (r.fetched > 0) await this._news(r.height - r.fetched, quiet);
      if (r.daemonHeight > 0) {
        const percent = r.daemonHeight > start ? Math.min(1, (r.height - start) / (r.daemonHeight - start)) : 1;
        this._event({ type: 'progress', height: r.height, startHeight: start, endHeight: r.daemonHeight, percent });
      }
      if (r.done || r.cancelled || this.stopRequested || !(r.fetched > 0 || r.rolledBack > 0)) break;
    }
    if (r.cancelled || this.stopRequested) return r;
    if (!r.done) { if (r.daemonHeight < r.height) r.daemonSynced = false; return r; }
    r.daemonSynced = await this._nodeSynced();
    if (this.scan && r.height < this.scan.from) r.daemonSynced = false;   // the node has not even the first block to scan
    if (this.scan && r.daemonSynced && r.height >= r.daemonHeight) {
      this._setScan(null);
      this.log('scan finished at block ' + r.height);
      await this._balanceEvents();
    }
    return r;
  }

  async _nodeSynced() {
    try {
      const url = this.nodeUrl.replace(/\/+$/, '') + '/json_rpc';
      const r = await this.gateway.post(url, { jsonrpc: '2.0', id: '0', method: 'get_info' }, this._viaTor(url) ? 45_000 : 12_000);
      const i = JSON.parse(r.body).result;
      return i.synchronized !== false && !(Number(i.target_height) > Number(i.height));
    } catch (_) { return undefined; }
  }

  async _news(from, quiet) {
    for (const t of (await this._call('tx_history', { minHeight: Math.max(0, from) })).txs) {
      if (t.height === null) continue;
      if (t.out) this._event({ type: 'outputSpent', height: t.height, txid: t.hash }, quiet);
      else this._event({ type: 'outputReceived', height: t.height, txid: t.hash }, quiet);
    }
    await this._balanceEvents();
  }

  async _balanceEvents() {
    if (this.scan && this.scan.hold) return;
    const b = await this._call('balances'), now = JSON.stringify(b);
    if (now === this.lastBalances) return;
    this.lastBalances = now;
    for (const a of ASSETS) this._event({ type: 'balancesChanged', a1: b.total[a], a2: b.unlocked[a], a3: a });
  }

  sync() {
    const stops = this.stops;
    return this._serial(async () => {
      if (stops !== this.stops) return { ok: true, unfinished: !!this.scan };
      this.stopRequested = false;
      const again = setInterval(() => { if (this.stopRequested) this.engine.call('stop_syncing').catch(() => {}); }, this.stopRepeat);
      try {
        if (!this.open) throw new Error('No wallet');
        await this._connect(this.nodeUrl || DEFAULT_NODE);
        const r = await this._busy(() => this._syncAll());
        return Object.assign({ ok: true, unfinished: !!this.scan }, r);
      } catch (e) {
        if (this.stopRequested || this.wiped) return this.stopRequested ? { ok: true, unfinished: !!this.scan } : { ok: true, cancelled: true };
        throw e;
      } finally { clearInterval(again); }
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
    const name = 'keys-' + crypto.randomBytes(8).toString('hex');
    const p = { file: path.join(this.dir, name), password: crypto.randomBytes(32).toString('hex') };
    if (phrase !== undefined) p.phrase = String(phrase).trim();
    try { return await this.engine.call('keys', p); } finally { this._remove((n) => n.startsWith(name)); }
  }
  createKeys() { return this._keys(undefined); }
  restoreKeys({ phrase = '' }) { return this._keys(phrase); }

  createSubaddress({ label = '', minCount = 0 }) {
    return this._serial(async () => {
      if (!this.open) throw new Error('No wallet');
      const r = await this._call('create_subaddress', { label, minCount });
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

  _query(m, node = false) {
    return this._serial(async () => {
      if (!this.open) throw new Error('No wallet');
      if (this.scan && this.scan.hold && !node) return { scanning: true };   // not complete: the page keeps what it has
      if (node) await this._connect(this.nodeUrl || DEFAULT_NODE);
      return this._call(m);
    });
  }
  getTxHistory() { return this._query('tx_history'); }
  getBalances() { return this._query('balances'); }
  getReserveInfo() { return this._query('reserve_info', true); }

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
      this.prepared = null;
      // a running combine keeps the batch it is building
      if (this.open && !this.combine.running) this.engine.call('discard_prepared').catch(() => {});
    }
    for (const s of this.stores) { try { s.forget(); } catch (_) {} }
    if (this.sealer) this.sealer.forgetKey();
    return { ok: true };
  }

  enrollSendPin({ pin = '', oldPin = '' }) {
    const secret = String(pin), old = String(oldPin);
    // must not become a way to test PINs
    if (this.wrapped && !(this._unlocked && this.sessionPw)) return { ok: false, reason: 'locked' };
    const r = this.auth.enroll(secret, old);
    if (r && r.ok) {
      try { this._wrapWith(secret); } catch (e) {
        if (this.wrapped) this.auth.adopt(old);
        throw e;
      }
      try { this.guard.clear(); } catch (_) {}
      this._unlocked = true;
      this.pinThisRun = true;
    }
    return r;
  }

  authorizeSend({ pin = '' }) {
    if (!this._unlocked) return { ok: false, reason: 'locked-app' };
    return this.auth.authorize(String(pin));
  }

  _ready() {
    if (!this.open) throw new Error('No wallet');
    if (this.scan) throw new Error(SCANNING);
  }

  prepareTxs({ txConfigJson = '{}', nodeUrl = '', sweep = false }) {
    this.auth.disarm();
    if (!txConfigShape(txConfigJson)) return Promise.reject(new Error('Bad transaction config'));
    if (!this._unlocked) return Promise.reject(new Error('Wallet is locked — enter your PIN'));
    return this._serial(async () => {
      await this._clearPrepared();
      try {
        this._ready();
        await this._connect(nodeUrl || this.nodeUrl);
        const r = await this._busy(() => this._call('prepare_txs', { json: String(txConfigJson), sweep: sweep ? 1 : 0 }));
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
      try { await this._connect(nodeUrl || this.nodeUrl); } catch (e) { await this.engine.call('discard_prepared'); throw e; }
      return this._call('relay_prepared');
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
      const offline = 'Not connected to a node. Nothing was changed, try again when connected';
      try { await this._connect(this.nodeUrl || DEFAULT_NODE); } catch (_) { throw new Error(offline); }
      const at = await this._call('node');
      if (at.error || !at.daemonHeight) throw new Error(offline);
      if ((await this._nodeSynced()) === false) throw new Error('The node is still syncing. Nothing was changed, try again later');
      const from = at.height || at.restoreHeight;
      h = Math.min(h, from, at.daemonHeight);    // starting higher would skip blocks
      const before = this.scan;
      this._setScan(Object.assign({ hold: true }, before));
      let r;
      try { r = await this._busy(() => this._resetTo(h)); } catch (e) {
        r = this.open ? await this._call('node').catch(() => null) : null;
        if (r && r.height === at.height) { this._setScan(before); throw e; }
        if (!r) throw e;
      }
      this.lastBalances = '';
      this.log('rescan: wallet set back to block ' + r.height);
      return { ok: true, height: r.height };
    });
  }

  // The engine's rescan resets first and then scans to the end in one silent call. So it is stopped once it had time
  // to reset, and the normal sync goes on.
  async _resetTo(height) {
    for (let wait = this.resetMs; ; wait *= 2) {
      const t = setTimeout(() => this.engine.call('stop_syncing').catch(() => {}), wait);
      let r;
      try { r = await this._call('rescan', { height }); } finally { clearTimeout(t); }
      if (!r.cancelled || (r.height >= height && r.height <= height + r.fetched + 1)) return r;
      if (this.closing || wait > 60_000) throw new Error('The rescan was interrupted, try again');
    }
  }

  async _closeNow() {
    this.combine.close();
    if (!this.open) return;
    try { await this.engine.call('close'); } catch (e) { this.log('close: ' + e.message); }
    this._lost();
  }

  _closing(work) {
    this.closing++;
    this.stopSyncing();
    return this._serial(async () => { try { return await work(); } finally { this.closing--; } });
  }

  closeWallet() { return this._closing(async () => { await this._closeNow(); return { ok: true }; }); }

  // The last resort of a rescan. Files of older versions stay.
  clearCache() {
    return this._closing(async () => {
      await this._closeNow();
      if (this.hasWallet) this._setScan({ hold: true });
      this._remove((n) => n.startsWith('wallet.zph'));
      return { ok: true };
    });
  }

  // a wallet made meanwhile keeps its own secrets
  async wipe() {
    this.wiped = true;
    this.combine.close();
    this.vault.clear();
    this.auth.clear();
    this._dropSession();
    this._wipeFiles();
    return this._closing(async () => { await this._closeNow(); this._wipeFiles(); return { ok: true }; });
  }

  async httpPost({ url = '', body = '', timeoutMs = 12000 }) {
    const t = Math.max(1000, Math.min(Number(timeoutMs) || 12000, 60000));
    return this.gateway.post(url, String(body), t);
  }

  async torStart() { this.tor.start(); return { status: this.tor.status, progress: this.tor.progress }; }
  async torStatus() { return { status: this.tor.status, progress: this.tor.progress }; }

  async shutdown() {
    this.combine.quit();
    await Promise.race([this.closeWallet(), new Promise((r) => setTimeout(r, 4000))]);
    this._dropSession();
  }
}

module.exports = { WalletPlugin };
