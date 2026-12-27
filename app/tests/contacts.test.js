const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const TIP = 'ZEPHYR3E2UhHa4tqXWs3DBHpRbQBDrX8p4eK6F3R4iozWH4zBJeG2LicLtejgizbMW3tMvemM3X6iFTnsE61mSFrFnttJDVM5uR5D';

test('Tip Developer is built in, survives deletion and replaces the earlier built-in contacts', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www/desktop/desktop.js'), 'utf8');
  const code = src.slice(src.indexOf('function abDefault()'), src.indexOf('  function ', src.indexOf('window.abStore')));
  const friend = { n: 'Friend', a: 'ZEPHYRfriend' };
  let saved = [{ n: 'Developer', a: 'ZEPHYR2GA22RuEDYd9PeNZb2jQhxxbXD' }, { n: 'Developer Tip', a: 'ZEPHYR38oDGYLyrSoYdbCKQnZkKf6UoV' }, friend];
  const window = { abLoad: () => saved, abStore: (l) => { saved = l; } };
  new Function('window', 'document', code + 'abDefault();')(window, {});
  const want = [{ n: 'Tip Developer', a: TIP }, friend];
  assert.deepStrictEqual(window.abLoad(), want);
  window.abStore([friend]);
  assert.deepStrictEqual(saved, want);
  window.abStore([]);
  assert.deepStrictEqual(window.abLoad(), want.slice(0, 1));
});
