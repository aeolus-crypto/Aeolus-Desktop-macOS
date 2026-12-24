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

test('a send that failed while being broadcast counts as uncertain, one that never started does not', async () => {
  const ctx = vm.createContext({ W: { transactions: [] }, _nTxMeta: null, _withTimeout: (p) => p, _nativeTxMeta: async () => ({ list: [] }) });
  vm.runInContext(fnSrc('_isUncertainRelayErr') + fnSrc('_verifyPostRelayError'), ctx);
  const check = async (m) => (await ctx._verifyPostRelayError(new Error(m), {}, 'ZPH', 1, { count: 1 })).status;
  assert.equal(await check('Failed to commit tx'), 'uncertain');
  assert.equal(await check('This send is no longer ready — review it again'), 'failed');
});

test('an earlier send of the same amount does not hide a new pending one', () => {
  const ctx = vm.createContext({});
  vm.runInContext('function _isTxHash(x){ return /^[0-9a-f]{64}$/.test(x || ""); }' + fnSrc('_pruneOrphanedPending'), ctx);
  const now = Math.floor(Date.now() / 1000);
  const pend = { type: 'out', asset: 'ZPH', amount: 1, timestamp: now, txid: 'pending1', confirmed: false, sentAt: 500 };
  const sent = (height) => ({ type: 'out', asset: 'ZPH', amount: 1, timestamp: now - 60, txid: 'a'.repeat(64), confirmed: true, height });
  assert.equal(ctx._pruneOrphanedPending([pend, sent(490)], 1200).txs.length, 2);
  assert.equal(ctx._pruneOrphanedPending([pend, sent(500)], 1200).txs.length, 1);
});

test('wallet history shows an unconfirmed send once and names old coins correctly', () => {
  const ctx = vm.createContext({ BigInt, fromAtoms: (n) => Number(n) / 1e12 });
  vm.runInContext('function _isTxHash(x){ return /^[0-9a-f]{64}$/.test(x || ""); }' +
    /\nfunction _v2Name.*\n/.exec(html)[0] + fnSrc('_buildWalletHistory'), ctx);
  const now = 1000000, a = 'a'.repeat(64), b = 'b'.repeat(64);
  const out = (hash) => ({ hash, out: { asset: 'ZPH', amount: '1000000000000' }, in: [], fee: '1', height: 0, timestamp: 0 });
  const pend = { type: 'out', asset: 'ZPH', amount: 1, timestamp: now, txid: 'pending1', confirmed: false };
  const old = { type: 'out', asset: 'ZPH', amount: 1, timestamp: now - 60, txid: a, confirmed: true };
  assert.equal(ctx._buildWalletHistory([out(a)], [pend, old], now).rows.length, 2);
  assert.equal(ctx._buildWalletHistory([out(a), out(b)], [pend, old], now).rows.length, 2);
  const v1 = ctx._buildWalletHistory([{ hash: a, in: [{ asset: 'ZEPHUSD', amount: '5000000000000' }] }], [], now).rows;
  assert.equal(v1[0].asset, 'ZSD');
});

test('a swap changed during the preview checks is not built', async () => {
  const el = { 'sw-amt': { value: '10' }, 'sw-addr': { value: '' } };
  let built = 0, status = '';
  const ctx = vm.createContext({
    Number, SW_ASSETS: { ZPH: { tk: 'ZPH' }, ZSD: { tk: 'ZSD' } }, swFrom: 'ZPH', swTo: 'ZSD', swSrc: -1, _swBusy: false, _sending: false, _locked: false, _useWorker: true,
    W: { wallet: { address: 'x' }, balances: { ZPH: 50, ZSD: 50 }, scanHeight: 5 }, document: { getElementById: (id) => el[id] },
    isValidSwapPair: () => true, roundDownSwapAmountStr: (x) => x, toAtoms: (x) => BigInt(x) * 1000000000000n, _lockedOf: () => 0,
    _swStatus: (m) => { status = m; }, _scPrepare: async () => { built++; },
    _swapReserveCheck: async () => { ctx.swFrom = 'ZSD'; ctx.swTo = 'ZPH'; return null; },
  });
  vm.runInContext('var _swPending = null;' + fnSrc('swPreview'), ctx);
  await ctx.swPreview();
  assert.equal(built, 0);
  assert.equal(ctx._swPending, null);
  assert.match(status, /changed/);
});

test('pasted amounts with extra text or dot thousands keep their value', () => {
  const clean = vm.runInNewContext('(' + fnSrc('cleanAmountStr') + ')');
  for (const [raw, want] of [['1.5 ZPH (2.30 USD)', '1.5'], ['1.234.567,5', '1234567.5'], ['1.234.567', '1234567'], ['1e-7', ''], ['$1.50', '1.50'], ['1 234,56', '1234.56'], ['12a34', '1234']]) assert.equal(clean(raw), want, raw);
});

test('a separator left at the end of an amount does not multiply it', () => {
  const clean = vm.runInNewContext('(' + fnSrc('cleanAmountStr') + ')');
  for (const [raw, want] of [['1.5,', '1.5'], ['0,5,', '0,5'], ['1,5.', '1,5'], ['1,50, danke', '1,50'], ['1e5', ''], ['1.234,', '1234.']]) assert.equal(clean(raw), want.replace(',', '.'), raw);
});

test('a new send is not matched to an older wallet record of the same amount', () => {
  const ctx = vm.createContext({ BigInt, fromAtoms: (n) => Number(n) / 1e12 });
  vm.runInContext('function _isTxHash(x){ return /^[0-9a-f]{64}$/.test(x || ""); }' +
    /\nfunction _v2Name.*\n/.exec(html)[0] + fnSrc('_buildWalletHistory'), ctx);
  const rec = (height) => [{ hash: 'a'.repeat(64), out: { asset: 'ZPH', amount: '1000000000000' }, in: [], height, confirmed: true, timestamp: 1 }];
  const pend = { type: 'out', asset: 'ZPH', amount: 1, timestamp: 1000, txid: 'pending1', confirmed: false, sentAt: 500, swapTo: 'ZSD' };
  assert.equal(ctx._buildWalletHistory(rec(400), [pend], 1000).rows.length, 2);
  const rows = ctx._buildWalletHistory(rec(501), [pend], 1000).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].swapTo, 'ZSD');
});

test('a wallet made offline keeps its creation time across a restart and starts before it', () => {
  const store = {};
  const ctx = vm.createContext({
    W: { wallet: { address: 'Z', viewKey: '', _made: Date.now() - 30 * 86400_000 }, transactions: [] }, SK: 'k', _TXBAK_KEY: 'b', selectedNodeIdx: 0, autoConnect: true,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    console: { log() {}, warn() {}, error() {} }, navigator: { userAgent: '' }, _truncTxid: (x) => x, fixNodeUrl: (u) => u, isBuiltinNode: () => true,
    BUILTIN_NODES: [{ url: 'n' }], normTxList: (l) => l, _foldFeeRows() {}, _pruneOrphanedPending: () => ({}), _restoreTxBackup() {},
  });
  vm.runInContext(fnSrc('save') + fnSrc('load') + fnSrc('_startFromTip'), ctx);
  ctx.save();
  ctx.W = { wallet: null, transactions: [], balances: {}, lockedBals: {}, scanHeight: 0 };
  ctx.load();
  assert.equal(ctx.W.wallet.restoreHeight, undefined);
  const start = ctx._startFromTip(1_000_000);
  assert.ok(start <= 1_000_000 - 30 * 720 - 720 && start > 1_000_000 - 32 * 720, String(start));
  ctx.W.wallet.restoreHeight = start;
  ctx.save(); ctx.W.wallet = null; ctx.load();
  assert.equal(ctx.W.wallet.restoreHeight, start);
  assert.equal(ctx.W.wallet._made, undefined);
});

test('nothing opens or syncs the wallet from the page while it is locked', async () => {
  const cmds = [];
  const ctx = vm.createContext({
    _locked: true, _syncing: false, _syncGen: 1, _useWorker: true, _walletOpen: false, window: {}, console: { log() {}, warn() {}, error() {} },
    W: { wallet: { address: 'Z', viewKey: 'v', mnemonic: null }, pin: null }, localStorage: { getItem: () => null }, _ENC_MNEMONIC_KEY: 'e',
    fixNodeUrl: (u) => u, loadEngine: async () => {}, _startSyncWatchdog() {}, _wCmd: async (c) => { cmds.push(c); },
  });
  vm.runInContext(fnSrc('openFullWallet') + fnSrc('doBlockchainSync'), ctx);
  await ctx.doBlockchainSync();
  assert.equal(ctx._syncing, false);
  await assert.rejects(ctx.openFullWallet(), /closed/);
  assert.deepEqual(cmds, []);
});

test('PIN setup keeps the wallet it started with when another one is made meanwhile', async () => {
  const saved = [];
  const ctx = vm.createContext({
    curWallet: { address: 'A', mnemonic: 'a' }, W: { wallet: null }, window: {}, console: { log() {}, warn() {}, error() {} }, setTimeout() {}, syncNow() {},
    _pepperCache: null, _kdfCache: {}, _locked: false, localStorage: { setItem() {} }, fixNodeUrl: (u) => u, showLoad() {}, hideLoad() {}, toast() {}, save() {}, enterApp() {}, _clearSeedDom() {},
    nativePost: async () => { ctx.curWallet = { address: 'B', mnemonic: 'b' }; throw new Error('offline'); },
    _zwPlugin: () => ({ wipe: async () => {} }), saveSecure: async (pin, w) => { saved.push(w.address); }, _enrollSendPin: async () => true,
  });
  vm.runInContext(fnSrc('finishPinSetup'), ctx);
  await ctx.finishPinSetup('258147', 'pin');
  assert.deepEqual(saved, ['A']);
  assert.equal(ctx.W.wallet.address, 'A');
});

test('showing the onion node by its short name never sets off the page observer again and again', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'desktop', 'desktop.js'), 'utf8');
  const fn = /\n( {2}function onionName\(\) \{[\s\S]*?\n {2}\}\n)/.exec(src)[1];
  const host = 'aeolusapp73rry66dbykwbigrkxtreexlqckguc3n5ityz2znnrrlqyd.onion';
  // Like the DOM: every write to a text is reported, also when the text stays the same.
  const run = (text) => {
    let value = text, queue = [], cb = null;
    const parentNode = {};
    const node = { nodeType: 3, parentNode, get nodeValue() { return value; }, set nodeValue(v) { value = v; queue.push({ type: 'characterData', target: node }); } };
    const ctx = vm.createContext({
      NodeFilter: { SHOW_TEXT: 4 },
      document: { body: {}, createTreeWalker: () => { let done = false; return { nextNode: () => (done ? null : (done = true, node)) }; } },
      MutationObserver: class { constructor(f) { cb = f; } observe() {} },
    });
    vm.runInContext(fn + 'onionName();', ctx);
    queue.push({ type: 'characterData', target: node });
    let rounds = 0;
    while (queue.length && rounds < 50) { const ms = queue; queue = []; cb(ms); rounds++; }
    return { value, rounds };
  };
  assert.equal(run('http://' + host + ':17767').value, 'aeolus.onion');
  for (const t of ['http://' + host + ':17767', 'Connected to Aeolus.Onion', 'aeolusapp73rry….onion', 'aeolusapp73', 'aeolus.onion']) assert.ok(run(t).rounds < 5, t);
});
