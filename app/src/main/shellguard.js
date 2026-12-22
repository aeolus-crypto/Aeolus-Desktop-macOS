'use strict';
// The Electron fuses turn off --inspect, NODE_OPTIONS and ELECTRON_RUN_AS_NODE, but remote debugging has no
// fuse and would let any local program drive the unlocked page, so release builds refuse those switches.

const path = require('path');
const { pathToFileURL } = require('url');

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
  // Chromium would download a dictionary from Google at start, outside Tor.
  app.on('session-created', (s) => { s.setSpellCheckerLanguages([]); s.setSpellCheckerEnabled(false); });
  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.on('will-navigate', (e, url) => { if (!OURS.test(url)) e.preventDefault(); });
    wc.on('will-redirect', (e, url) => { if (!OURS.test(url)) e.preventDefault(); });
  });
}

// The file URL for an app://aeolus/ address, or null. A backslash is refused because file URLs read it as a
// slash, so "..\\" would climb out of the page's folder.
function pageFile(www, address) {
  let rel;
  try {
    const u = new URL(address);
    if (u.host !== 'aeolus') return null;
    rel = decodeURIComponent(u.pathname);
  } catch (_) { return null; }
  if (/[\\\0]/.test(rel)) return null;
  const file = path.join(www, rel === '/' ? 'index.html' : rel);
  return file.startsWith(www + path.sep) ? pathToFileURL(file).href : null;
}

module.exports = { install, pageFile, debugSwitchesGiven };
