'use strict';
// The unlock rule shared by every desktop platform (and enforced again natively for the send PIN):
//   - a PIN of at least 6 digits (6 or 8 in the page's keypad, up to 32 typed), or
//   - an alphanumeric passphrase: 6..128 printable characters with at least one letter.
// Trivial secrets (repeated digits, straight runs, repeated short groups, one repeated character)
// are refused at setup.

const MIN = 6;
const MAX_PIN = 32;
const MAX_PASS = 128;

function isPin(s) {
  return typeof s === 'string' && /^\d+$/.test(s) && s.length >= MIN && s.length <= MAX_PIN;
}

function isPassphrase(s) {
  if (typeof s !== 'string' || s.length < MIN || s.length > MAX_PASS) return false;
  if (!/[A-Za-z\u00C0-\uFFFF]/.test(s)) return false;
  if (/[\u0000-\u001F\u007F]/.test(s)) return false;
  return true;
}

/** True for any secret the wallet accepts for unlock / send authorization. */
function valid(s) {
  return isPin(s) || isPassphrase(s);
}

/** True when a new secret is too easy to guess (setup and change only). */
function weak(s) {
  if (!valid(s)) return true;
  if (isPin(s)) {
    if (/^(\d)\1+$/.test(s)) return true;
    if ('01234567890123456789'.includes(s) || '98765432109876543210'.includes(s)) return true;
    if (/^(\d{2,4})\1+$/.test(s)) return true;
    return false;
  }
  const lower = s.toLowerCase();
  if (/^(.)\1+$/.test(lower)) return true;
  if (/^(.{1,3})\1+$/.test(lower)) return true;
  if (['password', 'passwort', 'qwerty', 'qwertz', 'azerty', 'letmein', 'aeolus', 'zephyr', 'abcdef', 'abc123'].some(w => lower.startsWith(w) && lower.length < w.length + 3)) return true;
  return false;
}

module.exports = { MIN, MAX_PIN, MAX_PASS, isPin, isPassphrase, valid, weak };
