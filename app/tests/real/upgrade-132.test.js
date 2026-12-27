'use strict';
// A wallet made by the released 1.3.2 (its app code and its engine) is opened by this version, with interruptions.
//   AEOLUS_132_SRC      app/src of v1.3.2
//   AEOLUS_132_ENGINE   aeolus-engine of v1.3.2
//   AEOLUS_ENGINE       aeolus-engine as released, not the stagenet one
//   AEOLUS_TEST_PYTHON  a python3 with pynacl and pycryptodome
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const h = require('./harness');

const { AEOLUS_132_SRC: SRC, AEOLUS_132_ENGINE: OLD, AEOLUS_ENGINE: NEW, AEOLUS_TEST_PYTHON: PY } = process.env;
const NODE = 'https://node.lateo.dev:443', FROM = 900000, PIN = h.PIN;
const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('upgrade of a real 1.3.2 wallet', { skip: !(SRC && OLD && NEW && PY) && 'needs the released 1.3.2', timeout: 900_000 }, async (t) => {
  const dir = h.tmp('aeo-132-'), link = { up: true, slow: 0, blocks: 0 }, running = [];
  let sim = 0;
  const proxy = net.createServer((c) => {
    if (!link.up) { c.destroy(); return; }
    const u = net.connect(sim, '127.0.0.1');
    for (const [x, y] of [[c, u], [u, c]]) { x.on('error', () => {}); x.on('close', () => y.destroy()); }
    c.on('data', (d) => { const b = d.includes('get_blocks') || d.includes('getblocks'); if (b) link.blocks++; setTimeout(() => u.write(d), b ? link.slow : link.slow ? 1 : 0); });
    u.pipe(c);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));

  function start(src, bin) {
    const { Sealer, SealedStore } = require(path.join(src, 'core/sealed')), { NativeAuth } = require(path.join(src, 'core/auth'));
    const { Engine } = require(path.join(src, 'main/engine')), { WalletPlugin } = require(path.join(src, 'main/wallet'));
    const { Gateway } = require(path.join(src, 'core/gateway'));
    const sealer = new Sealer(path.join(dir, 'secure'), fakePlatform), st = (n) => new SealedStore(sealer, n);
    const events = [], logs = [], log = (s) => logs.push(s);
    const e = new Engine(bin, { log, folder: path.join(dir, 'zephyr') });
    // the app's own gateway and its check of who connects; only its way out leads to the stand-in
    const gateway = new Gateway({ autoTrust: true, tor: null, pins: st('pins'), getTorMode: () => 'off', log, allowedPids: h.LSOF ? () => [process.pid, e.proc && e.proc.pid] : null });
    gateway._upstream = () => new Promise((res, rej) => { const s = net.connect(proxy.address().port, '127.0.0.1', () => res(s)); s.once('error', rej); });
    const w = new WalletPlugin({ engine: e, gateway, tor: null, auth: new NativeAuth(st('auth')), vault: st('vault'), sealer, page: st('web'), dataDir: dir, emit: (x) => events.push(x), log });
    w.retryMs = 5;
    const a = { w, e, events, logs, open: (mnemonic, address, extra) => w.openWallet({ config: Object.assign({ mnemonic, restoreHeight: FROM, server: { uri: NODE } }, extra), expectAddress: address }),
      async quit() { const gone = e.proc && new Promise((r) => e.once('exit', r)); await w.shutdown(); e.stop(); await gone; gateway.reset(); } };
    running.push(a);
    return a;
  }
  const unlocked = async (src, bin) => { const a = start(src, bin); assert.ok((await a.w.unlock({ pin: PIN })).ok); return a; };
  const HERE = path.join(__dirname, '..', '..', 'src');
  const next = () => unlocked(HERE, NEW);
  let node = null;
  t.after(() => { for (const a of running) if (a.e.proc) a.e.proc.kill('SIGKILL'); if (node) node.kill('SIGKILL'); proxy.close(); });

  const maker = start(HERE, NEW), W = await maker.w.createKeys();
  await maker.quit();
  node = spawn(PY, ['-I', path.join(__dirname, 'mainnet_sim.py'), W.address, W.viewKey], { stdio: ['ignore', 'pipe', 'inherit'] });
  sim = Number(await new Promise((res, rej) => { node.stdout.once('data', (d) => res(String(d))); node.once('exit', () => rej(new Error('mainnet_sim.py stopped'))); }));

  let a = start(SRC, OLD);
  assert.ok(a.w.enrollSendPin({ pin: PIN }).ok);
  await a.open(W.mnemonic, W.address);
  await a.w.createSubaddress({ label: 'one', minCount: 1 });
  await a.w.sync();
  const bal = await a.w.getBalances(), ids = (r) => [...new Set(r.txs.map((x) => x.hash + ' ' + x.height))].sort(), hist = ids(await a.w.getTxHistory());
  assert.strictEqual(bal.total.ZPH, String(18n * h.COIN));
  await a.quit();
  const files = ['keys.bin', 'cache.bin'].map((f) => path.join(dir, 'zephyr', f)), before = files.map(sha);
  const same = () => assert.deepStrictEqual(files.map(sha), before, 'the old files changed');

  a = start(HERE, NEW);
  assert.ok(a.w.needsPin && !a.w.hasWallet);
  await assert.rejects(a.open(W.mnemonic, W.address), /locked/);
  assert.strictEqual((await a.w.unlock({ pin: '999111' })).ok, false);
  assert.ok((await a.w.unlock({ pin: PIN })).ok);
  await assert.rejects(a.open('', W.address), /old wallet files are still here/);
  await assert.rejects(a.open((await a.w.createKeys()).mnemonic, W.address), /different address/);
  assert.ok(!a.w.hasWallet && a.w.needsPin);
  same();

  link.up = false;
  assert.strictEqual((await a.open(W.mnemonic, W.address, { subaddresses: 1 })).scanning, true);
  await assert.rejects(a.w.sync());
  assert.deepStrictEqual([await a.w.getBalances(), await a.w.getTxHistory()], [{ scanning: true }, { scanning: true }]);
  assert.ok(!a.events.some((e) => e.type === 'balancesChanged'));
  link.up = true;

  link.slow = 800; link.blocks = 0;
  let run = a.w.sync().catch((e) => e);
  while (link.blocks < 2) await h.sleep(5);
  a.e.proc.kill('SIGKILL');
  assert.match((await run).message, /stopped/);
  a = await next();
  assert.ok(!a.w.needsPin && a.w.scan.hold);
  await a.open('', W.address);
  assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
  await assert.rejects(a.w.prepareTxs({ txConfigJson: '{}' }), /still being scanned/);

  link.blocks = 0;
  run = a.w.sync().catch(() => {});
  while (link.blocks < 1) await h.sleep(5);
  await a.quit(); await run;
  a = await next();
  await a.open(W.mnemonic, W.address, { subaddresses: 1 });
  assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
  link.slow = 0;
  assert.strictEqual((await a.w.sync()).unfinished, false);
  assert.deepStrictEqual(await a.w.getBalances(), bal);
  assert.deepStrictEqual(ids(await a.w.getTxHistory()), hist);
  assert.strictEqual((await a.w.createSubaddress({ label: '' })).index, 2);
  same();
  await a.quit();

  a = await unlocked(SRC, OLD);
  await a.open('', W.address);
  assert.deepStrictEqual(await a.w.getBalances(), bal, '1.3.2 still opens its files');
  await a.quit();
  a = await next();
  await a.open('', W.address);
  assert.deepStrictEqual(await a.w.getBalances(), bal);
  await a.w.wipe();
  assert.deepStrictEqual(fs.readdirSync(a.w.dir), []);
  await a.quit();
});
