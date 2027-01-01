'use strict';

const crypto = require('crypto');

const MAX_COINS = 144;
const BATCH = 120;
const FIRST_BATCH = 20;
const KEPT_APART = 3;
const USUAL_FEE_PER_COIN = 20_000_000n;
const ASSETS = new Set(['ZPH', 'ZSD', 'ZRS', 'ZYS']);
const REVIEW_TTL = 30 * 60_000;
const SEND_REVIEW_TTL = 180_000;
const OFFLINE_MS = 60 * 60_000;
const LONGEST_WAIT_MS = 30_000;
const DAEMON = 11;
const MAX_FAILURES = 3;
const MAX_UNSURE = 3;
const MAY_BE_SENT = new Set([16, 20]);

class Final extends Error {}

const text = (e) => String((e && e.message) || e);
const isDecoyRefusal = (e, c) => e.code === 16 && !!c && !!c.hash && text(e).includes(c.hash) && /anity check failed/.test(text(e));
const isOffline = (e) => !(e instanceof Final) && (e.code === DAEMON || e.code === undefined);
const sum = (a) => a.reduce((x, y) => x + y, 0n);
const max = (a, b) => (a > b ? a : b);

class Combiner {
  constructor(call, asset) {
    this.call = call;
    this.asset = asset;
    this.id = crypto.randomBytes(8).toString('hex');
    this.size = BATCH;
    this.lastTries = 3;
    this.resized = false;
    this.limit = 0n;
    this.firstFee = this.feePerCoin = null;
    this.current = null;
    this.coins = this.batches = 0;
    this.sent = this.joined = this.failures = this.refusals = 0;
    this.unsure = this.unsureInARow = this.lost = 0;
    this.errors = this.failingSince = this.firstAt = this.firstHandled = 0;
    this.fees = this.amount = 0n;
    this.hashes = [];
    this.parts = {};
    this.running = this.stopping = this.sending = false;
  }

  get handled() { return this.joined + this.lost; }

  async build() {
    this.current = null;
    const all = (await this.call('coins', { asset: this.asset })).amounts.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (!this.coins) this.limit = Combiner.limitFor(all);
    const small = this.limit ? all.filter((a) => a < this.limit).length : all.length;
    if (small < (this.sent === 0 || this.size < BATCH ? 2 : 10)) return false;
    if (this.coins && !this.limit && this.handled >= this.coins) return false;
    const count = small + Math.max(0, all.length - small - KEPT_APART);
    if (!this.coins) {
      this.coins = count;
      this.batches = count <= MAX_COINS ? 1 : 1 + Math.ceil((count - FIRST_BATCH) / this.size);
    }
    if (this.resized) this.batches = this.sent + Math.ceil(count / this.size);
    this.resized = false;
    const whole = this.size === BATCH && count <= MAX_COINS;
    const most = whole ? MAX_COINS : this.sent === 0 && this.size === BATCH ? FIRST_BATCH : this.size;
    const spare = (this.feePerCoin === null ? USUAL_FEE_PER_COIN : this.feePerCoin) * BigInt(most + 2);
    let p;
    try {
      p = await this.call('prepare_combine', { asset: this.asset, max: most, spare: String(spare), ...(this.limit ? { below: String(this.limit) } : {}) });
    } catch (e) {
      const tried = Math.min(most, count);
      if (/too big/.test(text(e)) && tried > 12) { this.size = Math.floor(tried / 2); this.resized = true; return this.build(); }
      if (/Nothing to combine/.test(text(e))) return false;
      if (/cannot pay for itself/.test(text(e))) {
        if (this.sent) return false;
        throw new Final('These coins are worth less than the network fee to combine them');
      }
      throw e;
    }
    const fee = BigInt(p.fee), each = fee / BigInt(p.inputs);
    if (this.feePerCoin === null) { this.feePerCoin = each; this.firstFee = fee; }
    if (each > this.feePerCoin * 3n && fee > this.firstFee) {
      await this.call('discard_prepared');
      throw new Final('The network fee went up a lot, so combining stopped');
    }
    this.current = { fee, amount: BigInt(p.amount), inputs: p.inputs, hash: String(p.hash || '') };
    return true;
  }

  sentBatch(txs) {
    const c = this.current;
    this.current = null;
    const hash = (txs && txs[0] && txs[0].hash) || c.hash;
    this.hashes.push(hash);
    this.parts[hash] = c.inputs;
    this.joined += c.inputs;
    this.fees += c.fee;
    this.amount += c.amount;
    this.sent++;
    this.failures = this.errors = this.failingSince = this.unsureInARow = 0;
  }

  unanswered() {
    const c = this.current;
    this.current = null;
    if (c.hash) {
      this.hashes.push(c.hash);
      this.parts[c.hash] = c.inputs;
    }
    this.lost += c.inputs;
    this.unsure++;
    this.unsureInARow++;
    this.resized = true;
  }

  leftMs() {
    const now = Date.now();
    if (!this.firstAt && this.handled) { this.firstAt = now; this.firstHandled = this.handled; }
    const since = this.handled - this.firstHandled;
    return since > 0 ? Math.round(((now - this.firstAt) * Math.max(0, this.coins - this.handled)) / since) : -1;
  }

  static countSmall(all) {
    const sorted = all.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const limit = Combiner.limitFor(sorted);
    return limit ? sorted.filter((a) => a < limit).length : sorted.length;
  }

  smaller(used) {
    this.current = null;
    this.refusals++;
    if (used <= 2 && --this.lastTries === 0) {
      throw new Final('Too few ' + this.asset + ' coins on the network to mix yours with right now. Your coins are safe, try again later');
    }
    this.size = Math.max(2, Math.floor(Math.min(this.size, used) / 2));
    this.resized = true;
  }

  static limitFor(sorted) {
    if (sorted.length <= MAX_COINS) return 0n;
    return max(sum(sorted.slice(0, BATCH)) / 20n, sorted[BATCH - 1] + 1n);
  }
}

class Combine {
  constructor(wallet, { onEvent = () => {}, onAwake = () => {}, retryMs = 3000, waitMs = 1000, offlineMs = OFFLINE_MS } = {}) {
    this.w = wallet;
    this.onEvent = onEvent;
    this.retryMs = retryMs;
    this.waitMs = waitMs;
    this.onAwake = onAwake;
    this.offlineMs = offlineMs;
    this.run = null;
    this.waiting = null;
    this.asleep = false;
    this.sleptAt = 0;
  }

  get running() { return !!(this.run && this.run.running); }

  prepare({ asset = '', nodeUrl = '' }) {
    const w = this.w;
    w.auth.disarm();
    if (!ASSETS.has(asset)) return Promise.reject(new Error('Bad asset'));
    if (!w.unlocked) return Promise.reject(new Error('Wallet is locked — enter your PIN'));
    return w._serial(async () => {
      if (this.running) throw new Error('Your coins are already being combined');
      await w._clearPrepared();
      w._ready();
      const c = this.run = new Combiner((m, p) => this._call(m, p), asset);
      this.onAwake(true);
      try {
        const ready = await this._first(c, nodeUrl || w.nodeUrl);
        if (this.run !== c) throw new Error('The wallet was closed');
        if (!ready) this.run = null;
      } catch (e) {
        if (this.run === c) this.run = null;
        throw e;
      } finally { this.onAwake(false); }
      if (!c.current) return { token: 'none', fee: '0', amount: '0', inputs: 0, coins: c.coins, batches: 0 };
      c.refusals = 0;
      c.token = crypto.randomBytes(16).toString('hex');
      c.at = Date.now();
      const p = c.current;
      return { token: c.token, fee: String(p.fee), amount: String(p.amount), inputs: p.inputs, coins: c.coins, batches: c.batches, ttlMs: REVIEW_TTL };
    });
  }

  async _first(c, node) {
    for (let tries = 0; ; tries++) {
      try {
        await this.w._connect(node, { fresh: tries > 0, timeout: tries ? 180 : 0 });
        return await this.w._busy(() => c.build());
      } catch (e) {
        if (!isOffline(e) || tries === MAX_FAILURES || this.run !== c) throw e;
        this.w.log('combine: first batch, trying again: ' + text(e));
        await new Promise((r) => setTimeout(r, this.retryMs * (tries + 1)));
        if (this.run !== c) throw e;
      }
    }
  }

  count() {
    const w = this.w;
    return w._serial(async () => {
      let most = { asset: 'ZPH', count: 0 };
      if (!w.open || w.scan || this.run) return most;
      for (const asset of ASSETS) {
        const count = Combiner.countSmall((await this._call('coins', { asset })).amounts);
        if (count > most.count) most = { asset, count };
      }
      return most;
    });
  }

  start({ token = '' }) {
    const w = this.w;
    if (!w.unlocked) { w.auth.disarm(); return Promise.reject(new Error('Wallet is locked — enter your PIN')); }
    if (!w.auth.consume()) return Promise.reject(new Error('Send not authorized — enter your PIN again'));
    return w._serial(async () => {
      const c = this.run, a = Buffer.from(String(token)), b = Buffer.from((c && c.token) || '');
      if (!w.open || !c || c.running || !b.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new Error('This is no longer ready — press Combine Coins again');
      }
      if (Date.now() - c.at > REVIEW_TTL) { await w._clearPrepared(); throw new Error('This review expired — press Combine Coins again'); }
      c.running = true;
      c.token = '';
      this.onAwake(true);
      w.log('combine started: ' + c.coins + ' coins, about ' + c.batches + ' batches');
      this._event(c, 'start');
      this._next(c);
      return { ok: true, id: c.id };
    });
  }

  stop() {
    if (this.run) this.run.stopping = true;
    if (this.waiting) this.waiting();
    return { ok: true };
  }

  close() {
    const c = this.run;
    this.run = null;
    if (c && c.running) this._end(c, 'stopped');
  }

  quit() { if (this.run && this.run.sending) this.stop(); else this.close(); }

  sleep(on) {
    const c = this.run, now = Date.now();
    if (c) {
      c.failingSince = 0;
      if (!on && this.asleep && c.firstAt) c.firstAt += now - Math.max(this.sleptAt, c.firstAt);
    }
    if (on && !this.asleep) this.sleptAt = now;
    this.asleep = on;
  }

  dropReview() {
    if (!this.run || this.run.running) return false;
    this.run = null;
    return true;
  }

  cleared() { if (!this.dropReview() && this.run) this.run.current = null; }

  _call(m, p) {
    if (this.w.wiped) throw new Final('The wallet was closed');
    return this.w._call(m, p);
  }

  _next(c, ms = 0) {
    const go = () => { this.w._serial(() => this._step(c)).catch((e) => this.w.log('combine: ' + text(e))); };
    if (!ms) return go();
    const wake = () => { clearTimeout(t); if (this.waiting === wake) this.waiting = null; go(); };
    const t = setTimeout(wake, ms);
    this.waiting = wake;
  }

  async _rest(c) {
    if (c.current) { try { await this.w.engine.call('discard_prepared'); } catch (_) {} }
    c.current = null;
    c.failures = 1;
    this._next(c, this.waitMs);
  }

  async _step(c) {
    const w = this.w;
    if (this.run !== c) return;
    if (!w.open || c.stopping) return this._end(c, 'stopped');
    if (this.asleep) return this._rest(c);
    if (w.prepared && Date.now() - w.prepared.at < SEND_REVIEW_TTL) return this._next(c, this.waitMs);
    c.sending = false;
    let txs;
    try {
      await w._connect(w.nodeUrl, { fresh: c.failures > 0, timeout: c.failures > 1 ? 180 : 0 });
      const ready = c.current || await w._busy(() => c.build());
      if (this.run !== c) return;
      if (!ready) return this._end(c, c.unsure && !c.sent ? 'unsure' : 'done');
      if (this.asleep) return this._rest(c);
      c.sending = true;
      txs = (await this._call('relay_prepared')).txs;
    } catch (e) {
      if (this.run !== c) return;
      const why = text(e);
      if (c.sending) {
        c.sending = false;
        const refused = isDecoyRefusal(e, c.current);
        if (refused) {
          try { await this._call('abandon', { txid: c.current.hash }); } catch (f) {
            w.log('combine: refused coins not freed: ' + text(f));
            if (this.run !== c) return;
            c.unanswered();
            return this._end(c, 'unsure', why);
          }
          if (this.run !== c) return;
          try { c.smaller(c.current.inputs); } catch (f) { return this._end(c, 'error', text(f)); }
          w.log('combine: the node refused the batch, making smaller ones');
          return this._next(c);
        }
        if (!e.answered || MAY_BE_SENT.has(e.code)) {
          c.unanswered();
          if (!e.answered || c.unsureInARow === MAX_UNSURE) return this._end(c, 'unsure', why);
          w.log('combine: no clear answer for a batch, leaving its coins alone: ' + why);
          this._event(c, 'batch');
          return this._next(c, this.waitMs);
        }
        c.current = null;
      }
      if (c.current) { try { await w.engine.call('discard_prepared'); } catch (_) {} }
      c.current = null;
      if (this.run !== c) return;
      if (e instanceof Final) return this._end(c, 'error', why);
      if (c.stopping) return this._end(c, 'stopped');
      c.failures++;
      if (!isOffline(e)) c.errors++;
      c.failingSince = c.failingSince || Date.now();
      const giveUp = isOffline(e) ? Date.now() - c.failingSince > this.offlineMs : c.errors > MAX_FAILURES;
      if (giveUp && !this.asleep) return this._end(c, 'error', why);
      w.log('combine problem, trying again: ' + why);
      if (c.failures >= MAX_FAILURES) this._event(c, 'waiting', why);
      return this._next(c, Math.min(this.retryMs * c.failures, LONGEST_WAIT_MS));
    }
    if (this.run !== c) return;
    c.sentBatch(txs);
    c.sending = false;
    this._event(c, 'batch');
    this._next(c, this.waitMs);
  }

  _end(c, state, why = '') {
    if (this.run === c) this.run = null;
    if (!c.running) return;
    c.running = false;
    this.onAwake(false);
    this.w.log('combine ' + state + ': ' + c.joined + ' coins in ' + c.sent + ' batches' + (why ? ' · ' + why : ''));
    this._event(c, state, why);
  }

  _event(c, state, message = '') {
    const e = {
      type: 'combine', state, message, id: c.id, asset: c.asset, sent: c.sent, batches: Math.max(c.batches, c.sent), joined: c.joined,
      coins: c.coins, fees: String(c.fees), amount: String(c.amount), hashes: c.hashes.slice(), refusals: c.refusals,
      parts: { ...c.parts }, unsure: c.unsure, handled: c.handled, leftMs: c.leftMs(),
    };
    this.onEvent(e);
    if (!this.w.wiped) this.w.emit(e);
  }
}

module.exports = { Combine };
