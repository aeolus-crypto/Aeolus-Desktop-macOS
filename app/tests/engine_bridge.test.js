'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Engine } = require('../src/main/engine');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-eng-'));
const within = (p, ms, what) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + what)), ms).unref()),
]);

function fakeEngine(body) {
  const dir = tmp();
  const f = path.join(dir, 'fake-engine');
  fs.writeFileSync(f, `#!${process.execPath}
'use strict';
const out = (s) => process.stdout.write(s);
out(JSON.stringify({ ev: 'ready', d: { version: 'fake', network: 'mainnet', sandbox: { dumpable: false } } }) + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const req = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    ${body}
  }
});
`, { mode: 0o755 });
  return f;
}

test('engine.js: unknown methods and non-object params never reach the engine', async () => {
  const e = new Engine('/nonexistent/aeolus-engine');
  await assert.rejects(e.call('__proto__'), /Unknown engine method/);
  await assert.rejects(e.call('exec', {}), /Unknown engine method/);
  await assert.rejects(e.call('info', ['x']), /params must be an object/);
  await assert.rejects(e.call('info', 'x'), /params must be an object/);
  assert.strictEqual(e.proc, null, 'nothing was spawned');
});

test('engine.js: a request over the size limit is refused before it is sent', async () => {
  const e = new Engine('/nonexistent/aeolus-engine', { limits: { maxRequest: 1000 } });
  await assert.rejects(e.call('validate_address', { address: 'é'.repeat(600) }), /too large/);
  assert.strictEqual(e.proc, null);
});

test('engine.js: a malformed reply fails the pending calls at once and the next call gets a fresh engine', async () => {
  const dir = tmp();
  const flag = path.join(dir, 'once');
  const f = fakeEngine(`
    const fs = require('fs');
    if (!fs.existsSync(${JSON.stringify(flag)})) { fs.writeFileSync(${JSON.stringify(flag)}, '1'); out('this is {not json\\n'); }
    else out(JSON.stringify({ id: req.id, ok: true, r: { fine: true } }) + '\\n');`);
  const logs = [];
  const e = new Engine(f, { log: (s) => logs.push(s) });
  await assert.rejects(within(e.call('info'), 5000, 'malformed reply'), /malformed reply/);
  assert.ok(logs.some((l) => /not JSON/.test(l)), logs.join('\n'));
  const r = await within(e.call('info'), 5000, 'second call');
  assert.deepStrictEqual(r, { fine: true });
  e.stop();
});

test('engine.js: an oversized or endless reply line can\'t wedge the call queue', async () => {
  const f = fakeEngine(`out('{"id":' + req.id + ',"ok":true,"r":{"x":"' + 'A'.repeat(300000));`);
  const e = new Engine(f, { limits: { maxReply: 100000 } });
  await assert.rejects(within(e.call('info'), 5000, 'oversized reply'), /malformed reply/);
});

test('engine.js: a reply without a proper result is rejected, not resolved as undefined', async () => {
  const f = fakeEngine(`
    if (req.m === 'info') out(JSON.stringify({ id: req.id, ok: true }) + '\\n');
    else if (req.m === 'balances') out(JSON.stringify({ id: req.id, ok: 'yes', r: {} }) + '\\n');
    else out(JSON.stringify({ id: req.id, ok: false, e: 'No wallet' }) + '\\n');`);
  const e = new Engine(f);
  await assert.rejects(within(e.call('info'), 5000, 'info'), /malformed reply/);
  await assert.rejects(within(e.call('balances'), 5000, 'balances'), /malformed reply/);
  await assert.rejects(within(e.call('sync'), 5000, 'sync'), /No wallet/);
  e.stop();
});

test('engine.js: error numbers come through, and an engine for another network is not used', async () => {
  const e = new Engine(fakeEngine(`out(JSON.stringify({ id: req.id, ok: false, c: 9, e: 'wrong password' }) + '\\n');`));
  await assert.rejects(within(e.call('info'), 5000, 'info'), (x) => x.answered === true && x.code === 9);
  e.stop();
  const f = new Engine(fakeEngine(''), { network: 'stagenet' });
  await assert.rejects(within(f.call('info'), 5000, 'other network'), /failed to start/);
});

test('engine.js: a call after the engine died fails cleanly instead of throwing in the main process', async () => {
  const f = fakeEngine(`process.exit(3);`);
  const e = new Engine(f);
  const exits = [];
  e.on('exit', (x) => exits.push(x));
  await assert.rejects(within(e.call('info'), 5000, 'first'), /stopped/);
  assert.strictEqual(exits.length, 1);
  await assert.rejects(within(e.call('info'), 5000, 'second'), /stopped/);
});

test('engine.js: keys-thread calls time out; stop() kills an engine that ignores end of input', async () => {
  const f = fakeEngine(`setInterval(() => {}, 1000);`);
  const e = new Engine(f, { limits: { timeouts: { validate_address: 300 }, stopGraceMs: 300 } });
  await assert.rejects(within(e.call('validate_address', { address: 'x' }), 5000, 'timeout'), /timed out/);
  assert.strictEqual(e.pending.size, 0);
  const exited = new Promise((res) => e.once('exit', res));
  e.stop();
  const x = await within(exited, 5000, 'kill after grace');
  assert.ok(x.signal === 'SIGKILL' || x.code === 0, JSON.stringify(x));
});

test('engine.js: an engine that could not start once starts on the next call', async () => {
  const f = fakeEngine(`out(JSON.stringify({ id: req.id, ok: true, r: {} }) + '\\n');`);
  fs.renameSync(f, f + '.held');
  const e = new Engine(f);
  await assert.rejects(within(e.call('info'), 5000, 'blocked'), /failed to start/);
  fs.renameSync(f + '.held', f);
  assert.deepStrictEqual(await within(e.call('info'), 5000, 'retry'), {});
  e.stop();
});

const ROOT = path.join(__dirname, '..', '..');
let STUB = null;
let skipWhy = false;
try {
  const out = tmp();
  STUB = execFileSync(path.join(ROOT, 'engine', 'tests', 'build_stub.sh'), [out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .trim().split('\n').pop();
} catch (e) {
  skipWhy = 'engine stub not built (' + String((e.stderr || e.message || '')).trim().split('\n').pop() + ')';
}
const etest = (name, fn) => test('engine: ' + name, { skip: skipWhy }, fn);

const FILE = '/nowhere/wallet.zph';
async function opened(folder) {
  const e = new Engine(STUB, { folder });
  await e.call('open', { file: FILE, password: 'p' });
  e.inside = async () => JSON.parse((await e.call('node')).error);
  return e;
}

test('engine: its sandbox allows the wallet folder and the local gateway, nothing else',
  { skip: skipWhy || (process.platform !== 'darwin' && 'needs a Mac') }, async () => {
    const dir = fs.realpathSync(tmp()), folder = path.join(dir, 'zephyr');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(dir, 'outside'), 'x');
    const e = await opened(folder);
    assert.strictEqual(e.version, 'zephyr-wallet-ffi stub-1');
    assert.deepStrictEqual(e.sandbox, { dumpable: false, coreLimitZero: true, crashHandler: true, seatbelt: true });
    assert.strictEqual((await e.call('selftest')).ok, true);
    assert.deepStrictEqual((await e.inside()).probe, {
      execBlocked: true, forkBlocked: true, walletFolderWorks: true, readOutsideBlocked: true, writeOutsideBlocked: true,
      loopbackWorks: true, internetBlocked: true, listenBlocked: true, threadsWork: true, coreSoft: 0, coreHard: 0,
    });
    assert.deepStrictEqual([fs.readdirSync(dir), fs.readdirSync(folder)], [['outside', 'zephyr'], []]);
    e.stop();
  });

etest('refuses malformed parameters before they reach the core', async () => {
  const e = new Engine(STUB);
  const bad = async (m, p, field) => assert.rejects(e.call(m, p), new RegExp('Invalid request: ' + field), m + ' ' + JSON.stringify(p));
  assert.deepStrictEqual(await e.call('validate_address', { address: 'ZEPHYRabcd' }), { valid: true });
  assert.strictEqual((await e.call('validate_address', { address: 'ZEPHYR-TESTNET' })).valid, false);
  await bad('validate_address', { address: 'ZEPHYRabcd\u0000junk' }, 'address');
  await bad('validate_address', { address: 7 }, 'address');
  await bad('validate_address', {}, 'address');
  await bad('validate_address', { address: 'x'.repeat(300) }, 'address');
  await bad('info', { extra: 1 }, 'unknown field');
  await bad('keys', { file: FILE, password: 'p', phrase: '' }, 'phrase');
  await bad('keys', { password: 'p' }, 'file');
  await bad('rescan', { height: 1.5 }, 'height');
  await bad('rescan', { height: -1 }, 'height');
  await bad('rescan', { height: 1e300 }, 'height');
  await bad('sync', {}, 'max');
  await bad('sync', { max: 0 }, 'max');
  await bad('create_subaddress', { label: 'a', minCount: 5001 }, 'minCount');
  await bad('prepare_txs', { json: '[1]', sweep: 0 }, 'json');
  await bad('prepare_txs', { json: '{}', sweep: 2 }, 'sweep');
  const ok = { file: FILE, password: 'p', mnemonic: 'a b c', restoreHeight: 5 };
  for (const [p, f] of [[{ daemon_url: 'http://evil:1' }, 'unknown field'], [{ config: '{}' }, 'unknown field'], [{ password: 'p\u0000x' }, 'password'],
    [{ file: 'x'.repeat(5000) }, 'file'], [{ restoreHeight: '5' }, 'restoreHeight']]) await bad('create', Object.assign({}, ok, p), f);
  await bad('open', { file: FILE }, 'password');
  e.stop();
});

etest('the node is always the loopback gateway, without a proxy, and nothing before the app names it', async () => {
  const e = await opened();
  assert.strictEqual((await e.inside()).daemon, 'http://127.0.0.1:9');
  for (const uri of ['', 'http://evil.example:18089', 'http://127.0.0.1.evil.example:1', 'https://127.0.0.1:443',
    'http://user:pw@127.0.0.1:1', 'http://127.0.0.1:99999', 'http://127.0.0.1:0', 'http://127.0.0.1:80/../x',
    'http://127.0.0.1:80?x=1', 'http://localhost:80']) {
    await assert.rejects(e.call('set_daemon', { uri, timeout: 60 }), /Invalid request: uri/, uri);
  }
  await assert.rejects(e.call('set_daemon', { uri: 'http://127.0.0.1:41234' }), /Invalid request: timeout/);
  await e.call('set_daemon', { uri: 'http://127.0.0.1:41234', timeout: 90 });
  assert.strictEqual((await e.inside()).daemon, 'http://127.0.0.1:41234 90');
  e.stop();
});

etest('secrets pass through intact, and errors keep their number', async () => {
  const e = new Engine(STUB);
  const pw = 'pä"ss\\word\n\t' + 'x'.repeat(200);
  await e.call('open', { file: FILE, password: pw });
  assert.deepStrictEqual(await e.call('info'), { address: 'ZEPHYR-OWN', viewKey: pw, viewOnly: false });
  const k = await e.call('keys', { file: FILE, password: pw });
  assert.deepStrictEqual(k, { ok: true, address: 'ZEPHYR-OWN', viewKey: pw, mnemonic: 'abandon "quoted" words\\ stub' });
  assert.strictEqual((await e.call('keys', { file: FILE, password: 'p', phrase: 'word "quoted" \\ more' })).mnemonic, 'word "quoted" \\ more');
  await assert.rejects(e.call('open', { file: FILE, password: 'wrong' }), (x) => x.code === 9);
  await assert.rejects(e.call('info'), /No wallet/);
  e.stop();
});

etest('balances count coins on their way to oneself, history names them', async () => {
  const e = await opened();
  const b = await e.call('balances');
  assert.deepStrictEqual([b.total.ZPH, b.unlocked.ZPH, b.total.ZSD], ['155', '15', '0']);
  const t = (await e.call('tx_history')).txs, row = (i) => [t[i].out || null, t[i].in, t[i].confirmed, t[i].inPool, t[i].failed];
  const leg = (asset, amount) => ({ asset, amount }), self = { asset: 'ZPH', amount: '0', self: true };
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 6].map(row), [
    [null, [leg('ZPH', '9')], true, false, false], [self, [], true, false, false], [leg('ZPH', '30'), [], true, false, false],
    [leg('ZPH', '8'), [leg('ZSD', '16')], true, false, false], [leg('ZPH', '31'), [], false, false, true],
    [self, [], false, true, false], [leg('ZPH', '30'), [], false, true, false],
  ]);
  e.stop();
});

etest('ids the shell never uses are ignored', async () => {
  const e = new Engine(STUB);
  await e.start();
  const lines = [];
  e.proc.stdout.on('data', (d) => lines.push(String(d)));
  e.proc.stdin.write('{"id":-1,"m":"close"}\n{"id":9007199254740993,"m":"version"}\n{"id":0,"m":"version"}\n');
  await e.call('version');
  assert.ok(!lines.join('').includes('"id":-1') && !lines.join('').includes('"id":0,'), lines.join(''));
  e.stop();
});

etest('a crash exits at once without a core file, and the next call starts a fresh engine', async () => {
  const cwd = process.cwd();
  for (const [addr, sigs] of [['CRASH-SEGV', [11]], ['CRASH-ABORT', [6]], ['CRASH-STACK', [10, 11]]]) {
    const logs = [];
    const e = new Engine(STUB, { log: (s) => logs.push(s) });
    const exited = new Promise((res) => e.once('exit', res));
    await assert.rejects(e.call('validate_address', { address: addr }), /stopped/);
    const x = await exited;
    assert.ok(sigs.includes(x.code - 128), addr + ' exited ' + x.code);
    assert.strictEqual(x.crashed, true);
    assert.ok(logs.some((l) => /fatal signal .*without a dump/.test(l)), logs.join('\n'));
    assert.deepStrictEqual(await e.call('version'), { version: 'zephyr-wallet-ffi stub-1' });
    e.stop();
  }
  assert.ok(!fs.readdirSync(cwd).some((n) => /^core(\.\d+)?$/.test(n)), 'no core file');
});

etest('an oversized request line is skipped and the engine keeps serving', async () => {
  const e = new Engine(STUB);
  await e.start();
  const big = '{"id":5,"m":"version","p":{"x":"' + 'A'.repeat(65 * 1024 * 1024) + '"}}\n';
  e.proc.stdin.write(big);
  assert.deepStrictEqual(await within(e.call('version'), 20000, 'after oversized'), { version: 'zephyr-wallet-ffi stub-1' });
  e.stop();
});

test('wallet.js: prepareTxs only sends a JSON object of at most 64 KiB to the engine', async () => {
  const { WalletPlugin } = require('../src/main/wallet');
  const { EventEmitter } = require('events');
  const calls = [];
  const engine = Object.assign(new EventEmitter(), {
    call: async (m, p) => { calls.push(m); return m === 'prepare_txs' ? { fee: '1', amount: '1', count: 1 } : {}; },
  });
  const dir = tmp();
  const w = new WalletPlugin({
    engine, gateway: { localBase: async (u) => u }, tor: null, auth: { disarm() {}, consume() { return false; } },
    vault: { get: () => null, set() {}, delete() {} }, dataDir: dir, emit: () => {}, log: () => {},
  });
  w._unlocked = true;
  w.open = true;
  w.nodeUrl = 'https://node';
  for (const bad of ['['.repeat(256 * 1024), 'not json', '[1]', 'null', '{"a":"' + 'x'.repeat(70000) + '"}']) {
    await assert.rejects(w.prepareTxs({ txConfigJson: bad }), /Bad transaction config/);
  }
  assert.ok(!calls.includes('prepare_txs'), calls.join(','));
  const r = await w.prepareTxs({ txConfigJson: '{"destinations":[{"address":"Z","amount":"1"}]}' });
  assert.ok(r.token);
  assert.ok(calls.includes('prepare_txs'));
});

etest('deeply nested JSON from the page gets a clean error, never a crash', async () => {
  const e = await opened();
  const exits = [];
  e.on('exit', (x) => exits.push(x));
  await assert.rejects(e.call('prepare_txs', { json: '['.repeat(256 * 1024 - 64), sweep: 0 }), /Invalid request: json/);
  await assert.rejects(e.call('prepare_txs', { json: '{"a":'.repeat(50000), sweep: 0 }), /Invalid request: json/);
  await assert.rejects(e.call('prepare_txs', { json: '{"x":"[[[[[[[[[[[[' + '['.repeat(1000) + '"}', sweep: 0 }), /No destination/);
  await assert.rejects(e.call('prepare_txs', { json: '{"a":' + '['.repeat(63) + ']'.repeat(63) + '}', sweep: 0 }), /No destination/);
  e.proc.stdin.write('{"id":77,"m":"version","p":' + '['.repeat(1000000) + '\n');
  assert.deepStrictEqual(await e.call('version'), { version: 'zephyr-wallet-ffi stub-1' });
  assert.strictEqual(exits.length, 0);
  e.stop();
});

etest('a built send is compared with what was asked for', async () => {
  const e = await opened();
  const tx = (to, amount, o = {}) => ({ json: JSON.stringify(Object.assign({ destinations: [{ address: to, amount }], sourceCurrency: 'ZPH', destinationCurrency: 'ZPH' }, o)), sweep: 0 });
  assert.deepStrictEqual(await e.call('prepare_txs', tx('ZEPHYR-X', '6')), { fee: '1', amount: '6', count: 1, inputs: 1 });
  await assert.rejects(e.call('prepare_txs', tx('ZEPHYR-TWISTED', '6')), /pays a different address/);
  await assert.rejects(e.call('relay_prepared'), /no longer ready/);
  await assert.rejects(e.call('prepare_txs', tx('ZEPHYR-X', '0')), /Bad amount/);
  await assert.rejects(e.call('prepare_txs', tx('ZEPHYR-X', '18446744073709551616')), /Bad amount/);
  await assert.rejects(e.call('prepare_txs', tx('ZEPHYR-X', '6', { destinationCurrency: 'ZEPH' })), /Bad asset/);
  await assert.rejects(e.call('prepare_txs', tx('ZEPHYR-X', '6', { accountIndex: -1 })), /Bad account/);
  assert.strictEqual((await e.call('prepare_txs', Object.assign(tx('ZEPHYR-X', '0'), { sweep: 1 }))).amount, '114999');
  e.stop();
});

etest('a relay that may be out says so, whatever the engine calls it', async () => {
  const e = await opened();
  const json = JSON.stringify({ destinations: [{ address: 'ZEPHYR-X', amount: '6' }], sourceCurrency: 'ZPH', destinationCurrency: 'ZPH' });
  for (const [how, code, sure] of [['ok'], ['16', 16], ['20', 20], ['99', 16], ['odd', 16], ['unsaved', 16], ['11', 11, true], ['14', 14, true]]) {
    await e.call('create_subaddress', { label: 'relay:' + how });
    await e.call('prepare_txs', { json, sweep: 0 });
    if (how === 'ok') assert.deepStrictEqual(await e.call('relay_prepared'), { txs: [{ hash: 'a'.repeat(64) }] });
    else await assert.rejects(e.call('relay_prepared'), (x) => x.code === code && /^Broadcast status uncertain: /.test(x.message) !== !!sure, how);
    await assert.rejects(e.call('relay_prepared'), /no longer ready/, 'never twice');
  }
  e.stop();
});

etest('coins and prepare_combine check every field, take no address, and leave no coin frozen', async () => {
  const e = await opened();
  assert.deepStrictEqual((await e.call('coins', { asset: 'ZPH' })).amounts, ['100000', '7000', '5000', '3000']);
  assert.strictEqual((await e.inside()).freezes, 'tk100 ', 'left by a crash');
  const all = await e.call('prepare_combine', { asset: 'ZPH', max: 120, below: '50000' });
  assert.deepStrictEqual(all, { fee: '1', amount: '14999', count: 1, inputs: 3, left: 0, hash: 'a'.repeat(64) });
  assert.strictEqual((await e.inside()).freezes, 'tk100 fk100 tk100 ');
  const four = await e.call('prepare_combine', { asset: 'ZPH', max: 120, below: '1' }).catch((x) => x.message);
  assert.match(four, /Nothing to combine/);
  const two = await e.call('prepare_combine', { asset: 'ZPH', max: 2, below: '50000', spare: '10' });
  assert.deepStrictEqual([two.inputs, two.left], [2, 1]);
  await assert.rejects(e.call('prepare_combine', { asset: 'ZPH', max: 2, below: '5000' }), /Nothing to combine/);
  assert.ok((await e.inside()).freezes.endsWith('tk100 '), (await e.inside()).freezes);
  await e.call('abandon', { txid: 'b'.repeat(64) });
  await assert.rejects(e.call('coins', {}), /Invalid request: asset/);
  await assert.rejects(e.call('coins', { asset: 'ZEPH' }), /Bad asset/);
  await assert.rejects(e.call('prepare_combine', { asset: 'ZPH' }), /Invalid request: max/);
  for (const max of [1, 145, 2.5, '5']) await assert.rejects(e.call('prepare_combine', { asset: 'ZPH', max }), /Invalid request: max/);
  await assert.rejects(e.call('prepare_combine', { asset: 'ZPH', max: 2, below: 5 }), /Invalid request: below/);
  await assert.rejects(e.call('prepare_combine', { asset: 'ZPH', max: 2, spare: 5 }), /Invalid request: spare/);
  await assert.rejects(e.call('prepare_combine', { asset: 'ZPH', max: 2, address: 'x' }), /Invalid request: unknown field/);
  e.stop();
});
