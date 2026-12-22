'use strict';
// The wallet-file password is stored only wrapped with the PIN or passphrase, inside the sealed vault, so
// opening it needs the Keychain and the secret. Someone with the Keychain data can still try every 6-digit PIN
// offline; only a passphrase makes that impractical.

const crypto = require('crypto');

const N = 1 << 17, R = 8, P = 1, MAXMEM = 512 * 1024 * 1024;
const INFO = Buffer.from('aeolus vault kek v1');

function kek(secret, salt, ksalt, n) {
  const s = Buffer.from(String(secret), 'utf8');
  const stretched = crypto.scryptSync(s, salt, 32, { N: n, r: R, p: P, maxmem: MAXMEM });
  s.fill(0);
  const k = Buffer.from(crypto.hkdfSync('sha256', stretched, ksalt, INFO, 32));
  stretched.fill(0);
  return k;
}

function wrap(secret, password) {
  const salt = crypto.randomBytes(16), ksalt = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const k = kek(secret, salt, ksalt, N);
  try {
    const c = crypto.createCipheriv('aes-256-gcm', k, iv);
    c.setAAD(INFO);
    const ct = Buffer.concat([c.update(password), c.final(), c.getAuthTag()]);
    const b = (x) => x.toString('base64');
    return { v: 1, n: N, salt: b(salt), ksalt: b(ksalt), iv: b(iv), ct: b(ct) };
  } finally { k.fill(0); }
}

function unwrap(secret, rec) {
  if (!rec || rec.v !== 1) return null;
  const n = Number(rec.n);
  if (!(n >= 1 << 14 && n <= 1 << 20) || (n & (n - 1)) !== 0) return null;
  const d = (x) => Buffer.from(String(x || ''), 'base64');
  const ct = d(rec.ct);
  if (ct.length < 17) return null;
  let k;
  try {
    k = kek(secret, d(rec.salt), d(rec.ksalt), n);
    const dc = crypto.createDecipheriv('aes-256-gcm', k, d(rec.iv));
    dc.setAAD(INFO);
    dc.setAuthTag(ct.subarray(ct.length - 16));
    return Buffer.concat([dc.update(ct.subarray(0, ct.length - 16)), dc.final()]);
  } catch (_) {
    return null;
  } finally { if (k) k.fill(0); }
}

// Tries are counted before the check, so killing the app never gives a free guess.
const WIPE_AT = 10;
const SCHEDULE = { 5: 30_000, 6: 120_000, 7: 600_000, 8: 3_600_000, 9: 21_600_000 };

class UnlockGuard {
  constructor(store) { this.s = store; }

  lockedFor() {
    const left = (Number(this.s.get('u_lock_until')) || 0) - Date.now();
    return left > 0 ? left : 0;
  }

  get fails() { return Number(this.s.get('u_fails')) || 0; }

  begin() {
    const fails = this.fails + 1;
    const lockMs = SCHEDULE[fails] || 0;
    this.s.set('u_fails', fails);
    this.s.set('u_lock_until', lockMs ? Date.now() + lockMs : 0);
    return fails;
  }

  failed() {
    const fails = this.fails;
    if (fails >= WIPE_AT) return { ok: false, reason: 'wiped' };
    const l = this.lockedFor();
    return l ? { ok: false, reason: 'locked', retryMs: l, left: WIPE_AT - fails } : { ok: false, reason: 'wrong', left: WIPE_AT - fails };
  }

  clear() { this.s.set('u_fails', 0); this.s.set('u_lock_until', 0); }
}

module.exports = { wrap, unwrap, UnlockGuard, WIPE_AT, N };
