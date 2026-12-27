'use strict';
// Combine Coins: joins the small coins of one asset into fewer, bigger ones at the wallet's own address, one
// transaction of about 120 coins at a time. Confirmed once. Each batch is one job on the wallet's queue
// (wallet.js), so other wallet work gets its turn in between, and locking doesn't stop it.
//
// wallet2 and the node both refuse a transaction when more than a fifth of its decoys repeat. That happens with many
// coins of an asset that few people use, such as ZRS. The batches then get smaller, and that check is never turned off.

const crypto = require('crypto');

const MAX_COINS = 144;   // what one transaction holds
const BATCH = 120;
const ASSETS = new Set(['ZPH', 'ZSD', 'ZRS', 'ZYS']);
const REVIEW_TTL = 180_000;
const MAX_FAILURES = 3;

const text = (e) => String((e && e.message) || e);
const isDecoyRefusal = (e) => /anity check failed/.test(text(e));
const sum = (a) => a.reduce((x, y) => x + y, 0n);
const max = (a, b) => (a > b ? a : b);

/** Ends the run; trying again wouldn't help. */
class Final extends Error {}

/** One run: decides which coins go into the next batch. */
class Combiner {
  constructor(call, asset) {
    this.call = call;
    this.asset = asset;
    this.id = crypto.randomBytes(8).toString('hex');
    this.size = BATCH;
    this.lastTries = 3;
    this.resized = false;
    this.limit = 0n;                       // coins from this amount on are left alone; 0 = join everything
    this.firstFee = this.feePerCoin = null;   // of the first batch, the one that was confirmed
    this.current = null;                   // built, not sent
    this.coins = this.batches = 0;         // the whole job, estimated at the start
    this.sent = this.joined = this.failures = this.refusals = 0;
    this.fees = this.amount = 0n;
    this.hashes = [];
    this.running = this.stopping = this.sending = false;
  }

  /** Builds the next batch into `current`. False when there is nothing left to join. */
  async build() {
    this.current = null;
    if (this.coins && this.joined >= this.coins) return false;   // the confirmed job is done; its results may unlock meanwhile
    const all = (await this.call('coins', { asset: this.asset })).amounts.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (!this.coins) this.limit = Combiner.limitFor(all);
    const small = this.limit ? all.filter((a) => a < this.limit) : all;
    if (small.length < (this.sent === 0 || this.size < BATCH ? 2 : 10)) return false;
    if (!this.coins) {
      this.coins = small.length;
      this.batches = small.length <= MAX_COINS ? 1 : Math.ceil(small.length / this.size);
    }
    if (this.resized) this.batches = this.sent + Math.ceil(small.length / this.size);
    this.resized = false;
    const most = this.size === BATCH && small.length <= MAX_COINS ? MAX_COINS : this.size;
    let p;
    try {
      p = await this.call('prepare_combine', { asset: this.asset, max: most, ...(this.limit ? { below: String(this.limit) } : {}) });
    } catch (e) {
      if (isDecoyRefusal(e)) { this.smaller(Math.min(most, small.length)); return this.build(); }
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
    this.hashes.push((txs && txs[0] && txs[0].hash) || c.hash);
    this.joined += c.inputs;
    this.fees += c.fee;
    this.amount += c.amount;
    this.sent++;
    this.failures = 0;
  }

  /** A batch of `used` coins repeated its decoys too much. Nothing was sent and its coins are free. */
  smaller(used) {
    this.current = null;
    this.refusals++;
    if (used <= 2 && --this.lastTries === 0) {
      throw new Final('Too few ' + this.asset + ' coins on the network to mix yours with right now. Your coins are safe, try again later');
    }
    this.size = Math.max(2, Math.floor(Math.min(this.size, used) / 2));
    this.resized = true;
  }

  /** Anything worth more than about five average small coins is big. With few coins there is no limit. */
  static limitFor(sorted) {
    if (sorted.length <= MAX_COINS) return 0n;
    return max(sum(sorted.slice(0, BATCH)) / 20n, sorted[BATCH - 1] + 1n);   // 5 x the average of the smallest 120
  }
}

/** Runs combines for a WalletPlugin (wallet.js), with the same one-time PIN or fingerprint grant as a send. */
class Combine {
  constructor(wallet, { onEvent = () => {}, retryMs = 3000, waitMs = 1000 } = {}) {
    this.w = wallet;
    this.onEvent = onEvent;
    this.retryMs = retryMs;
    this.waitMs = waitMs;
    this.run = null;
    this.asleep = false;
  }

  get running() { return !!(this.run && this.run.running); }

  /** Builds the first batch for the confirm screen. Nothing is sent. */
  prepare({ asset = '', nodeUrl = '' }) {
    const w = this.w;
    w.auth.disarm();
    if (!ASSETS.has(asset)) return Promise.reject(new Error('Bad asset'));
    if (!w.unlocked) return Promise.reject(new Error('Wallet is locked — enter your PIN'));
    return w._serial(async () => {
      if (this.running) throw new Error('Your coins are already being combined');
      await w._clearPrepared();
      if (!w.open) throw new Error('No wallet');
      if (nodeUrl) await w._connect(nodeUrl);
      const c = new Combiner((m, p) => this._call(m, p), asset);
      if (!(await c.build())) return { token: 'none', fee: '0', amount: '0', inputs: 0, coins: c.coins, batches: 0 };
      c.refusals = 0;   // only tries after the confirmation count as failed
      c.token = crypto.randomBytes(16).toString('hex');
      c.at = Date.now();
      this.run = c;
      const p = c.current;
      return { token: c.token, fee: String(p.fee), amount: String(p.amount), inputs: p.inputs, coins: c.coins, batches: c.batches, ttlMs: REVIEW_TTL };
    });
  }

  /** One grant covers every batch of this run. */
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
      w.log('combine started: ' + c.coins + ' coins, about ' + c.batches + ' batches');
      this._event(c, 'start');
      this._next(c);
      return { ok: true, id: c.id };
    });
  }

  /** The batch that is being built or sent is still finished. */
  stop() {
    if (this.run) this.run.stopping = true;
    return { ok: true };
  }

  /** The wallet closes, is deleted or is replaced: nothing is sent after this. */
  close() {
    const c = this.run;
    this.run = null;
    if (c && c.running) this._end(c, 'stopped');
  }

  /** The app quits: a batch that is on its way is still finished and saved, but no other is sent. */
  quit() { if (this.run && this.run.sending) this.stop(); else this.close(); }

  /** While the computer sleeps, or has only just woken up, nothing is sent. The run then goes on by itself. */
  sleep(on) { this.asleep = on; }

  /** Drops a review that was not confirmed. True if there was one. */
  dropReview() {
    if (!this.run || this.run.running) return false;
    this.run = null;
    return true;
  }

  /** The engine's prepared transaction was discarded for something else: a run builds its batch again. */
  cleared() { if (!this.dropReview() && this.run) this.run.current = null; }

  _call(m, p) {
    if (this.w.wiped) throw new Final('The wallet was closed');
    return this.w.engine.call(m, p);
  }

  _next(c, ms = 0) {
    const go = () => { this.w._serial(() => this._step(c)).catch((e) => this.w.log('combine: ' + text(e))); };
    if (ms) setTimeout(go, ms); else go();
  }

  /** Waits for the computer to wake up. The batch is built again then, on a fresh link and with the fee of that time. */
  async _rest(c) {
    if (c.current) { try { await this.w.engine.call('discard_prepared'); } catch (_) {} }
    c.current = null;
    c.failures = 1;
    this._next(c, this.waitMs);
  }

  /** Builds a batch unless one is ready, and sends it. */
  async _step(c) {
    const w = this.w;
    if (this.run !== c) return;
    if (!w.open || c.stopping) return this._end(c, 'stopped');
    if (this.asleep) return this._rest(c);
    // The engine keeps one prepared transaction, so an open send review goes first.
    if (w.prepared && Date.now() - w.prepared.at < REVIEW_TTL) return this._next(c, this.waitMs);
    c.sending = false;
    let txs;
    try {
      if (c.current || c.failures) await w._connect(w.nodeUrl);   // the link may be minutes old
      const ready = c.current || await c.build();
      if (this.run !== c) return;
      if (!ready) return this._end(c, 'done');
      if (this.asleep) return this._rest(c);
      c.sending = true;
      txs = (await this._call('relay_prepared')).txs;
    } catch (e) {
      if (this.run !== c) return;
      const why = text(e);
      if (c.sending) {
        c.sending = false;
        if (!isDecoyRefusal(e)) return this._end(c, 'unsure', why);   // it may be out: never try again
        try { c.smaller(c.current.inputs); } catch (f) { return this._end(c, 'error', text(f)); }
        w.log('combine: the node refused the batch, making smaller ones');
        return this._next(c);
      }
      if (c.current) { try { await w.engine.call('discard_prepared'); } catch (_) {} }
      c.current = null;
      if (this.run !== c) return;
      if (e instanceof Final || c.stopping || (++c.failures > MAX_FAILURES && !this.asleep)) return this._end(c, 'error', why);
      w.log('combine problem, trying again: ' + why);
      return this._next(c, this.retryMs * c.failures);
    }
    if (this.run !== c) return;          // deleted meanwhile
    c.sentBatch(txs);
    try { await w._persist(); } catch (e) { w.log('combine: not saved yet: ' + text(e)); }
    if (this.run !== c) return;
    c.sending = false;
    this._event(c, 'batch');
    this._next(c, this.waitMs);          // lets the page read the new balance first
  }

  _end(c, state, why = '') {
    if (this.run === c) this.run = null;
    if (!c.running) return;
    c.running = false;
    this.w.log('combine ' + state + ': ' + c.joined + ' coins in ' + c.sent + ' batches' + (why ? ' · ' + why : ''));
    this._event(c, state, why);
  }

  _event(c, state, message = '') {
    const e = {
      type: 'combine', state, message, id: c.id, asset: c.asset, sent: c.sent, batches: Math.max(c.batches, c.sent), joined: c.joined,
      coins: c.coins, fees: String(c.fees), amount: String(c.amount), hashes: c.hashes.slice(), refusals: c.refusals,
    };
    if (state === 'unsure' && c.current && c.current.hash) e.unsure = c.current.hash;
    this.onEvent(e);
    if (!this.w.wiped) this.w.emit(e);   // the page may already show another wallet
  }
}

module.exports = { Combine, Combiner };
