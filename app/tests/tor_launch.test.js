'use strict';
// Starts the real tor binary the way the app does. Needs no network: it checks the local ports only.
// Skipped until macos/build_tor.sh has run. TOR_TEST_BINARY tests another binary.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Tor } = require('../src/core/tor');

const binary = process.env.TOR_TEST_BINARY ||
  (process.platform === 'darwin' ? path.join(__dirname, '..', 'resources', 'bin-mac', process.arch, 'tor') : '');
const skip = !binary || !fs.existsSync(binary) ? 'no tor binary built' : false;

async function until(what, fn, maxMs = 20_000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > maxMs) throw new Error('timed out: ' + what);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

// The real data directory is under "Application Support", so the path has a space.
const dataDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aeolus tor ')), 'Application Support', 'tor');

test('bundled tor starts, opens a loopback SOCKS port, and stops', { skip }, async () => {
  const dir = dataDir();
  const tor = new Tor({ binary, dataDir: dir });
  try {
    assert.equal(tor.start(), 'STARTING');
    const pid = tor.proc.pid;
    await until('SOCKS port', () => { assert.ok(tor.proc, tor.diagnostics); return tor.socksPort > 0; });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(tor.socksPort, '127.0.0.1', () => s.write(Buffer.from([5, 1, 0])));
      s.once('data', (d) => { s.destroy(); resolve(d); });
      s.once('error', reject);
    });
    assert.deepEqual([...reply], [5, 0]);
    tor.stop();
    await until('exit', () => tor.status === 'OFF' && !alive(pid));
  } finally {
    tor.stop();
    fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
  }
});

test('tor exits by itself when the app dies', { skip }, async () => {
  const dir = dataDir();
  const script = `const { Tor } = require(${JSON.stringify(require.resolve('../src/core/tor'))});
    const t = new Tor({ binary: ${JSON.stringify(binary)}, dataDir: ${JSON.stringify(dir)} });
    t.start();
    const i = setInterval(() => { if (t.socksPort) { clearInterval(i); console.log(t.proc.pid); } }, 100);
    setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  let pid = 0;
  parent.stdout.on('data', (d) => { out += d; });
  try {
    await until('tor pid', () => /\d+\n/.test(out));
    pid = Number(out);
    parent.kill('SIGKILL');
    await until('tor to notice', () => !alive(pid), 40_000);
  } finally {
    parent.kill('SIGKILL');
    if (pid && alive(pid)) process.kill(pid);
    fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
  }
});
