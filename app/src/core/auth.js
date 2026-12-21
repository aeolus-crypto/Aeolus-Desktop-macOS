'use strict';
// Native send authorization, the desktop counterpart of iOS NativeAuth / Android PinVerifier.
// The verifier lives in its own sealed file that the page cannot read or write, so an injected
// script cannot plant a verifier for a secret it chose.
//
//   key      = scrypt(secret + ":" + pepperB64, salt, N=2^17, r=8, p=1, 32 bytes)
//   token    = AES-256-GCM(key, nonce = 12 zero bytes, "zephyr_pin_verify")   (ciphertext || tag)
//   verifier = "s1$" + N + "$" + base64(token)
//
// Secrets: a PIN of 6+ digits or an alphanumeric passphrase (core/pinrule.js).
// Failures share one limiter: 5 free tries, then 30 s doubling up to 1 h (kept in the sealed file,
// so restarting the app does not reset it). A successful authorize allows ONE relay within 180 s.

const crypto = require('crypto');
const rule = require('./pinrule');

const N = 1 << 17, R = 8, P = 1, MAXMEM = 512 * 1024 * 1024;
const WINDOW_MS = 180_000;
const BIO_GRANT_MS = 60_000;

class NativeAuth {
  constructor(store, biometric) {
    this.s = store;
    this.bioEnabled = biometric;
    this.authUntil = 0;
    this.bioGrantUntil = 0;
  }

  static kdf(secret, pepper, salt, n) {
    return crypto.scryptSync(secret + ':' + pepper, salt, 32, { N: n, r: R, p: P, maxmem: MAXMEM });
  }

  static token(secret, pepper, salt, n) {
    const key = NativeAuth.kdf(secret, pepper, salt, n);
    const c = crypto.createCipheriv('aes-256-gcm', key, Buffer.alloc(12));
    const ct = Buffer.concat([c.update('zephyr_pin_verify'), c.final(), c.getAuthTag()]);
    key.fill(0);
    return ct;
  }

  _lockedFor() {
    const left = (this.s.get('lock_until') || 0) - Date.now();
    return left > 0 ? left : null;
  }

  _recordFail() {
    const fails = (this.s.get('fails') || 0) + 1;
    const lockMs = fails >= 5 ? Math.min(3_600_000, 30_000 * 2 ** Math.min(fails - 5, 7)) : 0;
    this.s.set('fails', fails);
    this.s.set('lock_until', lockMs ? Date.now() + lockMs : 0);
    return lockMs;
  }

  _clearFails() {
    this.s.set('fails', 0);
    this.s.set('lock_until', 0);
  }

  _check(secret) {
    const v = this.s.get('verifier'), pepper = this.s.get('pepper'), salt = this.s.get('salt');
    if (!v || !pepper || !salt || !v.startsWith('s1$')) return false;
    const [, nStr, tokB64] = v.split('$');
    const n = Number(nStr);
    if (!(n >= 1 << 14 && n <= 1 << 20)) return false;
    let got;
    try { got = NativeAuth.token(secret, pepper, Buffer.from(salt, 'base64'), n); } catch (_) { return false; }
    const want = Buffer.from(tokB64, 'base64');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  get enrolled() { return !!this.s.get('verifier'); }

  /** Checks a secret against the verifier without touching the send limiter (the caller limits). */
  verify(secret) { return rule.valid(String(secret)) && this._check(String(secret)); }

  enroll(secret, oldSecret) {
    const l = this._lockedFor();
    if (l) return { ok: false, reason: 'locked', retryMs: l };
    if (!rule.valid(secret)) return { ok: false, reason: 'invalid' };
    // A new secret must not be trivially guessable (111111, 123456, ...): it also wraps the wallet
    // file. Re-enrolling the current secret (secret === oldSecret, first unlock after an update)
    // is allowed, so an older wallet with such a PIN still gets its file key wrapped.
    if (rule.weak(secret) && secret !== oldSecret) return { ok: false, reason: 'weak' };
    if (this.enrolled) {
      if (!rule.valid(oldSecret) || !this._check(oldSecret)) {
        const lm = this._recordFail();
        return lm ? { ok: false, reason: 'locked', retryMs: lm } : { ok: false, reason: 'wrong' };
      }
      if (oldSecret === secret) { this._clearFails(); return { ok: true }; }
    }
    const pepper = crypto.randomBytes(32).toString('base64'), salt = crypto.randomBytes(16);
    const tok = NativeAuth.token(secret, pepper, salt, N);
    this.s.set('pepper', pepper);
    this.s.set('salt', salt.toString('base64'));
    this.s.set('verifier', 's1$' + N + '$' + tok.toString('base64'));
    this._clearFails();
    return { ok: true };
  }

  authorize(secret) {
    const l = this._lockedFor();
    if (l) return { ok: false, reason: 'locked', retryMs: l };
    if (!this.enrolled) return { ok: false, reason: 'enroll' };
    if (rule.valid(secret) && this._check(secret)) {
      this._clearFails();
      this.authUntil = Date.now() + WINDOW_MS;
      return { ok: true };
    }
    const lm = this._recordFail();
    return lm ? { ok: false, reason: 'locked', retryMs: lm } : { ok: false, reason: 'wrong' };
  }

  /** Called by the shell only after a verified fingerprint prompt opened for "Confirm send". */
  armBioGrant() { this.bioGrantUntil = Date.now() + BIO_GRANT_MS; }

  authorizeBio() {
    const granted = Date.now() < this.bioGrantUntil;
    this.bioGrantUntil = 0;
    const l = this._lockedFor();
    if (l) return { ok: false, reason: 'locked', retryMs: l };
    if (!this.enrolled) return { ok: false, reason: 'enroll' };
    if (!granted || !this.bioEnabled()) return { ok: false, reason: 'bio' };
    this.authUntil = Date.now() + WINDOW_MS;
    return { ok: true };
  }

  consume() {
    const ok = Date.now() < this.authUntil;
    this.authUntil = 0;
    return ok;
  }

  disarm() { this.authUntil = 0; this.bioGrantUntil = 0; }

  clear() { this.s.clear(); this.disarm(); }
}

module.exports = { NativeAuth };
