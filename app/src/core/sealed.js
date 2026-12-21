'use strict';
// Encrypted files for the app's secrets, sealed by the platform (the desktop counterpart of the iOS
// Keychain items).
//
//   master.key   32 random bytes, sealed by the platform (the macOS Keychain). Never stored in clear.
//   <name>.bin   "AEO1" | 12-byte nonce | AES-256-GCM(master, JSON) | 16-byte tag,
//                with the file name as associated data, so files can't be swapped for each other.
//
// Files are written atomically (temp + rename) with mode 0600 in a 0700 directory.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAGIC = Buffer.from('AEO1');

function writeAtomic(file, data) {
  const tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

class Sealer {
  constructor(dir, platform) {
    this.dir = dir;
    this.platform = platform;
    this._key = null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
  }

  get keyFile() { return path.join(this.dir, 'master.key'); }

  /** The master key, created (and sealed) on first use. */
  key() {
    if (this._key) return this._key;
    if (fs.existsSync(this.keyFile)) {
      const sealed = fs.readFileSync(this.keyFile);
      const k = this.platform.unseal(sealed);
      if (!k || k.length !== 32) throw new Error('Secure storage could not be opened on this device');
      this._key = Buffer.from(k);
    } else {
      const k = crypto.randomBytes(32);
      writeAtomic(this.keyFile, this.platform.seal(k));
      this._key = k;
    }
    return this._key;
  }

  encrypt(name, plain) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key(), iv);
    c.setAAD(Buffer.from(name));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([MAGIC, iv, ct, c.getAuthTag()]);
  }

  decrypt(name, blob) {
    if (blob.length < 4 + 12 + 16 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error('bad sealed file');
    const iv = blob.subarray(4, 16), tag = blob.subarray(blob.length - 16), ct = blob.subarray(16, blob.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', this.key(), iv);
    d.setAAD(Buffer.from(name));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  }

  /** Drops the in-memory master key (zeroed). The next use unseals it again from the keyring. */
  forgetKey() {
    if (this._key) this._key.fill(0);
    this._key = null;
  }

  /** Wipes the master key: every sealed file becomes unreadable. */
  destroy() {
    if (this._key) this._key.fill(0);
    this._key = null;
    try { fs.rmSync(this.keyFile, { force: true }); } catch (_) {}
  }
}

class SealedStore {
  constructor(sealer, name) {
    this.sealer = sealer;
    this.name = name;
    this.file = path.join(sealer.dir, name + '.bin');
    this._data = null;
  }

  _load() {
    if (this._data) return this._data;
    if (!fs.existsSync(this.file)) { this._data = {}; return this._data; }
    const plain = this.sealer.decrypt(this.name, fs.readFileSync(this.file));
    this._data = JSON.parse(plain.toString('utf8'));
    plain.fill(0);
    return this._data;
  }

  /** Drops the decrypted copy from memory (on lock). The next read decrypts the file again. */
  forget() { this._data = null; }

  get(k) { const v = this._load()[k]; return v === undefined ? null : v; }
  has(k) { return Object.prototype.hasOwnProperty.call(this._load(), k); }
  keys() { return Object.keys(this._load()); }

  set(k, v) {
    const d = this._load();
    d[k] = v;
    this._flush();
    return true;
  }

  remove(k) {
    const d = this._load();
    delete d[k];
    this._flush();
    return true;
  }

  clear() {
    this._data = {};
    try { fs.rmSync(this.file, { force: true }); } catch (_) {}
    return true;
  }

  _flush() {
    const plain = Buffer.from(JSON.stringify(this._data), 'utf8');
    writeAtomic(this.file, this.sealer.encrypt(this.name, plain));
    plain.fill(0);
  }
}

module.exports = { Sealer, SealedStore, writeAtomic };
