'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const P = require('../src/core/privacy');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function addr(seed, head, tail) {
  let s = 'ZEPHYR' + (head || ''), x = seed;
  while (s.length < 98 - (tail || '').length) { x = (x * 1103515245 + 12345) >>> 0; s += B58[x % 58]; }
  return s + (tail || '');
}
const SEED = 'abbey ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual adapt';

test('logs: seeds, addresses, txids, keys, PINs and amounts are redacted', () => {
  const a = addr(1);
  const out = P.redact(`[SEND] to ${a} amount=12.5 bal=3.1 ZPH=4 pin=123456 viewkey: ${'c'.repeat(64)} ${SEED} tx ${'f'.repeat(64)} short ab12cd34...ef5678`);
  for (const leak of [a, '12.5', '3.1', '123456', 'c'.repeat(64), 'f'.repeat(64), 'abbey ability', 'ab12cd34']) assert.ok(!out.includes(leak), leak + ' leaked: ' + out);
  assert.match(out, /ZEPH…\[address\]/);
  assert.match(out, /\[seed redacted\]/);
  const forms = {
    '{"amount":123450000000,"fee":3000}': ['123450000000', '3000'],
    '"balance": 1000000000000': ['1000000000000'],
    '{"pin":"258147"}': ['258147'],
    'Received 1,234.56 ZPH / 12.5 ZSD': ['1,234.56', '12.5'],
    'unlocked_balance=55': ['55'],
    [SEED.split(' ').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')]: ['Abbey Ability'],
    'pin=123456 password: hunter2': ['123456', 'hunter2'],
    'via abcdefghijklmnop234567abcdefghijklmnop234567abcdefgh.onion:18081': ['abcdefghijklmnop234567'],
    'peer 203.0.113.7 and 2001:db8:85a3:0:0:8a2e:370:7334': ['203.0.113.7', '2001:db8'],
    'key image 0x1a2b3c4d5e6f7a8b9c': ['1a2b3c4d5e6f7a8b9c'],
  };
  for (const [s, leaks] of Object.entries(forms)) {
    const r = P.redact(s);
    for (const l of leaks) assert.ok(!r.includes(l), JSON.stringify(s) + ' leaked ' + l + ': ' + r);
  }
  assert.strictEqual(P.redact('{"amount":1,"fee":2}'), '{"amount":•,"fee":•}', 'JSON shape kept');
  assert.strictEqual(P.redact('[BOOT] Loaded txCount=4 scanHeight=812345'), '[BOOT] Loaded txCount=4 scanHeight=812345');
});

test('seed detection for clipboard clearing', () => {
  assert.ok(P.looksLikeSeed(SEED));
  assert.ok(!P.looksLikeSeed('hello world'));
  assert.ok(!P.looksLikeSeed(addr(2)));
});

test('clipper: lookalike addresses and fast clipboard swaps', () => {
  const mine = addr(3, 'Qw7xKp', 'Zt9mYv');
  const evilHead = addr(4, 'Qw7xKp');
  const evilTail = addr(5, '', 'Zt9mYv');
  const other = addr(6);
  assert.ok(P.isAddress(mine) && P.isAddress(evilHead) && P.isAddress(evilTail));
  assert.strictEqual(P.lookalike(evilHead, [{ address: mine }]), mine);
  assert.strictEqual(P.lookalike(evilTail, [mine]), mine);
  assert.strictEqual(P.lookalike(mine, [mine]), null);
  assert.strictEqual(P.lookalike(other, [mine]), null);
  assert.ok(P.clipSwapped([{ text: 'x', t: 0 }, { text: mine, t: 1000 }, { text: evilHead, t: 1300 }], evilHead));
  assert.ok(!P.clipSwapped([{ text: mine, t: 0 }, { text: other, t: 60000 }], other));
  assert.ok(!P.clipSwapped([{ text: mine, t: 0 }], mine));
  assert.deepStrictEqual(P.addrGroups('ZEPHYR12ab'), ['ZEPH', 'YR12', 'ab']);
});

test('backup check: 4 distinct positions, answers must match', () => {
  const w = SEED.split(' ');
  for (let r = 0; r < 50; r++) {
    const pos = P.quizPositions(25, 4);
    assert.strictEqual(new Set(pos).size, 4);
    assert.ok(pos.every((p) => p >= 0 && p < 25));
    assert.ok(P.quizOk(w, pos, pos.map((p) => ' ' + w[p].toUpperCase() + ' ')));
    assert.ok(!P.quizOk(w, pos, pos.map((p, i) => (i === 2 ? 'zoo' : w[p]))));
  }
  assert.ok(!P.quizOk(w, [1, 2], ['ability']));
});

test('screen capture apps are recognised', () => {
  assert.deepStrictEqual(P.captureApps(['bash', 'OBS', ' zoom.us ', 'MSTeams', 'Microsoft Teams', 'Finder', '']), ['OBS Studio', 'Zoom', 'Microsoft Teams']);
  assert.deepStrictEqual(P.captureApps(['WindowServer', 'constructor']), []);
});

test('main process and page are wired to the privacy helpers', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8');
  assert.match(main, /privacy\.redact\(s\)/, 'main log() redacts');
  assert.match(main, /const text = privacy\.redact\(/, 'emailed log redacted');
  assert.match(main, /t\.length > 4096\) return false;/, 'copySensitive caps at 4 KB');
  assert.match(main, /if \(match\(await clipboard\.readText\(\)\)\) await clipboard\.clear\(\);/, 'clears the clipboard while it still holds the copy');
  assert.match(main, /clearSensitiveClipboard\(\);\n/, 'clipboard cleared on quit');
  assert.match(main, /t = privacy\.isAddress\(t\.trim\(\)\) \? t\.trim\(\) : '';/, 'clipboard watch keeps addresses only');
  assert.match(main, /async function lockNow\(why\) \{\n  if \(!ctx\) return;\n  clipWatch\(false\); clearSensitiveClipboard\(\);/, 'main-side lock clears the clipboard');
  assert.match(main, /clipWatch\(false\); clearSensitiveClipboard\(\);[^\n]*\n    if \(prefs\(\)\.lockOnHide\)/, 'hide-to-tray clears the clipboard');
  assert.match(main, /const clipCleared = clearSensitiveClipboard\(\);[\s\S]*allSettled\(\[clipCleared,/, 'quit clears the clipboard');
  const pre = fs.readFileSync(path.join(root, 'src/preload/preload.js'), 'utf8');
  for (const m of ['clipWatch', 'clipCheck', 'clipClear', 'clearSeedClipboard', 'captureCheck', "'win-focus'"]) assert.ok(pre.includes(m), m);
  const www = fs.readFileSync(path.join(root, 'scripts/prepare_www.js'), 'utf8');
  assert.match(www, /desktop\/privacy\.js/); assert.match(www, /desktop\/privacy-ui\.js/);
  const page = fs.readFileSync(path.join(root, 'www/index.html'), 'utf8');
  assert.ok(!/\|amt='\+\(t\.amount/.test(page), 'debug log lists no amounts');
  assert.match(page, /return _pvRedact\(info\);/);
  assert.ok(fs.existsSync(path.join(root, 'www/desktop/privacy-ui.js')));
});

test('a copied seed is cleared after 30 seconds, and only while it is still on the clipboard', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const main = fs.readFileSync(path.join(__dirname, '..', 'src/main/main.js'), 'utf8');
  const code = main.slice(main.indexOf('const sensitiveClips'), main.indexOf('let clipHist'));
  const buffer = () => ({
    text: '',
    async readText() { return this.text; },
    async writeText(s) { this.text = s; },
    clear() { this.text = ''; },
  });
  const clipboard = buffer();
  const copySensitive = new Function('clipboard', 'log', code + 'return copySensitive;')(clipboard, () => {});
  const settle = () => new Promise(setImmediate);

  copySensitive({ text: 'seed words', kind: 'seed' });
  t.mock.timers.tick(29_999); await settle();
  assert.strictEqual(clipboard.text, 'seed words');
  t.mock.timers.tick(1); await settle();
  assert.strictEqual(clipboard.text, '');

  copySensitive({ text: 'seed words', kind: 'seed' });
  clipboard.text = 'something else';
  t.mock.timers.tick(30_000); await settle();
  assert.strictEqual(clipboard.text, 'something else');

  copySensitive({ text: 'address', kind: 'addr' });
  t.mock.timers.tick(59_999); await settle();
  assert.strictEqual(clipboard.text, 'address');
  t.mock.timers.tick(1); await settle();
  assert.strictEqual(clipboard.text, '');

  clipboard.writeText = (s) => { clipboard.text = s; };   // Electron 43 returns nothing
  assert.strictEqual(copySensitive({ text: 'address', kind: 'addr' }), true);
  assert.strictEqual(clipboard.text, 'address');
  clipboard.writeText = () => { throw new Error('busy'); };
  assert.strictEqual(copySensitive({ text: 'address', kind: 'addr' }), true);
});
