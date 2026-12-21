'use strict';

const crypto = require('crypto');

const SYNC_EVERY = 60_000;
const SYNC_BACKOFF_MAX = 10 * 60_000;
const QUIET_SPAN = 720;             // a sync that starts > ~1 day (720 blocks × 2 min) behind is a catch-up
const ALERT_DEBOUNCE = 4_000;       // collect outputs this long, so change outputs can be matched to spends
const SEEN_MAX = 2_000;

class BackgroundSync {
  /**
   * @param {object} o
   * @param {import('./wallet').WalletPlugin} o.wallet
   * @param {() => boolean} o.enabled   setting "sync while locked"
   * @param {() => boolean} o.isLocked
   * @param {() => boolean} o.sessionReady  the PIN has been entered once in this app run
   * @param {(s: object) => void} o.onStatus
   */
  constructor({ wallet, enabled, isLocked, sessionReady, log = () => {}, onStatus = () => {} }) {
    Object.assign(this, { wallet, enabled, isLocked, sessionReady, log, onStatus });
    this.timer = null;
    this.busy = false;
    this.failures = 0;
    this.stopped = false;
    this.status = { state: 'idle', height: 0, endHeight: 0, lastSync: 0 };
  }

  get shouldRun() { return !this.stopped && this.enabled() && this.isLocked() && !!this.sessionReady(); }

  /** Call on lock, on unlock, on setting changes: (re)schedules the loop. */
  kick(delay = 1_000) {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.shouldRun) { this._set({ state: 'idle' }); return; }
    this.timer = setTimeout(() => this.tick(), delay);
  }

  noteProgress(e) {
    if (!e || e.type !== 'progress') return;
    this.status.height = e.height || 0;
    this.status.endHeight = e.endHeight || 0;
    if (this.busy) this._set({ state: 'syncing' });
  }

  async tick() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.shouldRun || this.busy) return;
    this.busy = true;
    let next = SYNC_EVERY;
    try {
      // Never opens a wallet itself: the page opens it after the PIN. Closed (engine restarted,
      // wallet wiped): wait for the next unlock.
      if (!this.wallet.open) { this._set({ state: 'waiting' }); return; }
      this._set({ state: 'syncing' });
      const r = await this.wallet.sync();
      this.failures = 0;
      if (r && typeof r.height === 'number') this.status.height = r.height;
      this._set({ state: 'synced', lastSync: Date.now() });
    } catch (e) {
      this.failures++;
      next = Math.min(SYNC_EVERY * 2 ** this.failures, SYNC_BACKOFF_MAX);
      this.log('bg-sync failed (' + this.failures + '): ' + ((e && e.message) || e));
      this._set({ state: 'error' });
    } finally {
      this.busy = false;
      if (this.shouldRun && !this.timer) this.timer = setTimeout(() => this.tick(), next);
    }
  }

  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = null; }

  _set(p) { Object.assign(this.status, p); try { this.onStatus(this.status); } catch (_) {} }
}

class PaymentAlerts {
  /**
   * @param {object} o
   * @param {{get(k:string):any, set(k:string,v:any):any}} o.store  sealed store 'alerts' (keyring-only)
   * @param {() => boolean} o.enabled           setting "payment alerts"
   * @param {() => boolean} o.userIsLooking     window focused and unlocked: the page shows it already
   * @param {(n: number) => void} o.notify       shows the desktop notification for n payments
   * @param {() => (Buffer|null)} o.secret       session secret (key-storage wallet.sessionPw); null = memory only
   */
  constructor({ store, enabled, userIsLooking, notify, secret = () => null, log = () => {}, debounce = ALERT_DEBOUNCE }) {
    Object.assign(this, { store, enabled, userIsLooking, notify, secret, log, debounce });
    this._key = null;           // HMAC key for the stored txid list, or null (memory only)
    this.pending = new Map();
    this.spentTx = new Set();
    this.timer = null;
    this.quiet = 0;
    this.restoring = false;
    this.catchingUp = false;
    this._seen = null;
    this._own = null;
  }

  _load() {
    if (this._seen && (this._key || !this._secretKey())) return;
    // First load, or the session key just became available: (re)load the stored list under it.
    const k = this._secretKey();
    let s = [], o = [];
    if (k) { try { s = this.store.get('seen') || []; o = this.store.get('own') || []; } catch (_) {} }
    if (this._key) this._key.fill(0);
    this._key = k;
    this._seen = new Set(Array.isArray(s) ? s : []);
    this._own = new Set(Array.isArray(o) ? o : []);
  }

  _secretKey() {
    let sec = null;
    try { sec = this.secret(); } catch (_) {}
    if (!sec || !sec.length) return null;
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(sec), Buffer.alloc(0), 'aeolus alerts v1', 32));
  }

  /** What is stored for a txid: HMAC under the session key, never the txid itself. */
  _id(txid) {
    return this._key ? crypto.createHmac('sha256', this._key).update(txid).digest('hex').slice(0, 32) : 'mem:' + txid;
  }

  _save() {
    if (!this._key) return;   // no session key: keep the list in memory only
    const cap = (set) => { const a = [...set]; return a.length > SEEN_MAX ? a.slice(a.length - SEEN_MAX) : a; };
    try { this.store.set('seen', cap(this._seen)); this.store.set('own', cap(this._own)); } catch (e) { this.log('alerts: save failed ' + ((e && e.message) || e)); }
  }

  get silent() { return this.quiet > 0 || this.restoring || this.catchingUp; }

  onEvent(e) {
    if (!e || !e.type) return;
    if (e.type === 'progress') {
      const span = (e.endHeight || 0) - (e.startHeight || 0);
      this.catchingUp = span > QUIET_SPAN && (e.height || 0) < (e.endHeight || 0) - 1;
      if (this.restoring && e.endHeight > 0 && e.height >= e.endHeight - 1) this.restoring = false;
      return;
    }
    if (!e.txid || typeof e.txid !== 'string') return;
    this._load();
    if (e.type === 'outputSpent') {
      this.spentTx.add(e.txid);
      this._own.add(this._id(e.txid));
      this.pending.delete(e.txid);
      return;
    }
    if (e.type !== 'outputReceived') return;
    const id = this._id(e.txid);
    if (this._seen.has(id) || this._own.has(id)) return;
    if (this.silent) { this._seen.add(id); this._dirty(); return; }
    this.pending.set(e.txid, true);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.debounce);
  }

  /** Our own broadcast: its change must never show as "Payment received", even after a restart. */
  markOwn(txids) {
    this._load();
    for (const t of txids || []) if (typeof t === 'string' && t) { this._own.add(this._id(t)); this.pending.delete(t); }
    this._save();
  }

  async during(fn) {
    this.quiet++;
    try { return await fn(); } finally {
      setTimeout(() => { this.quiet = Math.max(0, this.quiet - 1); }, 3_000);
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this._load();
    const fresh = [];
    for (const txid of this.pending.keys()) {
      const id = this._id(txid);
      if (this._own.has(id) || this.spentTx.has(txid)) continue;
      this._seen.add(id);
      fresh.push(txid);
    }
    this.pending.clear();
    this.spentTx.clear();
    if (!fresh.length) { this._save(); return 0; }
    this._save();
    if (this.silent || !this.enabled() || this.userIsLooking()) return 0;
    try { this.notify(fresh.length); } catch (e) { this.log('alerts: notify failed ' + ((e && e.message) || e)); }
    return fresh.length;
  }

  _dirty() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this._save(), 2_000);
  }

  clear() {
    clearTimeout(this.timer); clearTimeout(this._saveTimer);
    this.pending.clear(); this.spentTx.clear();
    this._seen = null; this._own = null;
    if (this._key) this._key.fill(0);
    this._key = null;
    try { this.store.clear(); } catch (_) {}
  }
}

class AutoLock {
  /**
   * @param {object} o
   * @param {() => number} o.idleMinutes   0 = off
   * @param {() => boolean} o.isLocked
   * @param {(why: string) => void} o.lock
   */
  constructor({ idleMinutes, isLocked, lock, log = () => {}, now = () => Date.now(), every = 10_000 }) {
    Object.assign(this, { idleMinutes, isLocked, lock, log, now });
    this.lastActivity = now();
    this.timer = setInterval(() => this.check(), every);
    if (this.timer.unref) this.timer.unref();
  }

  activity() { this.lastActivity = this.now(); }

  check() {
    const m = Number(this.idleMinutes()) || 0;
    if (m <= 0 || this.isLocked()) return false;
    if (this.now() - this.lastActivity < m * 60_000) return false;
    this.request('idle ' + m + ' min');
    return true;
  }

  request(why) {
    if (this.isLocked()) return;
    this.log('auto-lock: ' + why);
    try { this.lock(why); } catch (e) { this.log('auto-lock failed: ' + ((e && e.message) || e)); }
  }

  stop() { clearInterval(this.timer); }
}

module.exports = { BackgroundSync, PaymentAlerts, AutoLock, QUIET_SPAN };
