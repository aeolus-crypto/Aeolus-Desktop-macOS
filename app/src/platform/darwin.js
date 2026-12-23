'use strict';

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
  };
  return platform;
}

module.exports = { create };
