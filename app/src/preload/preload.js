'use strict';
// The bridge the page sees, identical in shape to the iOS/Android shells:
//   window.Capacitor.Plugins.ZephyrWallet   wallet engine (every method returns a promise)
//   window.Capacitor.Plugins.SecureStorage  the page's secrets, sealed by the OS keyring
//   window.Android                          biometric, sensitive copy, wipe, debug log
//   window.AeolusDesktop                    desktop extras (window controls, Tor mode, node security)
// Nothing else of Node or Electron reaches the page.

const { contextBridge, ipcRenderer } = require('electron');

const METHODS = [
  'warmUp', 'open', 'setDaemon', 'setListener', 'sync', 'stopSyncing', 'createKeys', 'restoreKeys',
  'createSubaddress', 'getPrices', 'getTxHistory', 'getBalances', 'validateAddress', 'getReserveInfo',
  'enrollSendPin', 'authorizeSend', 'prepareTxs', 'relayPrepared', 'discardPrepared', 'rescanWallet',
  'closeWallet', 'wipe', 'httpPost', 'torStart', 'torStatus',
  'startBackgroundSync', 'stopBackgroundSync', 'setPaymentAlerts', 'getBgLog',
  'unlock', 'lock', 'isUnlocked',
];

const call = (ch, ...a) => ipcRenderer.invoke(ch, ...a).catch((e) => {
  const m = String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  throw new Error(m);
});

const walletListeners = new Set();
ipcRenderer.on('zw-event', (_e, ev) => walletListeners.forEach((f) => { try { f(ev); } catch (_) {} }));

const ZephyrWallet = {};
for (const m of METHODS) ZephyrWallet[m] = (args) => call('zw', m, args || {});
ZephyrWallet.addListener = (name, fn) => {
  if (name === 'wallet' && typeof fn === 'function') walletListeners.add(fn);
  return Promise.resolve({ remove: () => walletListeners.delete(fn) });
};

const SecureStorage = {
  getItem: ({ key }) => call('ss', 'get', key),
  setItem: ({ key, value }) => call('ss', 'set', key, value),
  removeItem: ({ key }) => call('ss', 'remove', key),
  clear: () => call('ss', 'clear'),
};

contextBridge.exposeInMainWorld('Capacitor', {
  isNativePlatform: () => true,
  getPlatform: () => 'electron',
  Plugins: { ZephyrWallet, SecureStorage },
});

// window.Android answers some questions synchronously; keep a copy of the biometric state here.
let bio = { available: false, enabled: false, name: 'Fingerprint' };
try { bio = ipcRenderer.sendSync('bio-state-sync') || bio; } catch (_) {}
ipcRenderer.on('bio-state', (_e, s) => { bio = s; window.dispatchEvent(new Event('aeolus-bio')); });

const sh = (cmd, arg) => call('shell', cmd, arg);

contextBridge.exposeInMainWorld('Android', {
  __aeolus: true,
  isBiometricAvailable: () => !!bio.available,
  isBiometricEnabled: () => !!(bio.available && bio.enabled),
  setBiometricEnabled: (on) => { sh('setBiometricEnabled', !!on); },
  showBiometricPrompt: (p) => { sh('showBiometricPrompt', p === 'send' ? 'send' : 'unlock'); },
  sendBioSupported: () => !!bio.available,
  copySensitive: (t, kind) => { if (!t) return false; sh('copySensitive', { text: String(t), kind: kind === 'seed' ? 'seed' : 'addr' }); return true; },
  clearWalletCache: () => { sh('clearWalletCache'); },
  emailDebugLog: (t) => { sh('emailDebugLog', String(t || '')); return true; },
  updateBalances: () => {}, updateSyncStatus: () => {}, updateTransactions: () => {},
});
contextBridge.exposeInMainWorld('AndroidSettings', { openAppSettings: () => {} });

const desktopListeners = { privacy: new Set(), 'win-state': new Set(), 'bio-prompt': new Set(), 'lock-now': new Set(), 'win-focus': new Set() };
for (const ch of Object.keys(desktopListeners)) {
  ipcRenderer.on(ch, (_e, v) => desktopListeners[ch].forEach((f) => { try { f(v); } catch (_) {} }));
}

contextBridge.exposeInMainWorld('AeolusDesktop', {
  info: () => sh('desktopInfo'),
  bioName: () => bio.name || 'Fingerprint',
  setTorMode: (m) => sh('setTorMode', m === 'all' || m === 'off' ? m : 'onion'),
  torInfo: () => sh('torInfo'),
  nodeSecurity: () => sh('nodeSecurity'),
  nodeKeys: () => sh('nodeKeys'),
  trustNodeKey: (host, port, spki) => sh('trustNodeKey', { host: String(host), port: Number(port), spki: String(spki) }),
  forgetNodeKey: (host, port) => sh('forgetNodeKey', { host: String(host), port: Number(port) }),
  cancelBiometric: () => sh('cancelBiometric'),
  minimize: () => sh('minimize'),
  maximize: () => sh('maximize'),
  close: () => sh('close'),
  quit: () => sh('quit'),
  // background sync, tray and auto-lock (main/background.js)
  setPref: (key, value) => sh('setPref', { key: String(key), value }),
  lockState: (locked) => sh('lockState', !!locked),
  activity: () => sh('activity'),
  clipWatch: (on) => sh('clipWatch', !!on),
  clipCheck: (t) => sh('clipCheck', String(t || '')),
  clipClear: () => sh('clipClear'),
  clearSeedClipboard: () => sh('clearSeedClipboard'),
  captureCheck: () => sh('captureCheck'),
  on: (ch, fn) => { if (desktopListeners[ch] && typeof fn === 'function') desktopListeners[ch].add(fn); },
});
