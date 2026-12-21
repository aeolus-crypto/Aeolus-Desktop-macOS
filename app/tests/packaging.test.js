'use strict';
// macOS packaging: what must not get lost in a merge (helpers included, ad-hoc signing settings).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const pkg = require('../package.json');
const mac = pkg.build.mac;

test('the engine and tor of the right architecture are packaged and signed on their own', () => {
  const bin = pkg.build.extraResources.find((r) => r.to === 'bin');
  assert.deepStrictEqual(bin, { from: 'resources/bin-mac/${arch}', to: 'bin', filter: ['aeolus-engine', 'tor'] });
  assert.ok(new RegExp(mac.signIgnore[0]).test('/x/Aeolus Wallet.app/Contents/Resources/bin/tor'));
  assert.ok(fs.existsSync(path.join(APP, pkg.build.afterPack)));
});

test('ad-hoc signature with the hardened runtime and only the needed entitlements', () => {
  assert.strictEqual(mac.identity, '-');
  assert.strictEqual(mac.hardenedRuntime, true);
  for (const f of [mac.entitlements, mac.entitlementsInherit]) {
    const keys = [...fs.readFileSync(path.join(APP, f), 'utf8').matchAll(/<key>(.*?)<\/key>/g)].map((m) => m[1]).sort();
    assert.deepStrictEqual(keys, ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.disable-library-validation', 'com.apple.security.device.camera']);
  }
});

test('the Keychain is required and Touch ID reports unavailable', async () => {
  const make = (ok) => require('../src/platform/darwin').create({
    app: { getPath: () => '/tmp/a' }, resourcesBin: '/nonexistent',
    safeStorage: { isEncryptionAvailable: () => ok, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
  });
  assert.strictEqual(make(false).secureBackend(), 'weak');
  assert.throws(() => make(false).seal(Buffer.from('x')));
  const p = make(true);
  assert.deepStrictEqual(p.unseal(p.seal(Buffer.from([0, 255, 7]))), Buffer.from([0, 255, 7]));
  assert.strictEqual(p.torBinary(), null);
  assert.strictEqual(p.biometric.available(), false);
  assert.strictEqual(await p.biometric.verify(), 'unavailable');
});

test('electron-builder at 26.18+ with the tar fix', () => {
  const lock = require('../package-lock.json');
  assert.match(pkg.devDependencies['electron-builder'], /^26\.(1[89]|[2-9]\d)\./);
  assert.match(lock.packages['node_modules/tar'].version, /^8\.(0\.[2-9]|[1-9])/);
});
