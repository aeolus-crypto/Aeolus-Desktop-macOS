'use strict';
// The gateway's ports have no login of their own, so each connection must come from the app or the engine.
// Anything else (another program, a web page hitting 127.0.0.1) is refused, also when lsof can't answer.

const { execFile } = require('child_process');

const LSOF = '/usr/sbin/lsof';
const WAITS = [0, 50, 150, 400];   // a new connection can be accepted a moment before lsof lists its client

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
        // lsof exits 1 when one of the pids has no match, so a plain exit status is no failure
        if (err && !out && typeof err.code !== 'number') reject(new Error(err.killed ? 'timed out' : String(err.code || err.signal)));
        else resolve(out);
      });
  });
}

/**
 * True when one of getPids() holds the other end of sock. Throws when lsof doesn't even list our own end:
 * then it isn't working on this Mac, which must not look like another program connecting.
 */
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

module.exports = { peerAllowed, ownsSocket };
