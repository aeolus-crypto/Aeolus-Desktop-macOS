'use strict';
const test = require('node:test');
const assert = require('node:assert');

test('fuses: package.json turns off Node, inspect and NODE_OPTIONS, turns on asar-only and integrity', () => {
  const f = require('../package.json').build.electronFuses;
  assert.ok(f, 'build.electronFuses missing');
  assert.strictEqual(f.runAsNode, false);
  assert.strictEqual(f.enableNodeOptionsEnvironmentVariable, false);
  assert.strictEqual(f.enableNodeCliInspectArguments, false);
  assert.strictEqual(f.enableEmbeddedAsarIntegrityValidation, true);
  assert.strictEqual(f.onlyLoadAppFromAsar, true);
  assert.strictEqual(f.enableCookieEncryption, true);
  assert.strictEqual(f.grantFileProtocolExtraPrivileges, false);
});

function loadMain({ isPackaged, argv }) {
  const Module = require('module');
  const calls = { exit: [], sandbox: 0, handlers: {} };
  const app = {
    isPackaged, setName() {}, requestSingleInstanceLock: () => true, quit() {},
    exit: (c) => calls.exit.push(c), enableSandbox: () => { calls.sandbox++; },
    commandLine: { hasSwitch: (s) => argv.some((a) => a === '--' + s || a.startsWith('--' + s + '=')) },
    whenReady: () => new Promise(() => {}), on: (ev, fn) => { calls.handlers[ev] = fn; }, getPath: () => '/tmp',
  };
  const fake = {
    app, BrowserWindow: function () {}, ipcMain: { handle() {}, on() {} }, protocol: { registerSchemesAsPrivileged() {} },
    net: {}, session: {}, safeStorage: {}, clipboard: {}, Notification: {}, shell: {}, Menu: {}, nativeImage: {}, powerMonitor: { on() {} },
  };
  const origLoad = Module._load;
  const origExit = process.exit;
  const origArgv = process.argv;
  const mainPath = require.resolve('../src/main/main.js');
  delete require.cache[mainPath];
  Module._load = function (req, ...rest) { return req === 'electron' ? fake : origLoad.call(this, req, ...rest); };
  process.exit = (c) => { calls.exit.push(c); throw Object.assign(new Error('exit'), { isExit: true }); };
  process.argv = ['aeolus-wallet', ...argv];
  const origRes = process.resourcesPath;
  process.resourcesPath = '/tmp/aeolus-test-resources';
  try { require(mainPath); } catch (e) { if (!e.isExit) throw e; } finally {
    Module._load = origLoad; process.exit = origExit; process.argv = origArgv; process.resourcesPath = origRes; delete require.cache[mainPath];
  }
  return calls;
}

test('release build exits when started with remote debugging or inspector switches', () => {
  for (const sw of ['--remote-debugging-port=9222', '--remote-debugging-pipe', '--inspect', '--inspect-brk=9229', '--js-flags=--expose-gc']) {
    const c = loadMain({ isPackaged: true, argv: [sw] });
    assert.ok(c.exit.includes(1), 'did not exit for ' + sw);
  }
});

test('release build starts normally without debugging switches, with every renderer sandboxed', () => {
  const c = loadMain({ isPackaged: true, argv: [] });
  assert.deepStrictEqual(c.exit, []);
  assert.strictEqual(c.sandbox, 1);
  assert.ok(c.handlers['web-contents-created'], 'no web-contents-created guard');
});

test('web-contents-created guard denies popups, webviews and outside navigation', () => {
  const c = loadMain({ isPackaged: true, argv: [] });
  const ev = {}; let openHandler = null;
  const wc = { setWindowOpenHandler: (f) => { openHandler = f; }, on: (n, f) => { ev[n] = f; } };
  c.handlers['web-contents-created']({}, wc);
  assert.deepStrictEqual(openHandler({ url: 'https://example.com' }), { action: 'deny' });
  let prevented = 0; const e = { preventDefault: () => { prevented++; } };
  ev['will-attach-webview'](e);
  ev['will-navigate'](e, 'https://evil.example/');
  ev['will-navigate'](e, 'app://aeolus/index.html');
  assert.strictEqual(prevented, 2);
});

test('the page can only load files from its own folder', () => {
  const { pageFile } = require('../src/main/shellguard');
  const at = (p) => pageFile('/app/www', 'app://aeolus/' + p);
  assert.strictEqual(at(''), 'file:///app/www/index.html');
  assert.strictEqual(at('desktop/desktop.js?v=1'), 'file:///app/www/desktop/desktop.js');
  for (const p of ['..%2fpackage.json', 'a/..%2f..%2f..%2fetc/passwd', '%5c..%5c..%5cpackage.json', '..%5cpackage.json', 'a%00.js', '%zz', '..%2fwww-other/x']) {
    assert.strictEqual(at(p), null, p);
  }
  assert.strictEqual(pageFile('/app/www', 'app://evil/index.html'), null);
});

test('a covered window does not lock the wallet, a hidden one does', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const body = /win\.on\('hide', (\(\) => \{[\s\S]*?\n  \})\);/.exec(src)[1];
  const locks = (visible, appHidden) => {
    let n = 0;
    new Function('win', 'app', 'prefs', 'ctx', 'return ' + body)({ isVisible: () => visible }, { isHidden: () => appHidden },
      () => ({ lockOnHide: true }), { autoLock: { request() { n++; } } })();
    return n;
  };
  assert.equal(locks(true, false), 0);
  assert.equal(locks(false, false), 1);
  assert.equal(locks(true, true), 1);
});

test('sleep, lid close and wake-up reach a running combine, and it keeps the Mac awake meanwhile', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(src, /'suspend', \(\) => \{ clearTimeout\(wake\); ctx\.wallet\.combine\.sleep\(true\);/);
  assert.match(src, /'resume',[\s\S]{0,120}setTimeout\(\(\) => ctx\.wallet\.combine\.sleep\(false\), 5_000\)/);
  assert.match(src, /keepAwake\(e\.state === 'start' \|\| e\.state === 'batch'\)/);
});
