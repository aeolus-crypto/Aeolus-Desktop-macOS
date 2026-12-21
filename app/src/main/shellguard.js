'use strict';
// Electron shell guards that don't belong to any one window (audit §6 and §8).
//
//  - Release builds refuse debugging switches. The Electron fuses (package.json build.electronFuses)
//    already turn off --inspect, NODE_OPTIONS and ELECTRON_RUN_AS_NODE; Chromium's remote debugging
//    (the DevTools protocol on a port or pipe) has no fuse and would let any local program drive the
//    unlocked page and its bridge.
//  - Every renderer is sandboxed, whatever a window asks for.
//  - Any web contents other than the wallet window (there should be none) gets no popups, no
//    webviews and no navigation off app://aeolus/.

const SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins',
  'inspect', 'inspect-brk', 'inspect-port', 'inspect-publish-uid', 'debug', 'debug-brk', 'js-flags'];
const ARG_RE = /^--?(remote-debugging-|remote-allow-origins|inspect|debug(-brk)?(=|$)|js-flags)/;
const OURS = /^app:\/\/aeolus\//;

function debugSwitchesGiven(app, argv = process.argv) {
  return argv.some((a) => ARG_RE.test(a)) || SWITCHES.some((s) => app.commandLine.hasSwitch(s));
}

function install(app) {
  if (app.isPackaged && debugSwitchesGiven(app)) {
    process.stderr.write('Aeolus Wallet: debugging switches are not allowed in release builds.\n');
    app.exit(1);
    process.exit(1);
  }
  app.enableSandbox();
  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.on('will-navigate', (e, url) => { if (!OURS.test(url)) e.preventDefault(); });
    wc.on('will-redirect', (e, url) => { if (!OURS.test(url)) e.preventDefault(); });
  });
}

module.exports = { install, debugSwitchesGiven };
