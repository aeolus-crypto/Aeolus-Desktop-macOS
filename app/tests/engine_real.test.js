'use strict';
// The built engine with the app's own wallet code, without a network. build_app.sh sets AEOLUS_ENGINE.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Engine } = require('../src/main/engine');
const { WalletPlugin } = require('../src/main/wallet');
const { Sealer, SealedStore } = require('../src/core/sealed');
const { NativeAuth } = require('../src/core/auth');

const BIN = process.env.AEOLUS_ENGINE;
const PIN = '258147', START = 700000;
const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };

function start(dir) {
  const sealer = new Sealer(path.join(dir, 'secure'), fakePlatform), st = (n) => new SealedStore(sealer, n);
  const engine = new Engine(BIN, { folder: path.join(dir, 'zephyr') });
  const w = new WalletPlugin({
    engine, gateway: { localBase: async () => 'http://127.0.0.1:9', post: async () => { throw new Error('offline'); } },
    tor: null, auth: new NativeAuth(st('auth')), vault: st('vault'), sealer, page: st('web'), dataDir: dir, log: () => {}, emit: () => {},
  });
  w.retryMs = 1;
  return { w, engine,
    open: (mnemonic, address) => w.openWallet({ config: { mnemonic, restoreHeight: START }, expectAddress: address }),
    async quit() { const gone = new Promise((r) => engine.once('exit', r)); await w.shutdown(); engine.stop(); await gone; } };
}

test('the built engine: create, restore, wrong password, reopen, upgrade, delete', { skip: !BIN && 'no engine built' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-real-')), running = [];
  t.after(() => { for (const a of running) if (a.engine.proc) a.engine.proc.kill('SIGKILL'); });
  const next = () => { const a = start(dir); running.push(a); return a; };
  let a = next();
  const K = await a.w.createKeys();
  assert.match(K.address, /^ZEPHYR/);
  assert.strictEqual(K.mnemonic.split(' ').length, 25);
  assert.deepStrictEqual(await a.w.restoreKeys({ phrase: K.mnemonic }), K);
  await assert.rejects(a.w.restoreKeys({ phrase: K.mnemonic.replace(/^\S+/, 'nonsense') }));
  assert.strictEqual((await a.w.validateAddress({ address: K.address })).valid, true);
  assert.deepStrictEqual(fs.readdirSync(a.w.dir), [], 'no key files left');

  assert.ok(a.w.enrollSendPin({ pin: PIN }).ok);
  const old = ['keys.bin', 'cache.bin'], same = () => { for (const n of old) assert.strictEqual(fs.readFileSync(path.join(a.w.dir, n), 'utf8'), 'old ' + n); };
  for (const n of old) fs.writeFileSync(path.join(a.w.dir, n), 'old ' + n);
  await a.quit();

  a = next();
  assert.ok(a.w.needsPin);
  assert.strictEqual((await a.w.unlock({ pin: '999111' })).ok, false);
  await assert.rejects(a.open(K.mnemonic, K.address), /locked/);
  assert.ok((await a.w.unlock({ pin: PIN })).ok);
  await assert.rejects(a.open((await a.w.createKeys()).mnemonic, K.address), /different address/);
  assert.ok(a.w.needsPin);
  const o = await a.open(K.mnemonic, K.address);
  assert.deepStrictEqual([o.address, o.viewKey, o.viewOnly, o.scanning], [K.address, K.viewKey, false, true]);
  await assert.rejects(a.w.sync(), (e) => e.code === 11);
  assert.deepStrictEqual([await a.w.getBalances(), await a.w.getTxHistory()], [{ scanning: true }, { scanning: true }]);
  await assert.rejects(a.w.prepareTxs({ txConfigJson: '{}' }), /still being scanned/);
  same();
  a.engine.proc.kill('SIGKILL');
  await new Promise((r) => a.engine.once('exit', r));

  a = next();
  assert.ok(!a.w.needsPin && (await a.w.unlock({ pin: PIN })).ok);
  assert.deepStrictEqual([(await a.open('', K.address)).address, a.w.scan], [K.address, { hold: true, from: START }]);
  assert.strictEqual((await a.engine.call('node')).restoreHeight, START);
  await a.engine.call('close');
  await assert.rejects(a.engine.call('open', { file: a.w.walletFile, password: 'wrong' }), (e) => e.code === 9);
  if (process.platform === 'darwin') {
    const outside = path.join(dir, 'outside.zph');
    await assert.rejects(a.engine.call('create', { file: outside, password: 'x', mnemonic: K.mnemonic, restoreHeight: 0 }), /not permitted/i);
    assert.ok(!fs.existsSync(outside));
  }
  a.w._lost();
  fs.writeFileSync(a.w.walletFile, 'broken');
  assert.strictEqual((await a.open(K.mnemonic, K.address)).scanning, true);
  assert.strictEqual(fs.readFileSync(a.w.walletFile + '.old', 'utf8'), 'broken');
  same();
  await a.w.wipe();
  assert.deepStrictEqual(fs.readdirSync(a.w.dir), []);
  await a.quit();
});
