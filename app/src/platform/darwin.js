'use strict';
// macOS platform layer. seal/unseal use Electron safeStorage, whose key is a login Keychain item that
// only this app's code signature may read without asking.
//
// Touch ID stays off: a hardware-bound key needs an Apple team ID, which an ad-hoc signed app doesn't
// have, and a plain yes/no Touch ID prompt would protect nothing.

const fs = require('fs');
const path = require('path');

function create({ app, safeStorage, resourcesBin }) {
  const data = app.getPath('userData');
  const platform = {
    name: 'darwin',

    paths: { data, tor: path.join(data, 'tor') },

    torBinary() {
      const bundled = path.join(resourcesBin, 'tor');
      try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch (_) { return null; }   // never a tor from PATH
    },

    secureBackend() { return safeStorage.isEncryptionAvailable() ? 'keychain' : 'weak'; },

    seal(buf) {
      if (platform.secureBackend() !== 'keychain') throw new Error('The macOS Keychain is not available');
      return safeStorage.encryptString(Buffer.from(buf).toString('base64'));
    },

    unseal(blob) { return Buffer.from(safeStorage.decryptString(Buffer.from(blob)), 'base64'); },

    biometric: {
      name: 'Touch ID',
      async refresh() { return false; },
      available() { return false; },
      async verify() { return 'unavailable'; },
      cancel() {},
    },
  };
  return platform;
}

module.exports = { create };
