'use strict';
// Stand-in node sync: the engine (a child process) syncs through the gateway with the real
// per-process check and the shipped limits; a program outside our process tree is refused.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const { spawn } = require('child_process');
const { Sealer, SealedStore } = require('../src/core/sealed');
const { Gateway, SYNC_LIMITS } = require('../src/core/gateway');

const noLsof = !fs.existsSync(process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof') && 'needs lsof';

const fakePlatform = { seal: (b) => Buffer.from(b), unseal: (b) => Buffer.from(b) };
const store = () => new SealedStore(new Sealer(fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-')), fakePlatform), 'pins');
const BIG = 200 * 1024 * 1024;

async function setup(pids) {
  const node = net.createServer((x) => { x.on('error', () => {}); x.once('data', () => {
    x.write('HTTP/1.1 200 OK\r\nContent-Length: ' + BIG + '\r\n\r\n');
    const chunk = Buffer.alloc(1 << 20); let sent = 0;
    const go = () => { while (sent < BIG) { sent += chunk.length; if (!x.write(chunk)) return x.once('drain', go); } x.end(); };
    setTimeout(go, 1500);   // a slow node thinking before it answers
  }); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const g = new Gateway({ tor: null, pins: store(), getTorMode: () => 'off', limits: SYNC_LIMITS, allowedPids: pids });
  g._upstream = async () => new Promise((r) => { const s = net.connect(node.address().port, '127.0.0.1', () => r(s)); });
  const port = Number(new URL(await g.localBase('https://node.lateo.dev:443')).port);
  return { port, done: () => { g.reset(); node.close(); } };
}
const client = `const s=require('net').connect(${'PORT'},'127.0.0.1',()=>s.write('POST /getblocks.bin HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n'));let n=0;s.on('data',d=>n+=d.length);s.on('close',()=>{console.log(n);});s.on('error',()=>{});`;
let childPid = 0;
const run = (port) => new Promise((r) => {
  const p = spawn(process.execPath, ['-e', client.replace('PORT', port)]);
  childPid = p.pid;
  let o = '';
  p.stdout.on('data', (d) => { o += d; });
  p.on('close', () => r(Number(o.trim()) || 0));
});

test('the engine process syncs a 200 MB reply from a slow node', { skip: noLsof }, async () => {
  const h = await setup(() => [process.pid, childPid]);
  const n = await run(h.port);
  h.done();
  assert.ok(n > BIG, 'whole reply arrived: ' + n);
});

test('a program outside the app and engine is refused', { skip: noLsof }, async () => {
  const h = await setup(() => [process.pid]);
  const n = await run(h.port);
  h.done();
  assert.strictEqual(n, 0);
});
