'use strict';
// only the app and the engine may connect

const { execFile } = require('child_process');

const LSOF = '/usr/sbin/lsof';
const WAITS = [0, 50, 150, 400];

const link = (from, to) => 'n127.0.0.1:' + from + '->127.0.0.1:' + to;

function ownsSocket(out, pids, name) {
  let pid = 0;
  for (const line of String(out).split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line === name && pids.includes(pid)) return true;
  }
  return false;
}

function listSockets(pids, clientPort) {
  return new Promise((resolve, reject) => {
    execFile(LSOF, ['-nP', '-a', '-p', pids.join(','), '-iTCP:' + clientPort, '-Fpn'],
      { timeout: 3000, maxBuffer: 1024 * 1024, env: { LANG: 'C' } }, (err, out) => {
        // lsof exits 1 when one pid has no match
        if (err && !out && typeof err.code !== 'number') reject(new Error(err.killed ? 'timed out' : String(err.code || err.signal)));
        else resolve(out);
      });
  });
}

async function peerAllowed(sock, getPids, { list = listSockets, waits = WAITS } = {}) {
  if (sock.remoteAddress !== '127.0.0.1') return false;
  const client = sock.remotePort, server = sock.localPort;
  let works = false, why = 'no usable answer';
  for (const ms of waits) {
    if (ms) await new Promise((r) => setTimeout(r, ms));
    if (sock.destroyed) return false;
    const pids = getPids().filter((p) => Number.isInteger(p) && p > 0);
    if (!pids.length) return false;
    try {
      const out = await list(pids, client);
      if (ownsSocket(out, pids, link(client, server))) return true;
      if (ownsSocket(out, pids, link(server, client))) works = true;
    } catch (e) { why = e.message; }
  }
  if (!works) throw new Error('macOS could not confirm which program is connecting (lsof: ' + why + ')');
  return false;
}

module.exports = { peerAllowed };
