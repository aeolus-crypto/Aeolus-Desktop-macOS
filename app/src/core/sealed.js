'use strict';
// Files sealed with a random master key that the platform (macOS Keychain) keeps encrypted. The file name
// is authenticated too, so one file can't be swapped for another.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAGIC = Buffer.from('AEO1');

function writeAtomic(file, data) {
  const tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, data);   // writeSync can stop short on a full disk without an error
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw e;
  }
}

/** The file and the temporary copies that a crash inside writeAtomic can leave behind. */
function withTemps(file) {
  const base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(path.dirname(file)); } catch (_) {}
  return names.filter((n) => n === base || (n.startsWith(base + '.') && n.endsWith('.tmp'))).map((n) => path.join(path.dirname(file), n));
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

  /** The Keychain works but no longer holds the key that sealed master.key, for example after a Keychain reset. */
  get unreadable() {
    if (this._key || !fs.existsSync(this.keyFile)) return false;
    try { if (this.platform.secureBackend() === 'weak') return false; } catch (_) { return false; }
    let sealed;
    try { sealed = fs.readFileSync(this.keyFile); } catch (_) { return false; }
    try {
      const k = this.platform.unseal(sealed);
      const ok = !!k && k.length === 32;
      if (k) k.fill(0);
      return !ok;
    } catch (_) { return true; }
  }

  /** Only for a wipe: everything sealed so far becomes unreadable. */
  reset() {
    this.forgetKey();
    for (const f of withTemps(this.keyFile)) fs.rmSync(f, { force: true });
  }

  forgetKey() {
    if (this._key) this._key.fill(0);
    this._key = null;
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

  forget() { this._data = null; }

  get(k) { const v = this._load()[k]; return v === undefined ? null : v; }
  keys() { return Object.keys(this._load()); }

  set(k, v) { return this.update({ [k]: v }); }
  remove(k) { return this.update({ [k]: undefined }); }

  /** Sets or removes (undefined) several keys in one write, so a crash never leaves half of them. */
  update(changes) {
    const old = this._load();
    this._data = Object.assign({}, old, changes);
    for (const k of Object.keys(changes)) if (changes[k] === undefined) delete this._data[k];
    try { this._flush(); } catch (e) { this._data = old; throw e; }
    return true;
  }

  clear() {
    this._data = {};
    for (const f of withTemps(this.file)) { try { fs.rmSync(f, { force: true }); } catch (_) {} }
    return true;
  }

  _flush() {
    const plain = Buffer.from(JSON.stringify(this._data), 'utf8');
    writeAtomic(this.file, this.sealer.encrypt(this.name, plain));
    plain.fill(0);
  }
}

module.exports = { Sealer, SealedStore, writeAtomic, withTemps };
