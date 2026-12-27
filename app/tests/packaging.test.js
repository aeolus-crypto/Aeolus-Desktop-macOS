'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const pkg = require('../package.json');
const mac = pkg.build.mac;
const { config, BUILDS } = require('../scripts/build_config');

test('each Mac build packages its own engine and tor, Electron and minimum macOS', () => {
  const want = {
    'apple-silicon': ['arm64', 'arm64', '13.0', '45.8.2'],
    intel: ['x64', 'x64', '13.0', '45.8.2'],
    'intel-macos12': ['x64', 'x64-macos12', '12.0', '43.10.1'],
  };
  assert.deepStrictEqual(Object.keys(BUILDS), Object.keys(want));
  for (const [name, [arch, bin, minimum, electron]] of Object.entries(want)) {
    const c = config(name);
    assert.deepStrictEqual(c.extraResources.find((r) => r.to === 'bin'),
      { from: 'resources/bin-mac/' + bin, to: 'bin', filter: ['aeolus-engine', 'tor'] });
    assert.deepStrictEqual(c.mac.target, [{ target: 'dmg', arch: [arch] }]);
    assert.strictEqual(c.mac.minimumSystemVersion, minimum);
    assert.strictEqual(c.electronVersion, electron);
    assert.match(c.electronDownload.checksums[`electron-v${electron}-darwin-${arch}.zip`], /^[0-9a-f]{64}$/);
    assert.ok(c.artifactName.includes('-' + name + '.'));
    assert.strictEqual(c.mac.identity, '-');
    assert.deepStrictEqual(c.electronFuses, pkg.build.electronFuses);

    const script = fs.readFileSync(path.join(APP, '..', 'macos', 'build_app.sh'), 'utf8');
    assert.match(script, new RegExp(`\\n  ${name}\\)[^\\n]*\\n[^\\n]*MACOS_MIN=${minimum.replace('.', '\\.')} BIN_NAME=${bin} ;;`));
  }
  assert.throws(() => config('toString'));
  assert.strictEqual(pkg.devDependencies.electron, BUILDS.intel.electron);
});

test('the engine and tor are signed on their own, without the JIT entitlement', () => {
  assert.ok(new RegExp(mac.signIgnore[0]).test('/x/Aeolus Wallet.app/Contents/Resources/bin/tor'));
  assert.ok(fs.existsSync(path.join(APP, pkg.build.afterPack)));
});

test('ad-hoc signature with the hardened runtime and only the needed entitlements', () => {
  assert.strictEqual(mac.identity, '-');
  assert.strictEqual(mac.hardenedRuntime, true);
  for (const f of [mac.entitlements, mac.entitlementsInherit]) {
    const keys = [...fs.readFileSync(path.join(APP, f), 'utf8').matchAll(/<key>(.*?)<\/key>/g)].map((m) => m[1]).sort();
    assert.deepStrictEqual(keys, ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.disable-library-validation']);
  }
});

test('the Keychain is required', () => {
  const make = (ok) => require('../src/platform/darwin').create({
    app: { getPath: () => '/tmp/a' }, resourcesBin: '/nonexistent',
    safeStorage: { isEncryptionAvailable: () => ok, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
  });
  assert.strictEqual(make(false).secureBackend(), 'weak');
  assert.throws(() => make(false).seal(Buffer.from('x')));
  const p = make(true);
  assert.deepStrictEqual(p.unseal(p.seal(Buffer.from([0, 255, 7]))), Buffer.from([0, 255, 7]));
  assert.strictEqual(p.torBinary(), null);
});

test('electron-builder at 26.18+ with the tar fix', () => {
  const lock = require('../package-lock.json');
  assert.match(pkg.devDependencies['electron-builder'], /^26\.(1[89]|[2-9]\d)\./);
  assert.match(lock.packages['node_modules/tar'].version, /^8\.(0\.[2-9]|[1-9])/);
});

test('every place that names the version has the one from package.json', () => {
  const lock = require('../package-lock.json');
  assert.deepStrictEqual([lock.version, lock.packages[''].version], [pkg.version, pkg.version]);
  assert.ok(pkg.description.includes('v' + pkg.version + ':'));
  assert.strictEqual(config('intel').artifactName, 'Aeolus-Wallet-v' + pkg.version + '-intel.${ext}');
  const want = { 'app/www/index.html': 2, 'app/www/desktop/desktop.js': 3, 'README.md': 3, '.github/release-notes.md': 5 };
  for (const [file, n] of Object.entries(want)) {
    const text = fs.readFileSync(path.join(APP, '..', file), 'utf8');
    const named = [...text.matchAll(/(?:Aeolus[- ]Wallet |Aeolus-Wallet-|class="s">|VER = '|new in |This is )v(\d+(?:\.\d+)+)/g)].map((m) => m[1]);
    assert.deepStrictEqual(named, Array(n).fill(pkg.version), file);
  }
});
