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
out(JSON.stringify({ ev: 'ready', d: { version: 'fake', sandbox: { dumpable: false } } }) + '\\n');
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
  const f = fakeEngine(`out('{"id":' + req.id + ',"ok":true,"r":{"x":"' + 'A'.repeat(300000));   // never ends the line`);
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

test('engine.js: events of unknown type are dropped', async () => {
  const f = fakeEngine(`
    out(JSON.stringify({ ev: 'wallet', d: { type: 'evil', x: 1 } }) + '\\n');
    out(JSON.stringify({ ev: 'wallet', d: 'str' }) + '\\n');
    out(JSON.stringify({ ev: 'wallet', d: { type: 'progress', percent: 0.5 } }) + '\\n');
    out(JSON.stringify({ id: req.id, ok: true, r: {} }) + '\\n');`);
  const e = new Engine(f);
  const seen = [];
  e.on('wallet', (d) => seen.push(d));
  await within(e.call('sync'), 5000, 'sync');
  assert.deepStrictEqual(seen, [{ type: 'progress', percent: 0.5 }]);
  e.stop();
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
  const f = fakeEngine(`setInterval(() => {}, 1000);   // never answers, never exits`);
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

test('engine: reports its sandbox and passes the self-test; core dumps and debugger attach are off',
  { skip: skipWhy || (process.platform !== 'darwin' && 'needs a Mac') }, async () => {
    const e = new Engine(STUB);
    await e.start();
    assert.deepStrictEqual(e.sandbox, { dumpable: false, coreLimitZero: true, crashHandler: true, seatbelt: true });
    const r = await e.call('selftest');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.probe, { execBlocked: true, inetSocketAllowed: true, threadsWork: true, coreSoft: 0, coreHard: 0 });
    e.stop();
  });

etest('refuses malformed parameters before they reach the core', async () => {
  const e = new Engine(STUB);
  const bad = async (m, p, field) => assert.rejects(e.call(m, p), new RegExp('Invalid request: ' + field), m + ' ' + JSON.stringify(p));
  // a NUL would truncate the C string: "ZEPHYRabcd\0junk" must not validate as "ZEPHYRabcd"
  assert.deepStrictEqual(await e.call('validate_address', { address: 'ZEPHYRabcd' }), { valid: true });
  await bad('validate_address', { address: 'ZEPHYRabcd\u0000junk' }, 'address');
  await bad('validate_address', { address: 7 }, 'address');
  await bad('validate_address', {}, 'address');
  await bad('validate_address', { address: 'x'.repeat(300) }, 'address');
  await bad('info', { extra: 1 }, 'unknown field');
  await bad('keys', { phrase: '' }, 'phrase');
  await bad('rescan', { height: 1.5 }, 'height');
  await bad('rescan', { height: -1 }, 'height');
  await bad('rescan', { height: 1e300 }, 'height');
  await bad('create_subaddress', { label: 'a', minCount: 2 ** 40 }, 'minCount');
  await bad('prepare_txs', { json: '[1]', sweep: 0 }, 'json');
  await bad('prepare_txs', { json: '{}', sweep: 2 }, 'sweep');
  // create: only the fields wallet.js sends; never a file path, a node, or another network
  for (const [cfg, f] of [
    [{ password: 'p', path: '/tmp/w' }, 'config field'],
    [{ password: 'p', serverUri: 'http://evil:1' }, 'config field'],
    [{ password: 'p', server: { uri: 'x' } }, 'config field'],
    [{ password: 'p', networkType: 1 }, 'config.networkType'],
    [{ password: 'p\u0000x' }, 'config.password'],
  ]) await bad('create', { config: JSON.stringify(cfg) }, f);
  await bad('create', { config: 'not json' }, 'config');
  for (const keys of ['QUJD=A==', 'QUJ', 'QU*D', 'QUJD\n', '']) await bad('open_data', { password: 'p', keys, cache: '' }, 'keys');
  await bad('open_data', { password: 'p', keys: 'QUI=', cache: 'QUJ=' }, 'cache');
  e.stop();
});

etest('the node is always the loopback gateway', async () => {
  const e = new Engine(STUB);
  await e.call('create', { config: JSON.stringify({ password: 'p', networkType: 0, restoreHeight: 5, mnemonic: 'a b c' }) });
  for (const uri of ['http://evil.example:18089', 'http://127.0.0.1.evil.example:1', 'https://127.0.0.1:443',
    'http://user:pw@127.0.0.1:1', 'http://127.0.0.1:99999', 'http://127.0.0.1:0', 'http://127.0.0.1:80/../x',
    'http://127.0.0.1:80?x=1', 'http://localhost:80']) {
    await assert.rejects(e.call('set_daemon', { uri }), /Invalid request: uri/, uri);
  }
  await e.call('set_daemon', { uri: 'http://127.0.0.1:41234' });
  assert.strictEqual((await e.call('info')).daemon, 'http://127.0.0.1:41234');
  await e.call('set_daemon', { uri: '' });
  assert.strictEqual((await e.call('info')).daemon, '(none)');
  e.stop();
});

etest('secrets and wallet data pass through intact', async () => {
  const e = new Engine(STUB);
  const pw = 'pä"ss\\word\n\t' + 'x'.repeat(200);
  const keys = Buffer.from(Array.from({ length: 4097 }, (_, i) => (i * 7) & 255));
  const cache = Buffer.from(Array.from({ length: 300001 }, (_, i) => (i * 13) & 255));
  await e.call('open_data', { password: pw, keys: keys.toString('base64'), cache: cache.toString('base64') });
  const info = await e.call('info');
  assert.strictEqual(info.pw, pw);
  assert.strictEqual(info.keysLen, keys.length);
  assert.strictEqual(info.cacheLen, cache.length);
  const d = await e.call('get_data', { password: pw });
  assert.ok(Buffer.from(d.keys, 'base64').equals(keys));
  assert.ok(Buffer.from(d.cache, 'base64').equals(cache));
  const k = await e.call('keys', { phrase: 'word "quoted" \\ more' });
  assert.strictEqual(k.mnemonic, 'abandon "quoted" words\\ stub');
  const cfg = { password: 'p', networkType: 0, restoreHeight: 12, primaryAddress: 'Z', privateViewKey: 'v' };
  await e.call('create', { config: JSON.stringify(cfg) });
  assert.deepStrictEqual(JSON.parse((await e.call('info')).cfg), cfg);
  assert.deepStrictEqual(await e.call('prepare_txs', { json: '{"destinations":[]}', sweep: 1 }),
    { fee: '1', amount: '2', count: 1, sweep: 1, len: 19 });
  e.stop();
});

etest('ids the shell never uses are ignored; a non-finite sync progress is not sent as NaN', async () => {
  const e = new Engine(STUB);
  await e.start();
  const lines = [];
  e.proc.stdout.on('data', (d) => lines.push(String(d)));
  e.proc.stdin.write('{"id":-1,"m":"close"}\n{"id":9007199254740993,"m":"version"}\n{"id":0,"m":"version"}\n');
  await e.call('create', { config: '{"password":"p"}' });
  assert.ok(!lines.join('').includes('"id":-1') && !lines.join('').includes('"id":0,'), lines.join(''));
  const ev = [];
  e.on('wallet', (d) => ev.push(d));
  await e.call('sync');
  const prog = ev.filter((x) => x.type === 'progress').map((x) => x.percent);
  assert.deepStrictEqual(prog, [0.5, 0]);
  assert.deepStrictEqual(ev.find((x) => x.type === 'outputReceived'), { type: 'outputReceived', txid: 'ab"cd' });
  e.stop();
});

etest('a crash exits at once without a core file, and the next call starts a fresh engine', async () => {
  const cwd = process.cwd();
  // macOS can report a stack overflow as SIGBUS (10).
  for (const [addr, sigs] of [['CRASH-SEGV', [11]], ['CRASH-ABORT', [6]], ['CRASH-STACK', [10, 11]]]) {
    const logs = [];
    const e = new Engine(STUB, { log: (s) => logs.push(s) });
    const exited = new Promise((res) => e.once('exit', res));
    await assert.rejects(e.call('validate_address', { address: addr }), /stopped/);
    const x = await exited;
    assert.ok(sigs.includes(x.code - 128), addr + ' exited ' + x.code);
    assert.strictEqual(x.crashed, true);
    assert.ok(logs.some((l) => /fatal signal .*without a dump/.test(l)), logs.join('\n'));
    assert.deepStrictEqual(await e.call('version'), { version: 'stub-1' });
    e.stop();
  }
  assert.ok(!fs.readdirSync(cwd).some((n) => /^core(\.\d+)?$/.test(n)), 'no core file');
});

etest('an oversized request line is skipped and the engine keeps serving', async () => {
  const e = new Engine(STUB);
  await e.start();
  const big = '{"id":5,"m":"version","p":{"x":"' + 'A'.repeat(65 * 1024 * 1024) + '"}}\n';
  e.proc.stdin.write(big);
  assert.deepStrictEqual(await within(e.call('version'), 20000, 'after oversized'), { version: 'stub-1' });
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
    engine, gateway: { localBase: async () => '' }, tor: null, auth: { disarm() {}, consume() { return false; } },
    vault: { get: () => null, set() {}, delete() {} }, dataDir: dir, emit: () => {}, log: () => {},
  });
  w._unlocked = true;
  w.open = true;
  for (const bad of ['['.repeat(256 * 1024), 'not json', '[1]', 'null', '{"a":"' + 'x'.repeat(70000) + '"}']) {
    await assert.rejects(w.prepareTxs({ txConfigJson: bad }), /Bad transaction config/);
  }
  assert.ok(!calls.includes('prepare_txs'), calls.join(','));
  const r = await w.prepareTxs({ txConfigJson: '{"destinations":[{"address":"Z","amount":"1"}]}' });
  assert.ok(r.token);
  assert.ok(calls.includes('prepare_txs'));
});

etest('deeply nested JSON from the page gets a clean error, never a crash', async () => {
  const e = new Engine(STUB);
  await e.call('create', { config: '{"password":"p"}' });
  const exits = [];
  e.on('exit', (x) => exits.push(x));
  await assert.rejects(e.call('prepare_txs', { json: '['.repeat(256 * 1024 - 64), sweep: 0 }), /Invalid request: json/);
  await assert.rejects(e.call('prepare_txs', { json: '{"a":'.repeat(50000), sweep: 0 }), /Invalid request: json/);
  await assert.rejects(e.call('create', { config: '['.repeat(60000) }), /Invalid request: config/);
  // depth inside strings doesn't count; 64 levels is fine
  assert.strictEqual((await e.call('prepare_txs', { json: '{"x":"[[[[[[[[[[[[' + '['.repeat(1000) + '"}', sweep: 0 })).fee, '1');
  assert.strictEqual((await e.call('prepare_txs', { json: '{"a":' + '['.repeat(63) + ']'.repeat(63) + '}', sweep: 0 })).fee, '1');
  e.proc.stdin.write('{"id":77,"m":"version","p":' + '['.repeat(1000000) + '\n');
  assert.deepStrictEqual(await e.call('version'), { version: 'stub-1' });
  assert.strictEqual(exits.length, 0);
  e.stop();
});

test('wallet.js: a combine needs the PIN, a known asset and the review token, like a send', async () => {
  const { WalletPlugin } = require('../src/main/wallet');
  const calls = [];
  const w = Object.create(WalletPlugin.prototype);
  let armed = false;
  Object.assign(w, {
    q: Promise.resolve(), open: true, _unlocked: true, prepared: null, nodeUrl: '', log() {},
    auth: { disarm() { armed = false; }, consume() { const a = armed; armed = false; return a; } },
    engine: { call: async (m, p) => { calls.push([m, p]); return m === 'prepare_combine' ? { fee: '1', amount: '2', count: 1, inputs: 3, left: 0 } : { txs: [] }; } },
    _persist: async () => {},
  });
  for (const asset of ['', 'BTC', 'ZEPH', '__proto__']) await assert.rejects(w.prepareCombine({ asset }), /Bad asset/);
  assert.strictEqual(calls.filter((c) => c[0] === 'prepare_combine').length, 0);
  const r = await w.prepareCombine({ asset: 'ZSD', address: 'someone else' });
  assert.deepStrictEqual(calls.find((c) => c[0] === 'prepare_combine')[1], { asset: 'ZSD' }, 'no address ever reaches the engine');
  await assert.rejects(w.relayPrepared({ token: r.token }), /not authorized/);
  armed = true;
  await assert.rejects(w.relayPrepared({ token: 'x'.repeat(32) }), /no longer ready/);
  armed = true;
  await w.relayPrepared({ token: r.token });
  assert.strictEqual(calls.filter((c) => c[0] === 'relay_prepared').length, 1);
  w._unlocked = false;
  await assert.rejects(w.prepareCombine({ asset: 'ZSD' }), /locked/);
});

etest('engine: coins and prepare_combine take an asset and nothing else', async () => {
  const e = new Engine(STUB);
  await e.call('create', { config: JSON.stringify({ password: 'p', networkType: 0 }) });
  assert.strictEqual((await e.call('coins')).ZPH, 3);
  assert.strictEqual((await e.call('prepare_combine', { asset: 'ZPH' })).asset, 'ZPH');
  await assert.rejects(e.call('prepare_combine', {}), /Invalid request: asset/);
  await assert.rejects(e.call('prepare_combine', { asset: 'ZPH', address: 'x' }), /Invalid request: unknown field/);
  e.stop();
});
