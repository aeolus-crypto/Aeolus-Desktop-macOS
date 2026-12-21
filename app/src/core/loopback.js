'use strict';
// Who is on the other end of a loopback connection? The gateway's node ports listen on 127.0.0.1
// with no authentication of their own (the wallet engine's daemon client can't send a token), so each
// accepted connection must belong to one of the allowed processes (the app and the wallet engine).
// lsof lists those processes' own sockets; the client's is the one running from its port to ours.
//
// Anything else (another program, a web page in a browser hitting 127.0.0.1, a DNS-rebinding page)
// is refused before a byte goes to the node. If lsof can't answer, the answer is no (fail closed).

const { execFile } = require('child_process');

const LSOF = process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof';

/** True if lsof -Fpn output has the client side of the connection, owned by one of pids. */
function ownsClientSocket(out, pids, clientPort, serverPort) {
  const want = 'n127.0.0.1:' + clientPort + '->127.0.0.1:' + serverPort;
  let pid = 0;
  for (const line of String(out).split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line === want && pids.includes(pid)) return true;
  }
  return false;
}

function listSockets(pids, clientPort) {
  // lsof exits 1 when one of the pids has no match, so its output counts, not its status
  return new Promise((resolve) => {
    execFile(LSOF, ['-nP', '-a', '-p', pids.join(','), '-iTCP:' + clientPort, '-Fpn'],
      { timeout: 3000, maxBuffer: 1024 * 1024, env: { LANG: 'C' } }, (_err, out) => resolve(out || ''));
  });
}

async function peerAllowed(sock, pids, { list = listSockets } = {}) {
  if (sock.remoteAddress !== '127.0.0.1') return false;
  const clientPort = sock.remotePort, serverPort = sock.localPort;   // undefined once the socket closes
  const allowed = (pids || []).filter((p) => Number.isInteger(p) && p > 0);
  if (!allowed.length) return false;
  // a second look: the connection can be accepted a moment before it shows in the client's table
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, 50));
    try { if (ownsClientSocket(await list(allowed, clientPort), allowed, clientPort, serverPort)) return true; } catch (_) { return false; }
  }
  return false;
}

module.exports = { peerAllowed, ownsClientSocket };
