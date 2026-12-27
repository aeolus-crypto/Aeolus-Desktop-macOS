'use strict';
// Runs the app's main process parts with the real engine against zephyrd-rs on a private stagenet.
//   ZEPHYRD_RS_BIN       zephyrd-rs 0.9.3
//   AEOLUS_TEST_ENGINE   aeolus-engine built with -DAEOLUS_TEST_STAGENET=ON
// macos/chain_test.sh builds and runs them.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { Sealer, SealedStore } = require('../../src/core/sealed');
const { NativeAuth } = require('../../src/core/auth');
const { Gateway, SYNC_LIMITS } = require('../../src/core/gateway');
const { Engine } = require('../../src/main/engine');
const { WalletPlugin } = require('../../src/main/wallet');
const { Combine } = require('../../src/main/combine');

const NODE_BIN = process.env.ZEPHYRD_RS_BIN, ENGINE = process.env.AEOLUS_TEST_ENGINE;
const NODE_URL = 'https://nodes.hashvault.pro:17767';     // a node with its own certificate, pinned by the gateway
const COIN = 1_000_000_000_000n;
const PIN = '258147';
const LSOF = fs.existsSync('/usr/sbin/lsof');
const tmp = (n = 'aeo-real-') => fs.mkdtempSync(path.join(os.tmpdir(), n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the published test key of zephyr-oracle
const ORACLE_PUB = '-----BEGIN PUBLIC KEY-----\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAM1ukxRWG7rXJVAus4SzQTJuUOmcXsJo\n' +
  '8bK69OtFXELpq/vWPfzGe8lwjLt+euhlTgv46UuLNkJuSK16ywit7MMCAwEAAQ==\n-----END PUBLIC KEY-----\n';
const ORACLE_N = BigInt('0xcd6e9314561bbad725502eb384b341326e50e99c5ec268f1b2baf4eb455c42e9abfbd63dfcc67bc9708cbb7e7ae8654e0bf8e94b8b36426e48ad7acb08adecc3');
const ORACLE_D = BigInt('0x9cdd514bd710a793ff3701e22c7320569cec05e6546948ef3e560a0cd8d2c1780459e6f958932c5791fe17e9c83374a12999c2a97a43712c867998931c036961');
function signPrice(message) {
  const digest = crypto.createHash('sha256').update(message).digest('hex');
  let m = BigInt('0x0001' + 'ff'.repeat(64 - 3 - 19 - 32) + '00' + '3031300d060960864801650304020105000420' + digest), e = ORACLE_D, r = 1n;
  for (; e; e >>= 1n) { if (e & 1n) r = (r * m) % ORACLE_N; m = (m * m) % ORACLE_N; }
  return r.toString(16).padStart(128, '0');
}
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

async function startNode() {
  const oracle = http.createServer((q, s) => {
    const p = new URL(q.url, 'http://x').searchParams, spot = 1_500_000_000_000, timestamp = Number(p.get('timestamp'));
    const pr = { spot, moving_average: spot, stable: 0, stable_ma: 0, reserve: 0, reserve_ma: 0, reserve_ratio: 0, reserve_ratio_ma: 0, yield_price: 0, timestamp,
      signature: signPrice('{"spot":' + spot + ',"timestamp":' + timestamp + '}') };
    s.end(JSON.stringify({ pr }));
  });
  const oraclePort = await listen(oracle);
  const probe = net.createServer(), port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const dir = tmp('aeo-node-'), pub = path.join(dir, 'oracle.pem');
  fs.writeFileSync(pub, ORACLE_PUB);
  const child = spawn(NODE_BIN, ['--stagenet', '--stagenet-auto-mine=on-activity', '--stagenet-fixed-difficulty', '1', '--stagenet-block-time', '1', '--no-p2p',
    '--stagenet-oracle', 'http://127.0.0.1:' + oraclePort, '--stagenet-oracle-pub', pub, '--rpc-bind-port', String(port), '--data-dir', path.join(dir, 'chain')],
  { stdio: ['ignore', 'ignore', fs.openSync(path.join(dir, 'log'), 'w')] });
  const rpc = async (method, params = {}) => {
    const r = await fetch('http://127.0.0.1:' + port + '/json_rpc', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 0, method, params }) });
    const o = await r.json();
    if (!o.result) throw new Error(JSON.stringify(o.error));
    return o.result;
  };
  for (let i = 0; ; i++) { try { await rpc('get_info'); break; } catch (e) { if (i > 100) throw e; await sleep(100); } }
  const faucet = (await rpc('get_faucet_info')).address;
  const mine = (n) => rpc('generateblocks', { amount_of_blocks: n, wallet_address: faucet });
  const pay = async (address, asset, amount) => {
    for (let i = 0; ; i++) {
      try { await rpc('faucet_send', { address, asset, amount: Number(amount) }); return; } catch (e) { if (i > 150) throw e; await mine(asset === 'ZPH' ? 20 : 5); }
    }
  };
  return { port, rpc, mine, pay, height: async () => (await rpc('get_info')).height, stop() { child.kill('SIGKILL'); oracle.close(); } };
}

// TLS in front of the node, as a real one has it. `hook(path, body)` may answer in its place or drop the connection.
async function startFront(nodePort) {
  const dir = tmp('aeo-cert-'), key = path.join(dir, 'k.pem'), cert = path.join(dir, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '3', '-subj', '/CN=self-signed'], { stdio: 'ignore' });
  const f = { hook: null, log: [], sockets: new Set() };
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (q, s) => {
    const chunks = [];
    q.on('data', (d) => chunks.push(d));
    q.on('end', async () => {
      const body = Buffer.concat(chunks);
      f.log.push(q.url);
      const forward = () => new Promise((res, rej) => {
        const u = http.request({ host: '127.0.0.1', port: nodePort, path: q.url, method: q.method, headers: { 'content-length': body.length, 'content-type': q.headers['content-type'] || '' }, agent: false }, (a) => {
          const b = []; a.on('data', (d) => b.push(d)); a.on('end', () => res({ status: a.statusCode, body: Buffer.concat(b) }));
        });
        u.on('error', rej); u.end(body);
      });
      const r = (f.hook && await f.hook(q.url, body, forward)) || await forward();
      if (r === 'drop') { q.socket.destroy(); return; }
      s.writeHead(r.status || 200, { 'content-length': r.body.length });
      s.end(r.body);
    });
  });
  server.keepAliveTimeout = 60_000;
  server.on('secureConnection', (s) => { f.sockets.add(s); s.on('close', () => f.sockets.delete(s)); });
  f.port = await listen(server);
  f.stop = () => { server.closeAllConnections(); server.close(); };
  return f;
}

const fakePlatform = { seal: (b) => Buffer.from(b).map((x) => x ^ 0x5a), unseal: (b) => Buffer.from(b).map((x) => x ^ 0x5a) };

// One start of the app on a data folder.
function startApp(front, { dir = tmp(), engine = ENGINE, network = 'stagenet', tor = null, mode = 'off' } = {}) {
  // the app passes no environment on to the engine
  const bin = path.join(tmp('aeo-bin-'), 'engine');
  fs.writeFileSync(bin, `#!/bin/sh\nexport AEOLUS_TEST_ORACLE_PUB='${ORACLE_PUB}'\nexec '${engine}'\n`, { mode: 0o755 });
  const logs = [], events = [], news = [];
  const log = (s) => logs.push(s);
  const sealer = new Sealer(path.join(dir, 'secure'), fakePlatform);
  const store = (n) => new SealedStore(sealer, n);
  const eng = new Engine(bin, { log, network, folder: path.join(dir, 'zephyr') });
  const gateway = new Gateway({ autoTrust: true, tor, pins: store('pins'), getTorMode: () => app.mode, log, limits: SYNC_LIMITS,
    allowedPids: LSOF ? () => [process.pid, eng.proc && eng.proc.pid] : null });
  if (!tor) gateway._rawSocket = () => new Promise((res, rej) => { const s = net.connect(front.port, '127.0.0.1', () => res({ sock: s, via: 'direct' })); s.once('error', rej); });
  const auth = new NativeAuth(store('auth'));
  const web = store('web');
  let combined;
  const w = new WalletPlugin({ engine: eng, gateway, tor, auth, vault: store('vault'), sealer, page: web, dataDir: dir, log,
    emit: (e) => events.push(e), onEvent: (e, quiet) => news.push(Object.assign({ quiet }, e)) });
  w.combine = new Combine(w, { retryMs: 200, waitMs: 20, onEvent: (e) => { if (!['start', 'batch'].includes(e.state) && combined) combined(e); } });
  const app = { dir, w, engine: eng, gateway, logs, events, news, mode, web,
    open: (seed, height, address, extra) => w.openWallet({ config: Object.assign({ mnemonic: seed, restoreHeight: height, server: { uri: NODE_URL } }, extra), expectAddress: address || '' }),
    async send(asset, to, amount, { sweep = false, dst = asset } = {}) {
      const p = await w.prepareTxs({ txConfigJson: JSON.stringify({ accountIndex: 0, destinations: [{ address: to, amount: String(amount) }], sourceCurrency: asset, destinationCurrency: dst }), nodeUrl: NODE_URL, sweep });
      if (!w.authorizeSend({ pin: PIN }).ok) throw new Error('not authorized');
      return Object.assign(p, await w.relayPrepared({ token: p.token, nodeUrl: NODE_URL }));
    },
    async combine(asset) {
      const done = new Promise((r) => { combined = r; });
      const review = await w.prepareCombine({ asset, nodeUrl: NODE_URL });
      if (review.token === 'none') return { review };
      if (!w.authorizeSend({ pin: PIN }).ok) throw new Error('not authorized');
      await w.startCombine({ token: review.token });
      return { review, end: await done };
    },
    async quit() { await w.shutdown(); eng.stop(); gateway.reset(); },
    kill() { if (eng.proc) eng.proc.kill('SIGKILL'); gateway.reset(); },
  };
  return app;
}

module.exports = { LSOF, NODE_BIN, ENGINE, NODE_URL, COIN, PIN, ORACLE_PUB, tmp, sleep, startNode, startFront, startApp };
