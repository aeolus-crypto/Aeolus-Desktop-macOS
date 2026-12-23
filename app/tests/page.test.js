'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'www', 'index.html'), 'utf8');
function fnSrc(name) {
  const m = new RegExp('\\n((?:async )?function ' + name + '\\([\\s\\S]*?\\n}\\n)').exec(html);
  assert.ok(m, name + ' not found');
  return m[1];
}

test('amount boxes hand the typed text to cleanAmountStr, so 1,5 is 1.5 and not 15', () => {
  for (const id of ['send-amt', 'sw-amt', 'sw-to-amt']) assert.match(html, new RegExp('<input id="' + id + '" type="text"'));
  const clean = vm.runInNewContext('(' + fnSrc('cleanAmountStr') + ')');
  assert.equal(clean('1,5'), '1.5');
  assert.equal(clean('0,500'), '0.500');
  assert.equal(clean('1,234.56'), '1234.56');
  assert.equal(clean('0.12345678'), '0.123456');
});

test('a cancelled review never discards the review that replaced it', async () => {
  let discards = 0, prepared = [];
  const ctx = vm.createContext({
    BigInt, Number, Date, JSON, clearTimeout, W: { nodeUrl: 'x' }, _scPrep: null, _scPrepGen: 0, _locked: false, _sending: false, _syncAbort: false, _nextSyncTimer: 0,
    _scFeeRows() {}, _scSetStatus() {}, pauseSync: async () => {}, resumeBackgroundSync() {}, fixNodeUrl: (u) => u,
    _withTimeout: (p) => p, _discardPrep: () => { discards++; },
    _wCmd: () => new Promise((r) => prepared.push(r)),
  });
  vm.runInContext(fnSrc('_scPrepare'), ctx);
  const tick = () => new Promise((r) => setImmediate(r));
  const first = ctx._scPrepare({}, false);
  await tick();
  ctx._scPrepGen++; ctx._scPrep = null;
  const second = ctx._scPrepare({}, false);
  await tick();
  prepared[0]({ token: 'a' }); prepared[1]({ token: 'b' });
  assert.equal(await first, null);
  assert.equal((await second).token, 'b');
  assert.equal(discards, 0);
});

test('Copy TX ID uses the bridge, so the copy is cleared later', () => {
  assert.doesNotMatch(fnSrc('copyTxidFromRow'), /navigator\.clipboard/);
});

test('an engine that dies during a broadcast leaves the send uncertain, so a retry cannot pay twice', () => {
  const uncertain = vm.runInNewContext('(' + fnSrc('_isUncertainRelayErr') + ')');
  for (const m of ['Wallet engine stopped', 'Wallet engine timed out (relay_prepared)', 'Wallet engine sent a malformed reply', 'timeout']) assert.equal(uncertain(new Error(m)), true, m);
  assert.equal(uncertain(new Error('This send expired — review it again')), false);
});

test('a start height above the chain tip is refused', async () => {
  const ctx = vm.createContext({ _askTip: async () => 1000 });
  vm.runInContext(fnSrc('_heightTooHigh'), ctx);
  assert.equal(await ctx._heightTooHigh(1000), '');
  assert.match(await ctx._heightTooHigh(1001), /1,000/);
  ctx._askTip = async () => { throw new Error('offline'); };
  assert.equal(await ctx._heightTooHigh(1001), '');
});

test('thousands commas typed key by key keep their value', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fnSrc('cleanAmountStr') + fnSrc('_typedAmt') + fnSrc('amtClean'), ctx);
  for (const [typed, want] of [['1,234.56', '1234.56'], ['1,234,567', '1234567'], ['1.234,56', '1234.56'], ['1,5', '1.5'], ['0,5', '0.5'], ['1.5', '1.5']]) {
    const el = { value: '' };
    for (const c of typed) { el.value += c; ctx.amtClean(el, 6); }
    assert.equal(el.value, want, typed);
  }
});
