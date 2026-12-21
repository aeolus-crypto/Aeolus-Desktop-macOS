'use strict';
// Aeolus Wallet desktop shell (Electron main process).
//
//   renderer (index.html + desktop layer, sandboxed, strict CSP, no Node)
//      │  window.Capacitor.Plugins.ZephyrWallet / SecureStorage, window.Android   (preload bridge)
//      ▼  ipc 'zw' / 'ss' / 'shell'
//   main:  WalletPlugin ── aeolus-engine (helper process, Zephyr core)
//          Gateway ── TLS / Tor ── nodes            Tor (tor binary)        platform/darwin.js

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  app, BrowserWindow, ipcMain, protocol, net, session, safeStorage, clipboard, Notification, shell, Menu, nativeImage, Tray, powerMonitor,
} = require('electron');

const platformLayer = require('../platform');
const { Sealer, SealedStore } = require('../core/sealed');
const { NativeAuth } = require('../core/auth');
const { Tor } = require('../core/tor');
const { Gateway, SYNC_LIMITS } = require('../core/gateway');
const { proxyPlan } = require('../core/netpolicy');
const { Engine } = require('./engine');
const { WalletPlugin } = require('./wallet');
const { BackgroundSync, PaymentAlerts, AutoLock } = require('./background');
const privacy = require('../core/privacy');

app.setName('Aeolus Wallet');
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Release builds refuse debugging switches; every renderer sandboxed (shellguard.js).
require('./shellguard').install(app);

// The page is served from app://aeolus/ (a standard, secure origin: crypto.subtle works, no file://).
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: false } }]);

const ROOT = path.join(__dirname, '..', '..');
const WWW = app.isPackaged ? path.join(process.resourcesPath, 'www') : path.join(ROOT, 'build', 'www');
const BIN = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(ROOT, 'resources', 'bin-mac', process.arch);
const ICON = app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(ROOT, 'resources', 'icons', 'icon.png');

let win = null;
let ctx = null;   // { platform, sealer, secure, settings, auth, tor, gateway, engine, wallet, alerts, bg, autoLock }
let tray = null;
let quitting = false;
let pageLocked = true;
let unlockedOnce = false;  // the PIN was entered at least once in this app run      // the page starts on its lock screen; it reports every change ('lockState')
let hideHintShown = false;
const logLines = [];
function log(s) {
  logLines.push(new Date().toISOString() + ' ' + privacy.redact(s));   // never keep keys, addresses or amounts
  if (logLines.length > 400) logLines.shift();
}

function setUp() {
  const platform = platformLayer.load({ app, safeStorage, resourcesBin: BIN });
  const sealer = new Sealer(path.join(platform.paths.data, 'secure'), platform);
  const settings = new SealedStore(sealer, 'settings');
  const sget = (k) => { try { return settings.get(k); } catch (_) { return null; } };
  const keyringOk = platform.secureBackend() === 'keychain';
  const biometricOn = () => sget('bio_enabled') === true && platform.biometric.available();
  const authStore = new SealedStore(sealer, 'auth');
  const auth = new NativeAuth(authStore, biometricOn);
  // Tor up/down/new port: re-route the page right away (no window wait, no leak while it starts)
  const tor = new Tor({ binary: platform.torBinary(), dataDir: platform.paths.tor, log, onChange: () => { if (ctx) applyProxy(); } });
  // Default 'off': Tor only runs when the user turns it on in Settings.
  try { if (sget('tor_default_v2') !== true) { settings.set('tor_mode', 'off'); settings.set('tor_default_v2', true); } } catch (_) {}
  const torMode = () => { const m = sget('tor_mode'); return m === 'onion' || m === 'all' ? m : 'off'; };
  const pins = new SealedStore(sealer, 'pins');   // one instance: the gateway's, and in `stores` (dropped on lock)
  const vault = new SealedStore(sealer, 'vault');
  const secure = new SealedStore(sealer, 'web');
  const engine = new Engine(path.join(BIN, 'aeolus-engine'), { log });
  // The local node ports only serve this process and the wallet engine (core/loopback.js).
  const gateway = new Gateway({ autoTrust: true,
    tor, pins, getTorMode: torMode, log,
    allowedPids: () => [process.pid, engine.proc && engine.proc.pid],
    limits: SYNC_LIMITS,
  });
  const wallet = new WalletPlugin({
    engine, gateway, tor, auth,
    vault,
    sealer,
    stores: [settings, authStore, pins, vault, secure],   // caches dropped on lock
    onWipe: () => wipeAll(),
    dataDir: platform.paths.data,
    emit: (e) => { if (win && !win.isDestroyed()) win.webContents.send('zw-event', e); },
    log,
    onPayment: () => {},
  });
  ctx = { sget, platform, sealer, secure, settings, auth, tor, gateway, engine, wallet, torMode };
  if (keyringOk && torMode() === 'all') tor.start();
  platform.biometric.refresh().then(pushBio);
  setUpBackground(sget, sealer, engine, wallet);
}

// Background sync while locked, payment alerts, auto-lock (main/background.js).
function setUpBackground(sget, sealer, engine, wallet) {
  const alertStore = new SealedStore(sealer, 'alerts');
  if (Array.isArray(wallet.stores)) wallet.stores.push(alertStore);   // key-storage: lock() drops its cache
  const alerts = new PaymentAlerts({
    store: alertStore,
    secret: () => (Buffer.isBuffer(wallet.sessionPw) ? wallet.sessionPw : null),   // key-storage; else memory only
    enabled: () => sget('payment_alerts') !== false,
    userIsLooking: () => !!(win && !win.isDestroyed() && win.isVisible() && win.isFocused() && !isLocked()),
    notify: showPaymentAlert,
    log,
  });
  const bg = new BackgroundSync({
    wallet,
    enabled: () => sget('bg_sync') !== false,
    isLocked,
    // Only after the first PIN entry of this run (key-storage: wallet.sessionReady; else the page's first unlock).
    sessionReady: () => (typeof wallet.sessionReady === 'boolean' ? wallet.sessionReady : unlockedOnce),
    log,
    onStatus: updateTray,
  });
  engine.on('wallet', (e) => { alerts.onEvent(e); bg.noteProgress(e); });
  const autoLock = new AutoLock({ idleMinutes: () => prefs().lockIdleMin, isLocked, lock: (why) => lockNow(why), log });
  Object.assign(ctx, { alerts, bg, autoLock });
}

// Locked = the key-storage layer says so (wallet.unlocked) when it has one, else the page's report.
function isLocked() {
  const w = ctx && ctx.wallet;
  if (w && typeof w.unlocked === 'boolean') return !w.unlocked;
  return pageLocked;
}

function prefs() {
  const g = (k, d) => { const v = ctx ? ctx.sget(k) : null; return v === null || v === undefined ? d : v; };
  const idle = Number(g('lock_idle_min', 5));
  return {
    runInBackground: g('run_in_bg', true) !== false,
    lockOnHide: g('lock_on_hide', true) !== false,      // lock when minimized or hidden
    lockIdleMin: [0, 1, 2, 5, 10, 15, 30].includes(idle) ? idle : 5,
    bgSync: g('bg_sync', true) !== false,
    paymentAlerts: g('payment_alerts', true) !== false,
  };
}

/** Locks now: native lock (key-storage layer) first, then the page shows its lock screen. */
async function lockNow(why) {
  if (!ctx) return;
  clipWatch(false); clearSensitiveClipboard();
  try { if (typeof ctx.wallet.lock === 'function') await ctx.wallet.lock(); } catch (e) { log('lock failed: ' + e.message); }
  if (win && !win.isDestroyed()) win.webContents.send('lock-now', String(why || ''));
  pageLocked = true;
  ctx.bg.kick();
  updateTray();
}

function showPaymentAlert(n) {
  if (!Notification.isSupported()) return;
  const body = n > 1 ? n + ' payments received' : 'Payment received';
  const note = new Notification({ title: 'Aeolus Wallet', body, silent: false, icon: ICON });
  note.on('click', showWindow);
  note.show();
}

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function quitApp() { quitting = true; app.quit(); }

function trayStatus() {
  const s = ctx && ctx.bg.status;
  if (!ctx || !ctx.wallet.open) return 'Wallet closed';
  const locked = isLocked();
  if (s && s.endHeight > 0 && s.height < s.endHeight - 1) {
    const pct = Math.floor((s.height / s.endHeight) * 100);
    return (locked ? 'Locked · ' : '') + 'Syncing ' + pct + '%';
  }
  if (locked && !prefs().bgSync) return 'Locked · not syncing';
  return (locked ? 'Locked · ' : '') + 'Synced' + (s && s.height ? ' · block ' + s.height.toLocaleString('en-US') : '');
}

let trayTimer = null;
function updateTray() {
  if (!tray || trayTimer) return;
  trayTimer = setTimeout(() => {
    trayTimer = null;
    if (!tray) return;
    const status = trayStatus();
    tray.setToolTip('Aeolus Wallet · ' + status);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Aeolus Wallet', click: showWindow },
      { label: status, enabled: false },
      { type: 'separator' },
      { label: 'Lock now', enabled: !isLocked(), click: () => lockNow('tray') },
      { type: 'separator' },
      { label: 'Quit Aeolus Wallet', click: quitApp },
    ]));
  }, 1000);
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(ICON).resize({ width: 18, height: 18 });
    tray = new Tray(img);
    updateTray();
  } catch (e) { log('tray unavailable: ' + e.message); tray = null; }
}

function fromOurPage(e) {
  const f = e.senderFrame;
  return win && e.sender === win.webContents && f && f === win.webContents.mainFrame && /^app:\/\/aeolus\//.test(f.url);
}

const ZW_METHODS = {
  warmUp: (w) => w.warmUp(),
  open: async (w, a) => {
    const restore = !w.hasWallet;
    if (restore) ctx.alerts.restoring = true;
    try { return await w.openWallet(a); } catch (e) { if (restore) ctx.alerts.restoring = false; throw e; }
  },
  setDaemon: (w, a) => w.setDaemon(a),
  setListener: (w) => w.setListener(),
  sync: (w) => w.sync(),
  stopSyncing: (w) => w.stopSyncing(),
  createKeys: (w) => w.createKeys(),
  restoreKeys: (w, a) => w.restoreKeys(a),
  createSubaddress: (w, a) => w.createSubaddress(a),
  getPrices: (w, a) => w.getPrices(a),
  getTxHistory: (w) => w.getTxHistory(),
  getBalances: (w) => w.getBalances(),
  validateAddress: (w, a) => w.validateAddress(a),
  getReserveInfo: (w) => w.getReserveInfo(),
  enrollSendPin: (w, a) => w.enrollSendPin(a),
  authorizeSend: (w, a) => w.authorizeSend(a),
  prepareTxs: (w, a) => w.prepareTxs(a),
  relayPrepared: async (w, a) => {
    const r = await w.relayPrepared(a);
    ctx.alerts.markOwn(((r && r.txs) || []).map((t) => t && t.hash));
    return r;
  },
  discardPrepared: (w) => w.discardPrepared(),
  rescanWallet: (w, a) => ctx.alerts.during(() => w.rescanWallet(a)),
  closeWallet: (w) => w.closeWallet(),
  wipe: (w) => wipeAll(),
  unlock: async (w, a) => {
    const r = await w.unlock(a);
    if (r && r.reason === 'wiped') pushBio();
    return r;
  },
  lock: (w) => w.lock(),
  isUnlocked: async (w) => w.isUnlocked(),
  httpPost: (w, a) => w.httpPost(a),
  torStart: (w) => { if (ctx.torMode() === 'off') throw new Error('Tor is off. Turn it on in Settings → Tor.'); return w.torStart(); },
  torStatus: (w) => w.torStatus(),
  // Desktop: the page syncs while unlocked; while locked the main process keeps syncing (background.js).
  startBackgroundSync: async () => { ctx.settings.set('bg_sync', true); ctx.bg.kick(); updateTray(); return { ok: true }; },
  stopBackgroundSync: async () => { ctx.settings.set('bg_sync', false); ctx.bg.kick(); updateTray(); return { ok: true }; },
  setPaymentAlerts: async (w, a) => { ctx.settings.set('payment_alerts', !!(a && a.enabled !== false)); return { ok: true }; },
  getBgLog: async () => ({
    state: 'desktop ' + process.platform + ' engine=' + (ctx.engine.version || '?') + ' keychain=' + ctx.platform.secureBackend(),
    log: privacy.redact(logLines.join('\n') + '\n\n=== Tor ===\n' + ctx.tor.diagnostics),
  }),
};

ipcMain.handle('zw', async (e, method, args) => {
  if (!fromOurPage(e)) throw new Error('denied');
  const f = Object.prototype.hasOwnProperty.call(ZW_METHODS, method) && ZW_METHODS[method];
  if (!f) throw new Error('Unknown: ' + method);
  return f(ctx.wallet, args && typeof args === 'object' ? args : {});
});

// SecureStorage: the page's secrets (encrypted seed, PIN pepper, lockout counters), not localStorage.
const KEY_RE = /^[A-Za-z0-9_]{1,64}$/;
ipcMain.handle('ss', async (e, op, key, value) => {
  if (!fromOurPage(e)) throw new Error('denied');
  const s = ctx.secure;
  if (op === 'clear') return s.clear();
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error('Invalid key');
  if (op === 'get') { const v = s.get(key); return v === null ? {} : { value: v }; }
  if (op === 'set') {
    if (typeof value !== 'string' || value.length > 64 * 1024) throw new Error('Invalid value');
    return s.set(key, value);
  }
  if (op === 'remove') return s.remove(key);
  throw new Error('bad op');
});

function bioState() {
  const a = ctx.platform.biometric.available();
  return { available: a, enabled: a && ctx.sget('bio_enabled') === true, name: ctx.platform.biometric.name };
}
function pushBio() { if (win && !win.isDestroyed()) win.webContents.send('bio-state', bioState()); }

ipcMain.on('bio-state-sync', (e) => { e.returnValue = fromOurPage(e) ? bioState() : { available: false, enabled: false }; });

ipcMain.handle('shell', async (e, cmd, arg) => {
  if (!fromOurPage(e)) throw new Error('denied');
  switch (cmd) {
    case 'setBiometricEnabled': {
      // Turning it on needs a real finger now, so nobody can enable it at an unlocked, unattended app.
      if (arg) {
        if (!ctx.wallet.unlocked) return bioState();
        const r = await ctx.platform.biometric.verify('Turn on fingerprint unlock', win.getNativeWindowHandle());
        ctx.settings.set('bio_enabled', r === 'ok');
      } else ctx.settings.set('bio_enabled', false);
      pushBio();
      return bioState();
    }
    case 'showBiometricPrompt': {
      const send = arg === 'send';
      // A finger can't open the wrapped wallet key: after a restart the PIN is needed once.
      if (!send && !ctx.wallet.sessionReady) {
        win.webContents.executeJavaScript("try{window._onBioResult(false,'pin_required')}catch(e){}");
        return 'pin_required';
      }
      win.webContents.send('bio-prompt', { open: true, send });
      let r = await ctx.platform.biometric.verify(send ? 'Confirm send' : 'Unlock Aeolus Wallet', win.getNativeWindowHandle());
      win.webContents.send('bio-prompt', { open: false });
      if (r === 'ok' && send) ctx.auth.armBioGrant();
      if (r === 'ok' && !send && !ctx.wallet.bioUnlock()) r = 'pin_required';
      const reason = r === 'cancelled' ? (send ? 'cancel' : null) : r === 'invalidated' ? 'invalidated' : r === 'pin_required' ? 'pin_required' : null;
      win.webContents.executeJavaScript('try{window._onBioResult(' + (r === 'ok') + (reason ? ",'" + reason + "'" : '') + ')}catch(e){}');
      return r;
    }
    case 'cancelBiometric': ctx.platform.biometric.cancel(); return true;
    case 'copySensitive': return copySensitive(arg);
    case 'clipClear': clearSensitiveClipboard(); return true;
    case 'clearSeedClipboard': {   // after a seed was pasted into Import: don't leave it on the clipboard
      try { if (privacy.looksLikeSeed(clipboard.readText())) clipboard.clear(); } catch (_) {}
      return true;
    }
    case 'clipWatch': clipWatch(!!arg); return true;
    case 'clipCheck': return { swapped: privacy.clipSwapped(clipHist, String(arg || '')) };
    case 'captureCheck': return { apps: await captureApps() };
    case 'clearWalletCache': await wipeAll(); return true;
    case 'emailDebugLog': {
      const text = privacy.redact(String(arg || '').slice(-200_000));   // no addresses, txids, amounts or keys in mail
      shell.openExternal('mailto:aeoluswallet@protonmail.com?subject=' + encodeURIComponent('Aeolus Wallet debug log') +
        '&body=' + encodeURIComponent(text.slice(-1800)));
      return true;
    }
    case 'desktopInfo': return {
      platform: process.platform, version: app.getVersion(), engine: ctx.engine.version, keyring: ctx.platform.secureBackend(),
      torMode: ctx.torMode(), torBinary: !!ctx.platform.torBinary(), bgSync: ctx.sget('bg_sync') !== false,
      prefs: prefs(), tray: !!tray, bgStatus: Object.assign({}, ctx.bg.status),
    };
    case 'setPref': {
      const { key, value } = arg || {};
      if (key === 'run_in_bg' || key === 'lock_on_hide') ctx.settings.set(key, value !== false);
      else if (key === 'lock_idle_min') { const n = Number(value); if (![0, 1, 2, 5, 10, 15, 30].includes(n)) throw new Error('bad value'); ctx.settings.set(key, n); ctx.autoLock.activity(); }
      else throw new Error('bad pref');
      updateTray();
      return prefs();
    }
    case 'lockState': {
      const was = pageLocked;
      pageLocked = !!arg;
      if (!pageLocked) unlockedOnce = true;
      if (!pageLocked) ctx.autoLock.activity();
      if (was !== pageLocked) { ctx.bg.kick(pageLocked ? 1_000 : 0); updateTray(); }
      return true;
    }
    case 'activity': ctx.autoLock.activity(); return true;
    case 'quit': quitApp(); return true;
    case 'setTorMode': {
      const m = arg === 'all' || arg === 'off' ? arg : 'onion';
      ctx.settings.set('tor_mode', m);
      ctx.gateway.reset();
      if (m === 'all') ctx.tor.start();
      if (m === 'off') ctx.tor.stop();
      await applyProxy();
      if (ctx.wallet.open && ctx.wallet.nodeUrl) { try { await ctx.wallet.setDaemon({ url: ctx.wallet.nodeUrl }); } catch (_) {} }
      return m;
    }
    case 'nodeSecurity': return ctx.gateway.info();
    case 'nodeKeys': return ctx.gateway.pendingKeys();
    case 'trustNodeKey': {
      const a = arg && typeof arg === 'object' ? arg : {};
      const r = ctx.gateway.trustKey(String(a.host || ''), Number(a.port), String(a.spki || ''));
      ctx.gateway.reset();
      if (ctx.wallet.open && ctx.wallet.nodeUrl) { try { await ctx.wallet.setDaemon({ url: ctx.wallet.nodeUrl }); } catch (_) {} }
      return r;
    }
    case 'forgetNodeKey': {
      const a = arg && typeof arg === 'object' ? arg : {};
      return ctx.gateway.forgetKey(String(a.host || ''), Number(a.port));
    }
    case 'torInfo': return { status: ctx.tor.status, progress: ctx.tor.progress };
    case 'minimize': win.minimize(); return true;
    case 'maximize': win.setFullScreen(!win.isFullScreen()); return true;
    case 'close': win.close(); return true;
    default: throw new Error('bad command');
  }
});

// Sensitive copies (seed, addresses) leave the clipboard after a short time, on lock and on quit.
const sensitiveClips = new Map();
function copySensitive(arg) {
  const t = String((arg && typeof arg === 'object' ? arg.text : arg) || '');
  if (!t || t.length > 4096) return false;   // 4 KB cap (electron-shell): seeds and addresses are far smaller
  const ms = arg && arg.kind === 'seed' ? 30_000 : 60_000;
  clipboard.writeText(t);
  clearTimeout(sensitiveClips.get(t));
  sensitiveClips.set(t, setTimeout(() => clearSensitiveClipboard(t), ms));
  return true;
}
function clearSensitiveClipboard(only) {
  for (const [t, timer] of sensitiveClips) {
    if (only !== undefined && t !== only) continue;
    clearTimeout(timer);
    sensitiveClips.delete(t);
    try { if (clipboard.readText() === t) clipboard.clear(); } catch (_) {}
  }
}

let clipHist = [], clipTimer = null, clipStop = null;
function clipWatch(on) {
  clearInterval(clipTimer); clearTimeout(clipStop); clipTimer = null; clipHist = [];
  if (!on) return;
  const poll = () => {
    let t = '';
    try { t = clipboard.readText(); } catch (_) {}
    const last = clipHist[clipHist.length - 1];
    t = privacy.isAddress(t.trim()) ? t.trim() : '';   // keep addresses only, never passwords or other text
    if (!last || last.text !== t) { clipHist.push({ text: t, t: Date.now() }); if (clipHist.length > 6) clipHist.shift(); }
  };
  poll();
  clipTimer = setInterval(poll, 150);
  clipStop = setTimeout(() => clipWatch(false), 15 * 60_000);
}

// setContentProtection doesn't stop every recorder on recent macOS, so before the seed is shown we
// also warn when a known recorder or sharing app is running.
function captureApps() {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-axco', 'comm='], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) log('recorder check failed: ' + err.message);
      resolve(privacy.captureApps(String(out || '').split('\n')));
    });
  });
}

async function wipeAll() {
  await ctx.wallet.wipe();
  ctx.alerts.clear();
  ctx.secure.clear();
  ctx.settings.set('bio_enabled', false);
  pushBio();
  return { ok: true };
}

// The page's own requests (fiat rates) follow core/netpolicy.js: through Tor whenever Tor is on,
// never direct in 'all' mode (a dead proxy while Tor starts or after it drops). Called again on
// every Tor status change, so nothing here waits for Tor.
let proxyQ = Promise.resolve();
function applyProxy() {
  proxyQ = proxyQ.then(async () => {
    const ses = session.fromPartition('persist:aeolus');
    await ses.setProxy(proxyPlan(ctx.torMode(), ctx.tor.status, ctx.tor.socksPort));
    try { await ses.closeAllConnections(); } catch (_) {}   // no kept-alive link survives a route change
  }).catch((e) => log('proxy: ' + e.message));
  return proxyQ;
}

function createWindow() {
  const ses = session.fromPartition('persist:aeolus');
  ses.protocol.handle('app', (req) => {
    const u = new URL(req.url);
    if (u.host !== 'aeolus') return new Response('not found', { status: 404 });
    const rel = path.normalize(decodeURIComponent(u.pathname)).replace(/^([/\\])+/, '') || 'index.html';
    const file = path.join(WWW, rel);
    if (!file.startsWith(WWW + path.sep)) return new Response('not found', { status: 404 });
    return net.fetch('file://' + file);
  });
  // Camera only (QR scanner); no microphone, no geolocation, no notifications from the page.
  ses.setPermissionRequestHandler((wc, perm, cb, details) => {
    const ok = perm === 'media' && details && (details.mediaTypes || []).every((t) => t === 'video') && /^app:\/\/aeolus\//.test(details.requestingUrl || '');
    cb(ok);
  });
  ses.setPermissionCheckHandler((wc, perm, origin) => perm === 'media' && /^app:\/\/aeolus\//.test(origin || ''));
  ses.setDevicePermissionHandler(() => false);
  if (typeof ses.setDisplayMediaRequestHandler === 'function') ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));
  ses.on('will-download', (e, item) => { e.preventDefault(); try { item.cancel(); } catch (_) {} });
  // Nothing but our page and the two fiat-rate APIs the page's CSP allows.
  ses.webRequest.onBeforeRequest((d, cb) => {
    const ok = /^(app:\/\/aeolus\/|devtools:|data:|blob:)/.test(d.url) ||
      /^https:\/\/(api\.frankfurter\.dev|open\.er-api\.com)\//.test(d.url);
    cb({ cancel: !ok });
  });

  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980, minHeight: 640,
    title: 'Aeolus Wallet',
    icon: ICON,
    backgroundColor: '#05070f',
    frame: false,
    titleBarStyle: 'hidden',
    show: false,
    webPreferences: {
      partition: 'persist:aeolus',
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,   // keep syncing while minimized
      devTools: !app.isPackaged,
      webviewTag: false,
      navigateOnDragDrop: false,
      enableWebSQL: false,
      safeDialogs: true,
      disableDialogs: true,
    },
  });
  // The page opens no outside links; new windows and popups are refused outright.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('console-message', (e, ...a) => {
    const msg = String((e && e.message) || a[1] || '');
    if (/\[(RESCAN|SYNC|NET|NODE)\]|rescan|not connected|daemon/i.test(msg)) process.stdout.write('[page] ' + msg.slice(0, 400) + '\n');
  });
  win.webContents.on('will-navigate', (e, url) => { if (!/^app:\/\/aeolus\//.test(url)) e.preventDefault(); });
  win.webContents.on('will-frame-navigate', (e) => { if (!/^app:\/\/aeolus\//.test(e.url || '')) e.preventDefault(); });
  win.webContents.on('will-redirect', (e, url) => { if (!/^app:\/\/aeolus\//.test(url)) e.preventDefault(); });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  if (app.isPackaged) win.webContents.on('devtools-opened', () => win.webContents.closeDevTools());
  win.once('ready-to-show', () => win.show());
  win.webContents.on('before-input-event', (e, input) => {
    if (ctx) ctx.autoLock.activity();
    if (input.type === 'keyDown' && input.key === 'Escape' && win.isFullScreen()) win.setFullScreen(false);
  });
  win.on('enter-full-screen', () => win.webContents.send('win-state', 'full'));
  win.on('leave-full-screen', () => win.webContents.send('win-state', 'normal'));
  // privacy: cover the wallet when the window loses focus for long or is minimized
  win.on('minimize', () => {
    win.webContents.send('privacy', true);
    if (prefs().lockOnHide) ctx.autoLock.request('minimized');
  });
  win.on('hide', () => { if (prefs().lockOnHide) ctx.autoLock.request('hidden'); });   // Cmd+H
  win.on('restore', () => win.webContents.send('privacy', false));
  win.on('focus', () => { if (ctx) ctx.autoLock.activity(); });
  win.on('close', (e) => {
    if (quitting || !prefs().runInBackground) { quitting = true; return; }
    e.preventDefault();
    clipWatch(false); clearSensitiveClipboard();   // nothing sensitive stays on the clipboard behind a hidden window
    if (prefs().lockOnHide) ctx.autoLock.request('hidden');
    win.hide();
    if (!hideHintShown && Notification.isSupported()) {
      hideHintShown = true;
      const n = new Notification({ title: 'Aeolus Wallet is still running', body: tray ? 'It keeps syncing in the background. Open or quit it from the menu bar icon.' : 'It keeps syncing in the background. Open it again from the Dock, or quit with Cmd+Q.', icon: ICON, silent: true });
      n.on('click', showWindow);
      n.show();
    }
  });
  // the seed screens blur their words while another window has focus (screenshot tools, sharing pickers)
  win.on('blur', () => win.webContents.send('win-focus', false));
  win.on('focus', () => win.webContents.send('win-focus', true));
  try { win.setContentProtection(true); } catch (_) {}
  win.on('maximize', () => win.webContents.send('win-state', 'max'));
  win.on('unmaximize', () => win.webContents.send('win-state', 'normal'));
  win.loadURL('app://aeolus/index.html');
  win.on('closed', () => { win = null; });
}

// macOS delivers Cmd+C, Cmd+V and Cmd+Q through the menu, so the app needs one. No reload or DevTools items.
function appMenu() {
  return Menu.buildFromTemplate([
    { label: 'Aeolus Wallet', submenu: [
      { role: 'about' }, { type: 'separator' },
      { label: 'Lock Now', accelerator: 'Cmd+L', click: () => { if (!isLocked()) lockNow('menu'); } }, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
      { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'togglefullscreen' }, { role: 'close' }] },
  ]);
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(appMenu());
  setUp();
  await applyProxy();
  createWindow();
  createTray();
  powerMonitor.on('suspend', () => ctx.autoLock.request('suspend'));
  powerMonitor.on('lock-screen', () => ctx.autoLock.request('screen locked'));
  powerMonitor.on('user-did-resign-active', () => ctx.autoLock.request('user switched'));
  powerMonitor.on('resume', () => ctx.bg.kick(5_000));
});

app.on('second-instance', () => { if (ctx) showWindow(); });
app.on('activate', () => { if (ctx) showWindow(); });

let shuttingDown = false;
app.on('before-quit', (e) => {
  quitting = true;
  if (shuttingDown || !ctx) return;
  e.preventDefault();
  shuttingDown = true;
  clipWatch(false); clearSensitiveClipboard();
  ctx.bg.stop();
  ctx.autoLock.stop();
  if (tray) { tray.destroy(); tray = null; }
  ctx.alerts.flush();
  ctx.wallet.shutdown().finally(() => { ctx.engine.stop(); ctx.tor.stop(); app.quit(); });
});
app.on('window-all-closed', () => { if (quitting || !prefs().runInBackground) app.quit(); });
