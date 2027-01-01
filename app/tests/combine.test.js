'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { WalletPlugin } = require('../src/main/wallet');
const { Combine } = require('../src/main/combine');
const { NativeAuth } = require('../src/core/auth');

const engineError = (message, code) => Object.assign(new Error(message), { answered: true, code });
const refused = (hash) => engineError('Broadcast status uncertain: the relay of ' + hash + ' is uncertain (the daemon received it and answered Failed tx sanity check failed); do not retry it automatically', 16);
const TOO_FEW = /Too few ZRS coins on the network to mix yours with right now\. Your coins are safe, try again later/;

class FakeEngine extends EventEmitter {
  constructor(coins, o = {}) {
    super();
    Object.assign(this, { coins: coins.map(BigInt), nodeTakes: 1e9, walletTakes: 1e9, feePerCoin: 1n, relayed: [], built: [], calls: [], prepared: null, held: {}, hook: null }, o);
  }
  async call(m, p) {
    this.calls.push(m);
    if (this.hook) await this.hook(m, p);
    if (m === 'coins') return { amounts: this.free().map(String) };
    if (m === 'abandon') { assert.ok(this.held[p.txid], 'abandons only what was refused'); delete this.held[p.txid]; this.abandoned = (this.abandoned || 0) + 1; }
    if (m === 'discard_prepared') this.prepared = null;
    if (m === 'prepare_txs') { this.prepared = { send: true }; return { fee: '1', amount: '1', count: 1 }; }
    if (m === 'prepare_combine') {
      this.prepared = null;
      const below = p.below ? BigInt(p.below) : null;
      const free = this.free().sort((a, b) => (a < b ? 1 : -1)), big = below === null ? 0 : free.filter((a) => a >= below).length;
      assert.ok(BigInt(p.spare) > 0n);
      const picked = free.slice(Math.min(big, 3)).slice(0, p.max);
      if (picked.length < 2) throw engineError('Nothing to combine', 0);
      this.built.push(picked.length);
      if (picked.length > this.walletTakes) throw engineError('transaction: transaction would be too big', 14);
      const fee = this.feePerCoin * BigInt(picked.length);
      this.prepared = { picked, hash: String(this.built.length).padStart(64, '0') };
      return { fee: String(fee), amount: String(picked.reduce((a, b) => a + b, 0n) - fee), count: 1, inputs: picked.length, left: 0, hash: this.prepared.hash };
    }
    if (m === 'relay_prepared') {
      const t = this.prepared;
      this.prepared = null;
      if (!t) throw new Error('This send is no longer ready');
      if (t.send) return { txs: [{ hash: 'f'.repeat(64) }] };
      if (t.picked.length > this.nodeTakes) { this.held[t.hash] = t.picked; throw refused(t.hash); }
      for (const a of t.picked) this.coins.splice(this.coins.indexOf(a), 1);
      this.relayed.push(t.picked);
      return { txs: [{ hash: t.hash, fee: '1' }] };
    }
    return {};
  }
  free() { const left = this.coins.slice(); for (const a of Object.values(this.held).flat()) left.splice(left.indexOf(a), 1); return left; }
}

const made = [];
test.afterEach(() => { for (const w of made.splice(0)) { w.combine.sleep(false); w.combine.close(); } });
async function until(what, ok) {
  for (const end = Date.now() + 20_000; !(await ok());) {
    if (Date.now() > end) throw new Error('waited too long for: ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function make(coins, o = {}) {
  const engine = new FakeEngine(coins, o), events = [], all = [], awake = [];
  let armed = 0, done;
  const finished = new Promise((r) => { done = r; });
  const auth = { s: { get: () => null, set() {} }, disarm() { armed = 0; }, consume() { const a = armed; armed = 0; return a > 0; }, clear() {} };
  const vault = { get: () => null, set() {}, update() {}, clear() {}, remove() {} };
  const isEnd = (e) => !['start', 'batch', 'waiting'].includes(e.state);
  const w = new WalletPlugin({
    engine, gateway: { localBase: async (u) => u }, tor: null, auth, vault, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cmb-')),
    emit: (e) => events.push(e), log() {},
  });
  w.combine = new Combine(w, { onEvent: (e) => { all.push(e); if (isEnd(e)) done(e); }, onAwake: (on) => awake.push(on), retryMs: 1, waitMs: 1, offlineMs: o.offlineMs || 1e9 });
  w._unlocked = true;
  w.open = true;
  w.nodeUrl = 'https://node';
  made.push(w);
  return { w, engine, events, all, awake, finished, arm: () => { armed++; } };
}
async function run(t, asset = 'ZRS') {
  const r = await t.w.prepareCombine({ asset });
  t.arm();
  await t.w.startCombine({ token: r.token });
  return r;
}
const last = (a) => a[a.length - 1];

test('combine: ten coins go in one batch, confirmed first, and end as done', async () => {
  const t = make(Array(10).fill(1000));
  const r = await run(t);
  assert.deepStrictEqual([r.inputs, r.coins, r.batches, r.fee, r.amount], [10, 10, 1, '10', '9990']);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.sent, e.joined, e.fees, e.amount, e.refusals], ['done', 1, 10, '10', '9990', 0]);
  assert.deepStrictEqual(t.events.map((x) => x.state), ['start', 'batch', 'done']);
});

test('combine: a node that takes 5 or 2 coins gets smaller batches, without a second confirmation', async () => {
  for (const [takes, sizes] of [[5, [5, 5]], [2, [2, 2, 2, 2, 2]]]) {
    const t = make(Array(10).fill(1000), { nodeTakes: takes });
    await run(t);
    const e = await t.finished;
    assert.strictEqual(e.state, 'done');
    assert.deepStrictEqual(t.engine.relayed.map((x) => x.length), sizes);
    assert.strictEqual(e.joined, 10);
    assert.ok(e.refusals > 0);
  }
});

test('combine: a transaction that gets too big is built smaller, already for the review', async () => {
  const t = make(Array(140).fill(1000), { walletTakes: 60 });
  const r = await run(t);
  assert.deepStrictEqual([r.inputs, r.batches], [35, 4]);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined, e.refusals], ['done', 140, 0], 'no failed ones');
});

test('combine: coins of a refused batch are freed before the next one, and if that fails the run ends as unsure', async () => {
  const t = make(Array(10).fill(1000), { nodeTakes: 5 });
  await run(t);
  assert.strictEqual((await t.finished).state, 'done');
  assert.strictEqual(t.engine.abandoned, 1);
  const u = make(Array(10).fill(1000), { nodeTakes: 5 });
  u.engine.hook = (m) => { if (m === 'abandon') throw engineError('wallet file: No space left on device', 10); };
  await run(u);
  const e = await u.finished;
  assert.deepStrictEqual([e.state, u.engine.relayed.length], ['unsure', 0]);
});

test('combine: a batch that surely was not sent is tried again', async () => {
  const t = make(Array(10).fill(1000));
  let fail = 1;
  t.engine.hook = (m) => { if (m === 'relay_prepared' && fail-- > 0) throw engineError('daemon: connection refused', 11); };
  await run(t);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.sent, e.refusals], ['done', 1, 0]);
});

test('combine: a third refusal at two coins stops the run and spends nothing', async () => {
  const t = make(Array(10).fill(1000), { nodeTakes: 1 });
  await run(t);
  const e = await t.finished;
  assert.strictEqual(e.state, 'error');
  assert.match(e.message, TOO_FEW);
  assert.deepStrictEqual(t.engine.built, [10, 5, 2, 2, 2]);
  assert.deepStrictEqual([e.sent, e.fees, t.engine.coins.length], [0, '0', 10]);
});

test('combine: 5,000 small coins go 120 at a time and the big ones stay as they are', async () => {
  const big = [900000, 5000000, 70000000];
  const t = make([...Array(5000).fill(0).map((_, i) => 1000 + (i % 500)), ...big]);
  const r = await run(t, 'ZPH');
  assert.deepStrictEqual([r.inputs, r.coins, r.batches], [20, 5000, 43]);
  const e = await t.finished;
  assert.strictEqual(e.state, 'done');
  assert.ok(t.engine.relayed.every((b) => b.length <= 144));
  assert.ok(e.sent <= 43);
  assert.deepStrictEqual(t.engine.coins.filter((a) => a > 2000n).map(Number), big);
  assert.ok(5000 - e.joined < 10);
});

test('combine: results that unlock during a long run are not joined again', async () => {
  const t = make(Array(10).fill(1000), { nodeTakes: 2 });
  t.engine.hook = (m) => { if (m === 'coins' && t.engine.relayed.length) t.engine.coins.push(1998n); };
  await run(t);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined], ['done', 10]);
});

test('combine: Stop finishes the batch that is being sent and sends no other', async () => {
  const t = make(Array(600).fill(1000));
  t.engine.hook = (m) => { if (m === 'relay_prepared' && t.engine.relayed.length === 1) t.w.stopCombine(); };
  await run(t);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.sent, t.engine.relayed.length], ['stopped', 2, 2]);
});

test('combine: deleting the wallet during a run ends it at once, also for a wallet opened right after', async () => {
  const t = make(Array(600).fill(1000));
  let wiped;
  t.engine.hook = async (m) => {
    if (m !== 'prepare_combine' || t.engine.relayed.length !== 1 || wiped) return;
    wiped = t.w.wipe();
    t.w._serial(async () => { t.w.wiped = false; t.w.open = true; });
  };
  await run(t);
  assert.strictEqual((await t.finished).state, 'stopped');
  await wiped;
  await new Promise((r) => setTimeout(r, 50));
  await t.w._serial(async () => {});
  assert.strictEqual(t.engine.relayed.length, 1);
  assert.strictEqual(last(t.events).state, 'batch', 'the page may show another wallet: no event');
  assert.strictEqual(last(t.all).state, 'stopped');
});

test('combine: closing the wallet ends the run', async () => {
  const t = make(Array(600).fill(1000));
  await run(t);
  await t.w.closeWallet();
  assert.strictEqual((await t.finished).state, 'stopped');
  const n = t.engine.relayed.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(t.engine.relayed.length, n);
});

test('combine: a batch without a clear answer is left alone and the run goes on, its coins are never sent again', async () => {
  for (const answer of ['the relay of x is uncertain (timeout)', 'the relay of x is uncertain (the daemon received it and answered Failed double spend)']) {
    const t = make(Array(600).fill(1000));
    let once = true;
    t.engine.hook = (m) => {
      if (m !== 'relay_prepared' || t.engine.relayed.length !== 1 || !once) return;
      once = false;
      t.engine.held[t.engine.prepared.hash] = t.engine.prepared.picked;
      throw engineError('Broadcast status uncertain: ' + answer, 16);
    };
    await run(t);
    const e = await t.finished;
    assert.deepStrictEqual([e.state, e.joined, e.unsure, e.handled, e.hashes.length], ['done', 480, 1, 600, e.sent + 1]);
    assert.strictEqual(Object.values(e.parts).reduce((x, y) => x + y), 600);
    assert.strictEqual(t.engine.coins.length, 120);
  }
});

test('combine: three unclear answers in a row, or an engine that stopped, end the run as unsure', async () => {
  for (const [err, tries] of [[() => engineError('Broadcast status uncertain: timeout', 16), 4], [() => new Error('Wallet engine stopped'), 2]]) {
    const t = make(Array(1200).fill(1000));
    t.engine.hook = (m) => {
      if (m !== 'relay_prepared' || t.engine.relayed.length !== 1) return;
      t.engine.held[t.engine.prepared.hash] = t.engine.prepared.picked;
      throw err();
    };
    await run(t);
    const e = await t.finished;
    assert.deepStrictEqual([e.state, e.sent, e.unsure], ['unsure', 1, tries - 1]);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(t.engine.calls.filter((m) => m === 'relay_prepared').length, tries);
  }
});

test('combine: a quick first batch, then full ones, and only the three biggest coins stay apart', async () => {
  const big = [14, 15, 16, 17, 18, 500].map((x) => x * 1e6);
  const t = make([...Array(1000).fill(1000), ...big]);
  const r = await run(t, 'ZPH');
  assert.deepStrictEqual([r.inputs, r.coins, r.batches], [20, 1003, 10]);
  const e = await t.finished;
  assert.strictEqual(e.state, 'done');
  assert.deepStrictEqual(t.engine.relayed.slice(0, 2).map((x) => x.length), [20, 120]);
  assert.deepStrictEqual(t.engine.coins.filter((a) => a > 2000n).map(Number), big.slice(3));
  assert.strictEqual(e.handled, e.joined);
});

test('combine: a lock while the first batch is being built or under review keeps it, and it still needs the PIN', async () => {
  const t = make(Array(600).fill(1000));
  t.w.selfTestPassed = true;
  const call = t.engine.call.bind(t.engine);
  t.engine.call = (m, p) => (m === 'info' ? Promise.resolve({ address: 'ZEPHYRme', viewKey: 'v', viewOnly: false }) : call(m, p));
  let locked = false;
  t.engine.hook = async (m) => { if (m === 'prepare_combine' && !locked) { locked = true; await t.w.lock(); } };
  const pending = t.w.prepareCombine({ asset: 'ZPH' });
  const open = t.w.openWallet({ config: { mnemonic: 'x' }, expectAddress: 'ZEPHYRme' });
  const r = await pending;
  await open;
  assert.strictEqual(r.inputs, 20);
  assert.deepStrictEqual(t.awake, [true, false]);
  await t.w.lock();
  t.arm(); await assert.rejects(t.w.startCombine({ token: r.token }), /locked/);
  t.w._unlocked = true;
  await assert.rejects(t.w.startCombine({ token: r.token }), /not authorized/);
  t.arm(); await t.w.startCombine({ token: r.token });
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined, t.engine.built.length], ['done', 600, e.sent]);
  assert.deepStrictEqual(t.awake, [true, false, true, false]);
});

test('combine: a lost connection is waited out, and Stop works at once meanwhile', async () => {
  const t = make(Array(600).fill(1000));
  let down = 12;
  t.engine.hook = (m) => { if (m === 'prepare_combine' && t.engine.relayed.length === 2 && down-- > 0) throw engineError('daemon: no connection', 11); };
  await run(t);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined], ['done', 600]);
  assert.ok(t.events.some((x) => x.state === 'waiting'));
  const u = make(Array(600).fill(1000));
  u.engine.hook = (m) => { if (m === 'prepare_combine' && u.engine.relayed.length === 1) { u.w.combine.retryMs = 60_000; throw engineError('daemon: no connection', 11); } };
  await run(u);
  await until('the wait', () => u.w.combine.run && u.w.combine.run.failures === 1 && u.w.combine.waiting);
  u.w.stopCombine();
  assert.deepStrictEqual([(await u.finished).state, u.engine.relayed.length], ['stopped', 1]);
});

test('combine: a connection that was already gone before a long sleep still gets its full waiting time after waking up', async () => {
  const t = make(Array(600).fill(1000), { offlineMs: 40 });
  let down = 2;
  t.engine.hook = (m) => {
    if (m !== 'prepare_combine' || t.engine.relayed.length !== 1 || down === 0) return;
    if (down-- === 2) t.w.combine.sleep(true);
    throw engineError('daemon: no connection', 11);
  };
  await run(t);
  await until('a build that failed', () => down === 1 && t.w.combine.run && t.w.combine.run.failures === 1);
  await new Promise((r) => setTimeout(r, 80));
  t.w.combine.sleep(false);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined], ['done', 600]);
});

test('combine: the first batch is tried again when the connection drops, other errors are shown at once', async () => {
  const t = make(Array(10).fill(1000));
  let fail = 2;
  t.engine.hook = (m) => { if (m === 'prepare_combine' && fail-- > 0) throw engineError('daemon: no connection', 11); };
  assert.strictEqual((await t.w.prepareCombine({ asset: 'ZRS' })).inputs, 10);
  const u = make(Array(10).fill(1000));
  u.engine.hook = (m) => { if (m === 'prepare_combine') throw engineError('wallet file: No space left on device', 10); };
  await assert.rejects(u.w.prepareCombine({ asset: 'ZRS' }), /No space left/);
  assert.deepStrictEqual([u.engine.calls.filter((m) => m === 'prepare_combine').length, u.w.combine.run], [1, null]);
});

test('combine: small coins are counted for the offer on Home, never during a run or a scan', async () => {
  const t = make([...Array(300).fill(1000), 9e9]);
  assert.deepStrictEqual(await t.w.countSmallCoins(), { asset: 'ZPH', count: 300 });
  t.w._scan = { hold: true };
  assert.strictEqual((await t.w.countSmallCoins()).count, 0);
  t.w._scan = null;
  await run(t);
  assert.strictEqual((await t.w.countSmallCoins()).count, 0);
  await t.finished;
});

test('combine: a failed build is tried again on a fresh connection, a few times', async () => {
  const t = make(Array(600).fill(1000));
  let fail = 2;
  t.engine.hook = (m) => { if (m === 'prepare_combine' && t.engine.relayed.length && fail-- > 0) throw new Error('no connection to daemon'); };
  await run(t);
  assert.strictEqual((await t.finished).state, 'done');
  const u = make(Array(600).fill(1000), { offlineMs: 20 });
  u.engine.hook = (m) => { if (m === 'prepare_combine' && u.engine.relayed.length) throw new Error('no connection to daemon'); };
  await run(u);
  const e = await u.finished;
  assert.deepStrictEqual([e.state, e.sent, e.message], ['error', 1, 'no connection to daemon']);
});

test('combine: a fee jump above what was confirmed stops the run before anything is sent for it', async () => {
  const t = make(Array(600).fill(1000));
  t.engine.hook = (m) => { if (t.engine.relayed.length === 1) t.engine.feePerCoin = 4n; };
  await run(t);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.sent], ['error', 1]);
  assert.match(e.message, /fee went up a lot/);
  assert.strictEqual(t.engine.prepared, null);
});

test('combine: nothing starts without a one-time grant, the token of the review and an unlocked wallet', async () => {
  const t = make(Array(10).fill(1000));
  await assert.rejects(t.w.prepareCombine({ asset: 'ZEPH' }), /Bad asset/);
  let r = await t.w.prepareCombine({ asset: 'ZRS', address: 'someone else' });
  await assert.rejects(t.w.startCombine({ token: r.token }), /not authorized/);
  t.arm(); await assert.rejects(t.w.startCombine({ token: 'x'.repeat(32) }), /no longer ready/);
  await assert.rejects(t.w.startCombine({ token: r.token }), /not authorized/);
  t.arm(); await assert.rejects(t.w.relayPrepared({ token: r.token }), /no longer ready/);
  t.w.combine.run.at -= 31 * 60_000;
  t.arm(); await assert.rejects(t.w.startCombine({ token: r.token }), /expired/);
  r = await t.w.prepareCombine({ asset: 'ZRS' });
  await t.w.prepareTxs({ txConfigJson: '{}' });
  t.arm(); await assert.rejects(t.w.startCombine({ token: r.token }), /no longer ready/);
  assert.strictEqual(t.engine.relayed.length, 0);
});

test('combine: the real PIN check gives one grant, and it covers one run', async () => {
  const mem = {}, s = { get: (k) => (k in mem ? mem[k] : null), set: (k, v) => { mem[k] = v; }, update: (o) => Object.assign(mem, o), clear() {} };
  const t = make(Array(600).fill(1000));
  t.w.auth = new NativeAuth(s, () => false);
  assert.ok(t.w.auth.enroll('482915', '').ok);
  const r = await t.w.prepareCombine({ asset: 'ZRS' });
  assert.strictEqual(t.w.authorizeSend({ pin: '111222' }).ok, false);
  await assert.rejects(t.w.startCombine({ token: r.token }), /not authorized/);
  assert.ok(t.w.authorizeSend({ pin: '482915' }).ok);
  await t.w.startCombine({ token: r.token });
  await t.w.lock();
  const e = await t.finished;
  assert.strictEqual(e.state, 'done');
  assert.ok(e.sent > 1);
  assert.strictEqual(t.w.auth.consume(), false);
});

test('combine: a send under review goes first, and both get through', async () => {
  const t = make(Array(600).fill(1000));
  await run(t);
  const s = await t.w.prepareTxs({ txConfigJson: '{}' });
  const n = t.engine.relayed.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(t.engine.relayed.length, n);
  t.arm();
  assert.strictEqual((await t.w.relayPrepared({ token: s.token })).txs[0].hash, 'f'.repeat(64));
  const e = await t.finished;
  assert.strictEqual(e.state, 'done');
});

test('combine: no rescan and no second run meanwhile, and coins worth less than the fee say so', async () => {
  const t = make(Array(600).fill(1000));
  await run(t);
  await assert.rejects(t.w.rescanWallet({}), /being combined/);
  await assert.rejects(t.w.prepareCombine({ asset: 'ZPH' }), /already being combined/);
  await t.finished;
  const u = make([5, 5]);
  u.engine.hook = (m) => { if (m === 'prepare_combine') throw new Error('Transaction cannot pay for itself'); };
  await assert.rejects(u.w.prepareCombine({ asset: 'ZRS' }), /worth less than the network fee/);
  assert.strictEqual((await make([5]).w.prepareCombine({ asset: 'ZRS' })).inputs, 0);
});

test('combine: sleep holds the run back, and it goes on after waking up without sending anything twice', async () => {
  const t = make(Array(600).fill(1000));
  let slept = false;
  t.engine.hook = async (m) => {
    if (m !== 'prepare_combine' || t.engine.relayed.length !== 1 || slept) return;
    slept = true;
    t.w.combine.sleep(true);
  };
  let builtAfter = 0;
  await run(t);
  await until('the batch built before the sleep to be dropped', () => slept && t.engine.prepared === null && t.engine.calls.lastIndexOf('discard_prepared') > t.engine.calls.lastIndexOf('prepare_combine'));
  builtAfter = t.engine.built.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(t.engine.built.length, builtAfter, 'nothing is built while asleep');
  assert.strictEqual(t.engine.relayed.length, 1);
  assert.strictEqual(t.engine.prepared, null, 'the batch built before the sleep is dropped');
  assert.ok(t.w.combine.running);
  t.w.combine.sleep(false);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.sent, e.joined], ['done', 6, 600]);
});

test('combine: a network that is gone during sleep does not end the run', async () => {
  const t = make(Array(600).fill(1000));
  let down = false;
  t.engine.hook = (m) => {
    if (m !== 'prepare_combine') return;
    if (t.engine.relayed.length === 1 && !down) { down = true; t.w.combine.sleep(true); }
    if (t.w.combine.asleep) throw new Error('no connection to daemon');
  };
  await run(t);
  await until('a build that failed', () => down && t.w.combine.run && t.w.combine.run.failures > 0);
  assert.ok(t.w.combine.running);
  t.w.combine.sleep(false);
  assert.strictEqual((await t.finished).state, 'done');
});

test('combine: quitting while a batch is being built sends nothing more, one on its way is still saved', async () => {
  for (const [at, sent] of [['prepare_combine', 1], ['relay_prepared', 2]]) {
    const t = make(Array(600).fill(1000));
    let quit, saves = 0;
    t.engine.hook = (m) => {
      if (m === 'close') saves++;
      if (m === at && t.engine.relayed.length === 1 && !quit) { saves = 0; quit = t.w.shutdown(); }
    };
    await run(t);
    const e = await t.finished;
    await quit;
    assert.deepStrictEqual([e.state, t.engine.relayed.length], ['stopped', sent], at);
    assert.ok(saves > 0, at);
    assert.strictEqual(e.sent, sent, at);
  }
});

test('combine: the page opening the same wallet again after a failed sync does not end the run', async () => {
  const t = make(Array(600).fill(1000));
  t.w.selfTestPassed = true;
  const call = t.engine.call.bind(t.engine);
  t.engine.call = (m, p) => (m === 'info' ? Promise.resolve({ address: 'ZEPHYRme', viewKey: 'v', viewOnly: false }) : call(m, p));
  await run(t);
  const r = await t.w.openWallet({ config: { mnemonic: 'x', server: { uri: 'https://other' } }, expectAddress: 'ZEPHYRme' });
  assert.deepStrictEqual([r.address, t.w.nodeUrl], ['ZEPHYRme', 'https://other']);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined], ['done', 600]);
});

test('combine: locking with an expired send review open does not discard the batch that is being built', async () => {
  const t = make(Array(10).fill(1000));
  const r = await t.w.prepareCombine({ asset: 'ZRS' });
  t.arm();
  t.engine.hook = async (m) => { if (m === 'relay_prepared') await t.w.lock(); };
  const started = t.w.startCombine({ token: r.token });
  t.w.prepared = { token: 'x', at: Date.now() - 200_000 };
  await started;
  assert.strictEqual((await t.finished).state, 'done');
});

test('combine: a run whose only batch got no clear answer ends as unsure, not as done', async () => {
  const t = make(Array(10).fill(1000));
  t.engine.hook = (m) => {
    if (m !== 'relay_prepared') return;
    t.engine.held[t.engine.prepared.hash] = t.engine.prepared.picked;
    throw engineError('Broadcast status uncertain: timeout', 16);
  };
  await run(t);
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.sent, e.unsure, e.hashes.length], ['unsure', 0, 1, 1]);
});

test('combine: one other error after a long outage does not end the run', async () => {
  const t = make(Array(600).fill(1000));
  let n = 0;
  t.engine.hook = (m) => { if (m === 'prepare_combine' && t.engine.relayed.length === 2 && n++ < 7) throw engineError('problem', n < 7 ? 11 : 10); };
  await run(t);
  assert.strictEqual((await t.finished).state, 'done');
});

test('combine: a sleep between two tries counts neither as waiting time nor for the time left', async () => {
  const t = make(Array(600).fill(1000), { offlineMs: 200 });
  let down = 2;
  t.engine.hook = (m) => {
    if (m !== 'prepare_combine' || t.engine.relayed.length !== 2 || down === 0) return;
    if (down-- === 2) t.w.combine.retryMs = 300; else t.w.combine.retryMs = 1;
    throw engineError('daemon: no connection', 11);
  };
  await run(t);
  await until('the wait', () => t.w.combine.run && t.w.combine.run.failingSince && t.w.combine.waiting);
  const c = t.w.combine.run, first = c.firstAt;
  t.w.combine.sleep(true);
  await new Promise((r) => setTimeout(r, 100));
  t.w.combine.sleep(false);
  assert.ok(c.firstAt - first >= 95, 'the sleep is not counted as work');
  const e = await t.finished;
  assert.deepStrictEqual([e.state, e.joined], ['done', 600]);
});
