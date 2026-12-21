'use strict';
// Background sync while locked, payment alerts and auto-lock (src/main/background.js).
const test = require('node:test');
const assert = require('node:assert');
const { BackgroundSync, PaymentAlerts, AutoLock } = require('../src/main/background');

const memStore = () => { let d = {}; return { get: (k) => (k in d ? d[k] : null), set: (k, v) => { d[k] = v; return true; }, clear: () => { d = {}; }, _d: () => d }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeWallet({ open = true } = {}) {
  return {
    open, syncs: 0, spends: 0, opened: [],
    async sync() { this.syncs++; return { ok: true, height: 1000 + this.syncs }; },
    async openLocked(a) { this.opened.push(a); this.open = true; return { ok: true, mode: 'view' }; },
    async prepareTxs() { this.spends++; }, async relayPrepared() { this.spends++; }, async authorizeSend() { this.spends++; },
  };
}

test('background sync runs only while locked, and never spends', async () => {
  let locked = true;
  const w = fakeWallet();
  const bg = new BackgroundSync({ wallet: w, enabled: () => true, isLocked: () => locked, sessionReady: () => true });
  await bg.tick(); await bg.tick();
  assert.strictEqual(w.syncs, 2);
  assert.strictEqual(bg.status.state, 'synced');
  locked = false;
  await bg.tick();
  assert.strictEqual(w.syncs, 2, 'no main-process sync while unlocked: the page syncs');
  bg.kick();
  assert.strictEqual(bg.timer, null);
  locked = true;
  bg.kick(5);
  await sleep(30);
  assert.strictEqual(w.syncs, 3, 'kick() on lock restarts the loop');
  assert.strictEqual(w.spends, 0);
  bg.stop();
});

test('background sync waits for the first PIN entry and respects the setting', async () => {
  let on = false, ready = false;
  const w = fakeWallet();
  const bg = new BackgroundSync({ wallet: w, enabled: () => on, isLocked: () => true, sessionReady: () => ready });
  on = true;
  await bg.tick();
  assert.strictEqual(w.syncs, 0, 'cold start, PIN not entered yet: nothing syncs');
  ready = true; on = false;
  await bg.tick();
  assert.strictEqual(w.syncs, 0, 'setting off');
  on = true;
  await bg.tick();
  assert.strictEqual(w.syncs, 1);
  w.open = false;
  await bg.tick();
  assert.strictEqual(w.syncs, 1, 'never opens a wallet itself');
  assert.strictEqual(bg.status.state, 'waiting');
  assert.deepStrictEqual(w.opened, []);
  bg.stop();
});

test('background sync backs off after errors', async () => {
  const w = fakeWallet();
  w.sync = async () => { throw new Error('node down'); };
  const bg = new BackgroundSync({ wallet: w, enabled: () => true, isLocked: () => true, sessionReady: () => true });
  await bg.tick();
  assert.strictEqual(bg.status.state, 'error');
  assert.strictEqual(bg.failures, 1);
  bg.stop();
});

function alerts(opts = {}) {
  const shown = [];
  const a = new PaymentAlerts({
    store: opts.store || memStore(), enabled: () => opts.enabled !== false, userIsLooking: () => !!opts.looking,
    notify: (n) => shown.push(n), debounce: 10, secret: () => (opts.secret === undefined ? Buffer.from('session-pw') : opts.secret),
  });
  return { a, shown };
}
const recv = (txid, height) => ({ type: 'outputReceived', txid, height });
const prog = (height, startHeight, endHeight) => ({ type: 'progress', height, startHeight, endHeight });

test('one alert per payment: mempool then confirmed alerts once, also after a restart', async () => {
  const store = memStore();
  const { a, shown } = alerts({ store });
  a.onEvent(prog(1000, 995, 1001));
  a.onEvent(recv('aa', -1));
  await sleep(30);
  a.onEvent(recv('aa', 1001));
  await sleep(30);
  assert.deepStrictEqual(shown, [1]);
  const again = alerts({ store });
  again.a.onEvent(recv('aa', 1001));
  await sleep(30);
  assert.deepStrictEqual(again.shown, []);
});

test('the stored list holds no txids, and without the session key nothing is stored', async () => {
  const store = memStore();
  const { a } = alerts({ store });
  a.onEvent(recv('deadbeef01', 5)); a.markOwn(['cafebabe02']);
  await sleep(30);
  const raw = JSON.stringify(store._d());
  assert.ok(store._d().seen.length === 1 && store._d().own.length === 1);
  assert.ok(!raw.includes('deadbeef01') && !raw.includes('cafebabe02'), 'only HMACs on disk');
  const other = alerts({ store, secret: Buffer.from('another-wallet') });   // different key: no match
  other.a.onEvent(recv('deadbeef01', 5)); await sleep(30);
  assert.deepStrictEqual(other.shown, [1]);
  const bare = memStore();
  const m = alerts({ store: bare, secret: null });
  m.a.onEvent(recv('x1', 5)); await sleep(30);
  assert.deepStrictEqual(m.shown, [1]);
  assert.deepStrictEqual(bare._d(), {}, 'memory only');
  m.a.onEvent(recv('x1', 6)); await sleep(30);
  assert.deepStrictEqual(m.shown, [1], 'still deduplicated in memory');
});

test('several payments at once give one alert', async () => {
  const { a, shown } = alerts();
  a.onEvent(recv('a1', 10)); a.onEvent(recv('a2', 10)); a.onEvent(recv('a3', 11));
  await sleep(30);
  assert.deepStrictEqual(shown, [3]);
});

test('change from our own send is not a payment', async () => {
  const { a, shown } = alerts();
  a.onEvent(recv('send1', 50));                          // change output of our send...
  a.onEvent({ type: 'outputSpent', txid: 'send1', height: 50 });
  a.markOwn(['send2']);
  a.onEvent(recv('send2', 51));
  await sleep(30);
  assert.deepStrictEqual(shown, []);
});

test('no alerts during a restore, a rescan or a long catch-up', async () => {
  const { a, shown } = alerts();
  a.restoring = true;
  a.onEvent(prog(500, 100, 1000)); a.onEvent(recv('old1', 400));
  a.onEvent(prog(1000, 100, 1000));
  assert.strictEqual(a.restoring, false);
  await a.during(async () => { a.onEvent(recv('old2', 900)); });
  a.onEvent(prog(2000, 1100, 3000)); a.onEvent(recv('old3', 1500));  // > 720 blocks behind
  await sleep(30);
  assert.deepStrictEqual(shown, []);
  a.quiet = 0;
  a.onEvent(prog(3000, 2999, 3001)); a.onEvent(recv('new1', 3001));
  await sleep(30);
  assert.deepStrictEqual(shown, [1]);
  a.onEvent(recv('old1', 400)); await sleep(30);
  assert.deepStrictEqual(shown, [1]);
});

test('alerts off, or the user is looking at the unlocked window: no notification', async () => {
  const off = alerts({ enabled: false });
  off.a.onEvent(recv('x', 1)); await sleep(30);
  assert.deepStrictEqual(off.shown, []);
  const look = alerts({ looking: true });
  look.a.onEvent(recv('y', 1)); await sleep(30);
  assert.deepStrictEqual(look.shown, []);
});

test('auto-lock after the idle time, not before, and never when set to off', () => {
  let t = 0, minutes = 5, locked = false;
  const why = [];
  const al = new AutoLock({ idleMinutes: () => minutes, isLocked: () => locked, lock: (w) => { why.push(w); locked = true; }, now: () => t, every: 1e9 });
  t = 4 * 60_000; assert.strictEqual(al.check(), false);
  al.activity();
  t = 8 * 60_000; assert.strictEqual(al.check(), false, 'activity resets the timer');
  t = 9 * 60_000 + 1; assert.strictEqual(al.check(), true);
  assert.deepStrictEqual(why, ['idle 5 min']);
  locked = false; minutes = 0; t = 1e9;
  assert.strictEqual(al.check(), false);
  al.request('screen locked');
  assert.deepStrictEqual(why, ['idle 5 min', 'screen locked']);
  al.request('suspend');   // already locked: no second lock
  assert.strictEqual(why.length, 2);
  al.stop();
});
