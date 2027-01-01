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
  assert.equal(await check('Wallet engine stopped'), 'uncertain');
  const id = 'c'.repeat(64);
  ctx._nativeTxMeta = async () => ({ list: [{ hash: id, confirmed: false, out: { asset: 'ZPH', amount: '1000000000000' }, in: [] }] });
  ctx.fromAtoms = (x) => Number(x) / 1e12;
  const r = await ctx._verifyPostRelayError(new Error('Broadcast status uncertain: the relay of ' + id + ' is uncertain (timeout)'), {}, 'ZPH', 1, { count: 1 });
  assert.deepEqual({ ...r }, { status: 'uncertain', hash: id }, 'the wallet lists it as pending, that does not mean it was sent');
  ctx._nativeTxMeta = async () => ({ list: [] });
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
  vm.runInContext(fnSrc('_scanStart') + fnSrc('openFullWallet') + fnSrc('doBlockchainSync'), ctx);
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

test('history: money sent to yourself shows as one row with only its fee, never as received or as a full send', () => {
  const ctx = vm.createContext({ BigInt, Number, Object, Math, String, Date, _v2Name: (a) => (a === 'ZEPH' ? 'ZPH' : a), fromAtoms: (x) => Number(x) / 1e12, _isTxHash: (x) => /^[0-9a-f]{64}$/.test(x) });
  vm.runInContext(fnSrc('_buildWalletHistory'), ctx);
  const h = 'a'.repeat(64);
  const rec = { hash: h, height: 146, fee: '27416600000', timestamp: 1000, confirmed: true, out: { asset: 'ZPH', amount: '0', self: true }, in: [] };
  const mine = { type: 'out', self: true, asset: 'ZPH', amount: 0, txid: h, confirmed: false, timestamp: 990 };
  const [row, ...rest] = ctx._buildWalletHistory([rec], [mine], 1100).rows;
  assert.equal(rest.length, 0);
  assert.deepEqual([row.type, row.self, row.amount, row.fee, row.confirmed], ['out', true, 0, 0.0274166, true]);
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
function combinePage() {
  const store = {}, els = {}, calls = [];
  const el = (id) => (els[id] = els[id] || { id, textContent: '', innerHTML: '', style: {}, classList: { toggle() {} }, querySelector: () => (els[id + '>'] = els[id + '>'] || {}), querySelectorAll: () => [], appendChild(c) { this[c.id] = c; } });
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, setTimeout() {}, clearTimeout, setInterval() {}, el, els, calls, store,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    document: { getElementById: (id) => (id === 'cmb-left' ? (els['sw-status'] || {})['cmb-left'] : el(id)), querySelector: () => null, createElement: () => ({ style: {}, appendChild() {} }) },
    W: { nodeUrl: 'x', wallet: { address: 'A' }, scanHeight: 5, balances: {}, lockedBals: {}, transactions: [], prices: { ZPH: 1, ZSD: 1, ZRS: 2, ZYS: 1 } },
    _locked: false, _sending: false, _swBusy: false, _useWorker: true, _scPrep: null, _totZeph: 0, _expandedTxids: {}, swFrom: 'ZRS', _txPage: 0, _txPageSize: 20, txSortOrder: 'newest',
    SW_ASSETS: { ZPH: { tk: 'ZPH' }, ZRS: { tk: 'ZRS' } }, ASSET_COLOR: {}, ASSET_BG: {},
    _balHidden: () => false, fmtFiat: (v) => '$' + v.toFixed(2), setText: (id, t) => { el(id).textContent = t; }, _renderTotCard() {}, _prunePendSwaps: () => [], fromAtoms: (x) => Number(x) / 1e12,
    _atomsFmt: (x) => (Number(x) / 1e12).toFixed(6), _v2Name: (a) => a, _isTxHash: (x) => /^[0-9a-f]{64}$/.test(x), htmlEsc: (x) => String(x), _fmtDateTime: () => 'today', expireStalePending() {}, save() {}, swRefresh() {}, swCloseMenus() {}, toast() {}, _fitHome() {},
    _authNoun: () => 'PIN', _pinLen: () => 6, _showDots() {}, updDots() {}, _scTexts() {}, _scAuthShow() {}, _scFeeRows: (...a) => { ctx.fee = a; }, _scSetStatus: (t) => { ctx.scStatus = t; },
    _discardPrep: () => calls.push('discard'), _formatWalletError: (m) => m, _spendFailMsg: (m) => m, _swStatus: (t) => { ctx.status = t; }, _withTimeout: (p) => p, _histFromWallet: () => true, normTxList: (l) => l, _truncTxid: (x) => x,
    safeTxRow: (t) => '[row ' + t.type + ' ' + t.asset + ']', swapRow: () => '[swap]', _histRenderFilters() {}, renderPagination: () => '',
    _fitHome() {}, _scPrepGen: 0, _sendPending: null, _swPending: null, _scAction: null, _syncAbort: false, _nextSyncTimer: 0, pauseSync: async () => {}, resumeBackgroundSync() {}, fixNodeUrl: (u) => u, navTo: (t) => calls.push('nav ' + t), swPick: (s, a) => { ctx.swFrom = a; }, _sendBioCb: null, _scBioAsked: 0, _scBioSession: 0,
    _wCmd: async (c, p) => { calls.push(c); return c === 'prepareCombine' ? ctx.prep : c === 'countSmallCoins' ? ctx.small : c === 'getBalances' ? ctx.bal : c === 'getTxHistory' ? { txs: ctx.hist } : c === 'startCombine' ? { id: 'r1', token: p.token } : {}; },
  });
  const from = html.indexOf('var _cmbPending = null'), to = html.indexOf('async function _executeSwap(){');
  vm.runInContext("var _hMain = 'all', _hSub = null, _hBad = false, _nTxMeta = null;\n" + html.slice(from, to) + fnSrc('closeSendConfirm') +
    ['updBals', '_applyNativeBalances', '_lockedOf', '_buildWalletHistory', '_rebuildHistoryFromWallet', '_histItems', 'getFilteredTxs', 'getTxPage', '_histRow', 'renderAllTxs', 'renderRecentTxs', '_histTk'].map((n) => (/\nfunction _lockedOf\(a\)\{.*\n/.exec(html) && (n === '_lockedOf' || n === '_histTk') ? new RegExp('\\nfunction ' + n + '\\(a\\)\\{.*\\n').exec(html)[0] : fnSrc(n))).join('') +
    /\nfunction _badCombine\(t\)\{.*\n/.exec(html)[0], ctx);
  const bal = (t, u) => { const z = { ZPH: '0', ZSD: '0', ZYS: '0' }; ctx.bal = { total: { ...z, ZRS: t }, unlocked: { ...z, ZRS: u } }; };
  const shown = () => els['b-zrs'].textContent;
  const list = (main, sub, bad) => { vm.runInContext('_hMain = ' + JSON.stringify(main) + '; _hSub = ' + JSON.stringify(sub || null) + '; _hBad = ' + !!bad, ctx); ctx.renderAllTxs(); return els['all-txs'].innerHTML; };
  const event = async (o) => { ctx._onCombine({ type: 'combine', id: 'r1', asset: 'ZRS', sent: 0, batches: 1, joined: 0, coins: 9, fees: '0', amount: '0', hashes: [], refusals: 0, message: '', ...o }); await new Promise((r) => setImmediate(r)); };
  return { ctx, els, calls, bal, shown, list, event };
}
const H1 = '1'.repeat(64), H2 = '2'.repeat(64);
const selfTx = (hash, o) => ({ hash, height: null, fee: '1000000000', timestamp: 1000, confirmed: false, inPool: true, failed: false, out: { asset: 'ZRS', amount: '0', self: true }, in: [], ...o });

test('combine: the shown balance keeps the combined coins, before, on their way and in a block', async () => {
  const p = combinePage();
  p.bal('14764000000000000', '14764000000000000');
  await p.ctx._applyNativeBalances(); p.ctx.updBals();
  assert.equal(p.shown(), '14764.000000');
  p.bal('14763999000000000', '0'); p.ctx.hist = [selfTx(H1)];
  await p.event({ state: 'batch', sent: 1, joined: 9, fees: '1000000000', amount: '14763999000000000', hashes: [H1] });
  assert.equal(p.shown(), '14763.999000');
  assert.match(p.els['u-zrs'].textContent, /^\$29528\.00 · 🔒14763\.9990$/);
  assert.equal(p.ctx._totZeph, 14763.999 * 2);
  p.ctx.hist = [selfTx(H1, { height: 9, confirmed: true, inPool: false })];
  await p.event({ state: 'done', sent: 1, joined: 9, fees: '1000000000', amount: '14763999000000000', hashes: [H1] });
  assert.equal(p.shown(), '14763.999000');
  p.bal('14763999000000000', '14763999000000000'); await p.ctx._combineRefresh();
  assert.deepEqual([p.shown(), p.els['u-zrs'].textContent], ['14763.999000', '$29528.00']);
});

test('combine: History and Home leave combines out; they are one row under Type > Combine, failed ones only on request', async () => {
  const p = combinePage();
  p.bal('1', '1');
  p.ctx.hist = [selfTx(H1), selfTx(H2), { hash: '3'.repeat(64), height: 5, fee: '0', timestamp: 900, confirmed: true, in: [{ asset: 'ZRS', amount: '5' }] }];
  await p.event({ state: 'done', sent: 2, batches: 2, joined: 9, fees: '2000000000', amount: '14000000000000', hashes: [H1, H2], refusals: 3 });
  for (const v of [p.list('all'), p.list('type'), p.list('asset', 'ZRS'), p.list('type', 'out')]) assert.doesNotMatch(v, /ombine/);
  assert.match(p.list('all'), /^\[row in ZRS\]$/);
  p.ctx.renderRecentTxs(); assert.equal(p.els['recent-txs'].innerHTML, '[row in ZRS]');
  const c = p.list('type', 'combine');
  assert.equal(c.match(/Combined </g).length, 1);
  assert.match(c, /9 coins → 2.*PENDING|PENDING.*9 coins → 2/s);
  assert.match(c, /0\.002000/); assert.match(c, /14\.000000 ZRS/);
  assert.match(c, /Show failed \(1\)/); assert.doesNotMatch(c, /Failed combine/);
  const f = p.list('type', 'combine', true);
  assert.equal(f.match(/Failed combine/g).length, 1);
  assert.match(f, /Nothing was spent\. No fee was used\./); assert.match(f, /Hide failed/);
});

test('combine: an unsure batch is listed as a combine once the wallet finds it, and the text says to wait', async () => {
  const p = combinePage();
  p.bal('1', '1'); p.ctx.hist = [];
  await p.event({ state: 'unsure', unsure: 1, hashes: [H1], parts: { [H1]: 9 }, message: 'no connection' });
  assert.match(p.ctx.status, /may still be on their way\. Your coins are safe/);
  assert.doesNotMatch(p.list('type', 'combine'), /Combined/);
  p.ctx.hist = [selfTx(H1, { height: 9, confirmed: true })]; await p.ctx._combineRefresh();
  assert.match(p.list('type', 'combine'), /Combined/); assert.doesNotMatch(p.list('all'), /row out/);
});

test('combine: the button asks once with the whole job, shows progress and turns into Stop', async () => {
  const p = combinePage();
  p.bal('1', '1'); p.ctx.hist = []; p.ctx.W.balances.ZRS = 5;
  p.ctx.prep = { token: 't', fee: '1200000000', amount: '5', inputs: 120, coins: 5000, batches: 42, ttlMs: 1800000 };
  await p.ctx.swCombine(); await settle();
  assert.equal(p.els['sc-amt'].textContent, '5,000 coins → about 42');
  assert.deepEqual([...p.ctx.fee], ['≈ 0.050000 ZRS', 'about 42', 'Batches']);
  assert.match(p.ctx.scStatus, /You confirm once\..*The fee may be slightly higher if smaller batches are needed\.$/);
  await p.ctx._executeCombine();
  assert.ok(p.calls.includes('startCombine'));
  await p.event({ state: 'batch', sent: 1, batches: 42, joined: 1000, handled: 1000, leftMs: 240000, coins: 5000, hashes: [H1], parts: { [H1]: 1000 } });
  assert.match(p.ctx.status, /Batch 2 of about 42\. You can lock or hide the app/);
  assert.equal(p.els['sw-status']['cmb-left'].textContent, '20% · about 4 min left');
  await p.event({ state: 'waiting', sent: 1, batches: 42, joined: 1000, handled: 1000, leftMs: 240000, coins: 5000, hashes: [H1] });
  assert.match(p.ctx.status, /waiting for the connection/);
  assert.equal(p.els['sw-combine>'].textContent, 'Stop');
  await p.ctx.swCombine();
  assert.equal(p.calls.filter((c) => c === 'stopCombine').length, 1);
  assert.match(p.ctx.status, /Finishing this batch/);
  await p.event({ state: 'stopped', sent: 2, batches: 42, joined: 240, hashes: [H1, H2] });
  assert.match(p.ctx.status, /240 ZRS coins combined\. Press Combine Coins to do the rest/);
  assert.equal(p.els['sw-combine>'].textContent, 'Combine Coins');
});

test('combine: a review closed or locked starts nothing, keeps the work, and never tells the wallet to drop it', async () => {
  const p = combinePage();
  p.ctx.W.balances.ZRS = 5; p.ctx.prep = { token: 't', fee: '1', amount: '5', inputs: 9, coins: 9, batches: 1, ttlMs: 1800000 };
  await p.ctx.swCombine();
  p.ctx.closeSendConfirm(false);
  await settle();
  await p.ctx.swCombine(); await settle();
  assert.equal(p.calls.filter((c) => c === 'prepareCombine').length, 1);
  p.ctx.closeSendConfirm(false);
  assert.ok(!p.calls.includes('discard'));
  p.ctx._scPrep = { state: 'ready' }; p.ctx._sendPending = {};
  p.ctx.closeSendConfirm(false);
  assert.ok(p.calls.includes('discard'), 'a send is dropped');
  await p.ctx.swCombine(); await settle();
  p.ctx._locked = true;
  await p.ctx._executeCombine();
  assert.ok(!p.calls.includes('startCombine'));
  assert.match(fnSrc('lockWallet'), /_cmbBack = !!_cmbPending;\r?\n  closeSendConfirm\(false\);/);
  assert.match(fnSrc('_scPrepare'), /_cmbWork = null;/);
});

test('combine: Home offers it from 100 small coins, says when a run stopped early, and Not now hides it', async () => {
  const p = combinePage(), box = () => p.els['cmb-offer'] && p.els['cmb-offer'].style.display;
  p.ctx.small = { asset: 'ZRS', count: 99 };
  await p.ctx._combineOffer(); assert.notEqual(box(), 'flex');
  p.ctx._offerAt = 0; p.ctx.small.count = 3900;
  await p.ctx._combineOffer(); assert.equal(box(), 'flex');
  assert.match(p.els['cmb-offer-text'].textContent, /^You have 3,900 small ZRS coins/);
  p.ctx.combineOfferLater(); assert.equal(box(), 'none');
  p.ctx._offerAt = 0; await p.ctx._combineOffer(); assert.equal(box(), 'none');
  p.ctx.store.zw_combine_open = '1'; p.ctx._offerAt = 0; await p.ctx._combineOffer();
  assert.match(p.els['cmb-offer-text'].textContent, /^Combining stopped early/); assert.equal(p.els['cmb-offer-go'].textContent, 'Continue');
});

test('combine: quitting during a run keeps the offer to continue, the Stop button does not', async () => {
  for (const [stop, kept] of [[false, '1'], [true, undefined]]) {
    const p = combinePage();
    await p.event({ state: 'start', batches: 5, coins: 600 });
    p.ctx.store.zw_combine_open = '1';
    if (stop) p.ctx._combineStop();
    await p.event({ state: 'stopped', batches: 5, coins: 600 });
    assert.equal(p.ctx.store.zw_combine_open, kept);
  }
});

test('one version everywhere, and deleting the wallet also forgets its combines', () => {
  const root = path.join(__dirname, '..');
  const v = 'v' + require('../package.json').version, read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.equal(require('../package-lock.json').version, v.slice(1));
  for (const f of ['www/index.html', 'www/desktop/desktop.js', 'package.json']) {
    const found = [...read(f).matchAll(/(?:Aeolus[- ]Wallet[^\n]{0,20}|What's new in |VER = '|"s">)(v1\.\d+(?:\.\d+)?)/g)].map((m) => m[1]);
    assert.ok(found.length && found.every((x) => x === v), f + ': ' + found);
  }
  for (const k of ['zw_combines', 'zw_combine_open', 'zw_combine_later']) assert.match(html, new RegExp("\n    '" + k + "'"));
});

test('a failed small send never takes a combine for itself', async () => {
  const ctx = vm.createContext({ BigInt, Number, Math, String, Date, W: { transactions: [] }, _nTxMeta: null, _withTimeout: (p) => p, fromAtoms: (x) => Number(x) / 1e12,
    _nativeTxMeta: async () => ({ list: [{ hash: H1, timestamp: 1000, confirmed: false, out: { asset: 'ZPH', amount: '0', self: true }, in: [] }] }) });
  vm.runInContext(fnSrc('_isUncertainRelayErr') + fnSrc('_verifyPostRelayError'), ctx);
  const r = await ctx._verifyPostRelayError(new Error('daemon said no'), { timestamp: 1000 }, 'ZPH', 0.0005, { amount: 500000000n });
  assert.equal(r.status, 'failed');
});

test('lock screen: after the update it says in plain words what happens', () => {
  const note = { style: {} };
  let setup = true;
  const ctx = vm.createContext({
    document: { getElementById: (id) => (id === 'pin-setup-note' ? note : null) }, setText() {}, console,
    window: { Android: { needsPinUnlock: () => setup } }, _authNoun: () => 'PIN', _showDots() {}, _pinLen: () => 6, updDots() {}, pinBuf: '', isPinLocked: () => false,
    setPinKeypadEnabled() {},
  });
  ctx.Android = ctx.window.Android;
  vm.runInContext(fnSrc('_needsPinSetup') + fnSrc('initPinLockUI'), ctx);
  ctx.initPinLockUI();
  assert.equal(note.style.display, 'block');
  setup = false;
  ctx.initPinLockUI();
  assert.equal(note.style.display, 'none');
  assert.match(html, /id="pin-setup-note"[^>]*>[^<]*scanned one time/);
});

test('an unfinished scan is never shown as synced', () => {
  const run = html.slice(html.indexOf("await _wCmd('sync', {})"), html.indexOf("setNet('ok','Synced')"));
  const at = run.indexOf('_syncRes.unfinished');
  assert.ok(at > 0 && at < run.indexOf('_applyNativeBalances') && /return;/.test(run.slice(at, run.indexOf('_applyNativeBalances'))));
});

test('the saved height of the old version does not say synced before the scan is finished', () => {
  const ctx = vm.createContext({ document: { getElementById: () => null }, window: {}, setText() {}, updatePillText() {},
    _daemonUnsynced: false, _scanOpen: true, _syncCurN: 902600, _syncTipN: 902600, _netState: '', _netMsg: '' });
  vm.runInContext(fnSrc('setNet'), ctx);
  ctx.setNet('sync', 'Connecting...');
  assert.equal(ctx._netState, 'sync');
  ctx.setNet('ok', 'Block 1');
  assert.equal(ctx._netState, 'sync');
  ctx._scanOpen = false;
  ctx.setNet('sync', 'Connecting...');
  assert.equal(ctx._netState, 'ok');
  assert.match(fnSrc('openFullWallet'), /_scanOpen = !!\(_opened && _opened\.unfinished\)/);
  assert.match(fnSrc('_nativeRescan'), /_scanOpen = true/);
  assert.match(fnSrc('doWipe'), /_scanOpen = true/);
});

test('the scan starts at the first known payment when the saved start is above it, and a rescan never raises the start', () => {
  const ctx = vm.createContext({ W: { wallet: { restoreHeight: 900 }, transactions: [{ height: 1000 }, { height: 700, confirmed: true }, { height: 5, confirmed: false }, { height: 0 }] } });
  vm.runInContext(fnSrc('_scanStart'), ctx);
  assert.equal(ctx._scanStart(), 700);
  ctx.W.transactions = [];
  assert.equal(ctx._scanStart(), 900);
  ctx.W.wallet.restoreHeight = undefined;
  assert.equal(ctx._scanStart(), 0);
  for (const f of ['doRescan', '_nativeRescan']) {
    for (const line of fnSrc(f).split('\n').filter((l) => /restoreHeight = h/.test(l))) assert.match(line, /h < W\.wallet\.restoreHeight/);
    assert.doesNotMatch(fnSrc(f), /W\.balances = |W\.transactions = /);
  }
});

test('a scan that ends with less than before says so', () => {
  const said = [];
  const ctx = vm.createContext({ W: { balances: { ZPH: 5 }, lockedBals: { ZPH: 1 } }, toast: (t) => said.push(t), _preScanTot: null });
  vm.runInContext(fnSrc('_totals') + fnSrc('_checkScanResult'), ctx);
  ctx._checkScanResult();
  ctx._preScanTot = ctx._totals(); ctx.W.balances.ZPH = 6; ctx.W.lockedBals.ZPH = 0;
  ctx._checkScanResult();
  assert.equal(said.length, 0);
  ctx._preScanTot = ctx._totals(); ctx.W.balances.ZPH = 0;
  ctx._checkScanResult();
  assert.match(said[0], /lower than before/);
  assert.equal(ctx._preScanTot, null);
});

test('the page and the allowlist name the same nodes', () => {
  const { NODES } = require('../src/core/nodes');
  const src = /const BUILTIN_NODES = (\[[\s\S]*?\n\]);/.exec(html)[1];
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInNewContext(src))), NODES);
});

test('a pepper that can not be read is never replaced', async () => {
  let written = 0;
  const ctx = vm.createContext({ console: { warn() {} }, crypto, btoa, atob, Uint8Array, String, _pepperCache: null, _PEPPER_KEY: 'p',
    SecStore: { get: async () => { throw new Error('EBUSY'); }, set: async () => { written++; } } });
  vm.runInContext(fnSrc('getPepper'), ctx);
  await assert.rejects(ctx.getPepper(true), /EBUSY/);
  assert.equal(await ctx.getPepper(false), null);
  assert.equal(written, 0);
});

test('without the secure store nothing secret goes to localStorage', async () => {
  const src = /\nconst SecStore = (\{[\s\S]*?\n\});?\n/.exec(html)[1];
  const kept = [];
  const store = vm.runInNewContext('(' + src + ')', { window: {}, localStorage: { setItem: (k) => kept.push(k), getItem: () => null, removeItem() {} } });
  await assert.rejects(store.set('k', 'v'), /unavailable/);
  await assert.rejects(store.get('k'), /unavailable/);
  assert.deepEqual(kept, []);
});

test('a settings file that can not be read never resets the Tor choice', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(main, /try \{ if \(settings\.get\('tor_default_v2'\) !== true\) settings\.update/);
});

test('currencies: the Latin American ones use the second source, and a rate older than a week is never shown', async () => {
  const RATES = { ARS: 1450, COP: 3741.05, CLP: 890.18, UYU: 39.1, VES: 949.46, BOB: 11.9, PEN: 3.43 };
  const store = {}, urls = [];
  let now = Date.now(), down = false;
  class Clock extends Date { static now() { return now; } }
  const ctx = vm.createContext({
    setTimeout, clearTimeout, AbortController, Date: Clock, console: { log() {}, warn() {} },
    Intl: { NumberFormat: function (_, o) { return new Intl.NumberFormat('en-US', o); } },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    updBals() {}, renderRecentTxs() {}, renderAllTxs() {}, setText() {}, closeSheet() {}, toast() {},
    fetch: async (u) => {
      urls.push(u);
      if (/frankfurter/.test(u)) return { ok: true, json: async () => ({ date: '2026-12-31', rates: { EUR: 0.85 } }) };
      if (down) throw new Error('down');
      return { ok: true, json: async () => ({ result: 'success', rates: { ...RATES, EUR: 9 } }) };
    },
  });
  const page = html.replace(/\r/g, '');
  vm.runInContext(page.slice(page.indexOf('var FIAT_LIST'), page.indexOf('function openFiatPicker')) + fnSrc('selectFiat'), ctx);
  const wait = () => new Promise((r) => setTimeout(r, 10));
  for (const [code, rate] of Object.entries(RATES)) {
    ctx.selectFiat(code); await wait();
    const shown = ctx.fmtFiat(100);
    assert.ok(shown.startsWith(code) && Math.abs(Number(shown.replace(/[^0-9.]/g, '')) - rate * 100) < 1, shown);
    assert.equal(/\.\d\d$/.test(shown), !['COP', 'CLP'].includes(code));
  }
  assert.ok(urls.filter((u) => /frankfurter/.test(u)).every((u) => !/COP|CLP|UYU|VES|BOB|PEN|ARS/.test(u)));
  ctx.selectFiat('VES'); await wait();
  down = true;
  for (let day = 1; day <= 8; day++) {
    now += 86400000;
    await ctx.refreshFx(true);
    assert.equal(ctx.fmtFiat(1).startsWith('VES'), day < 7, 'day ' + day);
  }
  ctx.selectFiat('EUR'); await wait();
  assert.equal(ctx.fmtFiat(1), '€0.85');
});
