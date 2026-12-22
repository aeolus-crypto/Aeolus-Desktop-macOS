'use strict';
// The only way the app reaches a node: a loopback port per node, carried over verified TLS or Tor.
// Nothing goes to a node in clear, and only hosts on the allowlist (nodes.js) can be reached.

const net = require('net');
const tls = require('tls');
const http = require('http');
const crypto = require('crypto');
const nodes = require('./nodes');
const loopback = require('./loopback');

// A hostile or broken node must not freeze the wallet engine (every wallet call waits behind a
// stuck sync, including the save on quit) or flood its memory. Applied to each piped engine link:
const LIMITS = {
  idleMs: 180_000,
  dripWindowMs: 20_000,
  dripMinBytes: 512,
  dripWindows: 6,
  maxReplyBytes: 512 * 1024 * 1024,
};

const fp = (host, port) => String(host).toLowerCase() + ':' + Number(port);

class Gateway {
  constructor({
    tor, pins, getTorMode, log = () => {},
    allowedPids = null,
    limits = {},
    autoTrust = false,   // for 'ca-or-pin' nodes: accept and remember any key, also a changed one, without asking
    trustPolicy = nodes.trustPolicy, shippedPins = nodes.shippedPins, peerAllowed = loopback.peerAllowed,
  }) {
    this.autoTrust = !!autoTrust;
    this.tor = tor;
    this.pins = pins;
    this.getTorMode = getTorMode;
    this.log = log;
    this.allowedPids = allowedPids;
    this.limits = { ...LIMITS, ...limits };
    this.trustPolicy = trustPolicy;
    this.shippedPins = shippedPins;
    this.peerAllowed = peerAllowed;
    this.servers = new Map();
    this.status = new Map();
    this.pending = new Map();
  }

  _approved(host, port) {
    try { return this.pins.get('trusted:' + fp(host, port)) || null; } catch (_) { return null; }
  }

  pendingKeys() {
    const o = {};
    for (const [k, v] of this.pending) o[k] = { spki: v.spki, changed: v.changed, at: v.at };
    return o;
  }

  trustKey(host, port, spki) {
    const k = fp(host, port);
    if (this.trustPolicy(host) !== 'ca-or-pin') throw new Error(host + ' must have a valid certificate; its key can\u2019t be trusted by hand.');
    const p = this.pending.get(k);
    if (!p || typeof spki !== 'string' || p.spki !== spki) throw new Error('That key is not waiting for approval.');
    this.pins.set('trusted:' + k, spki);
    this.pending.delete(k);
    this.log('trusted ' + k + ' ' + spki);
    return { ok: true };
  }

  forgetKey(host, port) {
    const k = fp(host, port);
    try { this.pins.remove('trusted:' + k); } catch (_) {}
    this.pending.delete(k);
    this.log('forgot key ' + k);
    return { ok: true };
  }

  _key(up) { return up.host + ':' + up.port + ':' + (up.tls ? 's' : 'p'); }

  async _rawSocket(up) {
    const mode = this.getTorMode();
    if (up.onion && mode === 'off') throw new Error('Tor is off. Turn it on in Settings → Tor to use the onion node.');
    const viaTor = up.onion || mode === 'all';
    if (viaTor) {
      await this.tor.ready(up.onion ? 90_000 : 60_000);
      return { sock: await this.tor.socks5(up.host, up.port), via: 'tor' };
    }
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: up.host, port: up.port });
      const t = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, 15_000);
      s.once('connect', () => { clearTimeout(t); resolve({ sock: s, via: 'direct' }); });
      s.once('error', (e) => { clearTimeout(t); reject(e); });
    });
  }

  _tls(sock, up) {
    return new Promise((resolve, reject) => {
      const t = tls.connect({
        socket: sock,
        servername: up.host,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: false,      // checked below: CA chain, or the pinned key
        ca: [...tls.rootCertificates],
      });
      const timer = setTimeout(() => { t.destroy(); reject(new Error('TLS handshake timed out')); }, 30_000);
      t.once('error', (e) => { clearTimeout(timer); reject(e); });
      t.once('secureConnect', () => {
        clearTimeout(timer);
        const cert = t.getPeerCertificate();
        if (!cert || !cert.raw) { t.destroy(); return reject(new Error('node sent no certificate')); }
        let spki;
        try {
          spki = crypto.createHash('sha256')
            .update(new crypto.X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
        } catch (_) { t.destroy(); return reject(new Error('node sent an unreadable certificate')); }
        const hostOk = !tls.checkServerIdentity(up.host, cert);
        if (t.authorized && hostOk) return resolve({ sock: t, secure: 'ca' });
        const refuse = (msg) => { t.destroy(); reject(new Error(msg)); };
        if (this.trustPolicy(up.host) !== 'ca-or-pin') {
          return refuse('The node ' + up.host + ' did not present a valid certificate. Refused for your safety' +
            ' (someone on your network may be intercepting it).');
        }
        const k = fp(up.host, up.port);
        if (this.shippedPins(up.host, up.port).includes(spki)) return resolve({ sock: t, secure: 'pinned' });
        const approved = this._approved(up.host, up.port);
        if (approved && approved === spki) return resolve({ sock: t, secure: 'pinned' });
        if (this.autoTrust) {
          try { this.pins.set('trusted:' + k, spki); } catch (_) {}
          this.log((approved ? 'key changed, re-trusted ' : 'trusted on first use ') + k + ' ' + spki);
          return resolve({ sock: t, secure: 'pinned' });
        }
        this.pending.set(k, { spki, changed: !!approved, at: Date.now() });
        this.log((approved ? 'changed key ' : 'unknown key ') + k + ' ' + spki);
        refuse(approved
          ? 'The node ' + up.host + ' presented a different key than the one you approved. Refused for your safety.'
          : 'The node ' + up.host + ' presented a key the app doesn\u2019t know. Check its fingerprint in Settings before trusting it.');
      });
    });
  }

  async _upstream(up) {
    const { sock, via } = await this._rawSocket(up);
    if (!up.tls) {
      this.status.set(up.host, { secure: 'onion', via, at: Date.now() });
      return sock;
    }
    try {
      const { sock: t, secure } = await this._tls(sock, up);
      this.status.set(up.host, { secure, via, at: Date.now() });
      return t;
    } catch (e) {
      sock.destroy();
      this.status.set(up.host, { secure: 'failed', via, error: e.message, at: Date.now() });
      throw e;
    }
  }

  async localBase(url) {
    const up = nodes.upstream(url);
    const key = this._key(up) + ':' + this.getTorMode();
    let ent = this.servers.get(key);
    if (!ent) {
      const conns = new Set();
      const server = net.createServer((client) => {
        client.pause();
        conns.add(client);
        client.on('close', () => conns.delete(client));
        client.on('error', () => client.destroy());
        const pids = this.allowedPids ? this.allowedPids() : null;
        const allowed = pids ? this.peerAllowed(client, pids) : Promise.resolve(true);
        allowed.then((ok) => {
          if (!ok) throw Object.assign(new Error('local connection from another program refused'), { local: true });
          if (client.destroyed) throw Object.assign(new Error('client gone'), { local: true });
          return this._upstream(up);
        }).then((remote) => {
          if (client.destroyed || !this.servers.has(key)) { remote.destroy(); client.destroy(); return; }
          conns.add(remote);
          remote.on('close', () => conns.delete(remote));
          const hostHdr = Buffer.from('\r\nHost: ' + up.host + (up.port === 443 || up.port === 80 ? '' : ':' + up.port) + '\r\n', 'latin1');
          const { Transform } = require('stream');
          const fixHost = new Transform({ transform(chunk, _e, cb) {
            const t = chunk.toString('latin1');
            if (!/\r\nhost: *127\.0\.0\.1(:\d+)?\r\n/i.test(t)) return cb(null, chunk);
            cb(null, Buffer.from(t.replace(/\r\nhost: *127\.0\.0\.1(:\d+)?\r\n/gi, hostHdr.toString('latin1')), 'latin1'));
          } });
          client.pipe(fixHost).pipe(remote).pipe(client);
          client.resume();
          const end = () => { clearInterval(watch); client.destroy(); remote.destroy(); };
          const L = this.limits;
          const cut = (why) => { this.log('node ' + up.host + ': ' + why + ', link cut'); end(); };
          let last = Date.now(), reply = 0, win = 0, winStart = Date.now(), slow = 0;
          client.on('data', () => { last = Date.now(); reply = 0; });
          remote.on('data', (d) => {
            last = Date.now();
            reply += d.length; win += d.length;
            if (reply > L.maxReplyBytes) cut('reply larger than ' + L.maxReplyBytes + ' bytes');
          });
          const watch = setInterval(() => {
            const now = Date.now();
            if (now - last >= L.idleMs) return cut('no data for ' + Math.round(L.idleMs / 1000) + ' s');
            if (now - winStart < L.dripWindowMs) return;
            slow = win > 0 && win < L.dripMinBytes ? slow + 1 : 0;
            win = 0; winStart = now;
            if (slow >= L.dripWindows) cut('node reply is trickling in');
          }, Math.max(50, Math.min(1000, Math.floor(Math.min(L.idleMs, L.dripWindowMs) / 4))));
          watch.unref();
          client.on('error', end); remote.on('error', end);
          client.on('close', end); remote.on('close', end);
        }, (e) => {
          this.log('node ' + up.host + ': ' + e.message);
          if (!e.local) {
            const prev = this.status.get(up.host);
            if (!prev || prev.secure !== 'failed') this.status.set(up.host, { secure: 'failed', error: e.message, at: Date.now() });
          }
          client.destroy();
        });
      });
      server.maxConnections = 32;
      await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
      ent = this.servers.get(key);
      if (ent) server.close();   // another call opened this one first
      else {
        ent = { server, port: server.address().port, conns };
        this.servers.set(key, ent);
      }
    }
    return 'http://127.0.0.1:' + ent.port;
  }

  async dial(url) {
    const c = nodes.check(url);
    const base = await this.localBase(url);
    return base + c.url.pathname.replace(/\/$/, '') + c.url.search;
  }

  async post(url, body, timeoutMs = 12_000) {
    const target = new URL(await this.dial(url));
    const c = nodes.check(url);
    return new Promise((resolve, reject) => {
      const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const req = http.request({
        host: '127.0.0.1', port: target.port, path: target.pathname + target.search, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Host: c.host },
        timeout: timeoutMs, agent: false,
      }, (res) => {
        const chunks = []; let n = 0;
        res.on('data', (d) => {
          n += d.length;
          if (n > 8 * 1024 * 1024) { req.destroy(new Error('response too large')); return; }
          chunks.push(d);
        });
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      const deadline = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
      req.on('close', () => clearTimeout(deadline));
      req.on('error', (e) => {
        const st = this.status.get(c.host);
        const recent = st && st.error && Date.now() - st.at < 10_000;
        reject(new Error(recent ? 'Could not connect securely to ' + c.host + ': ' + st.error : e.message));
      });
      req.end(data);
    });
  }

  /** Drops every listener AND every open link (Tor mode changed, Tor went down): nothing keeps
   *  flowing on the old route, e.g. a kept-alive direct link after switching to 'All traffic'. */
  reset() {
    for (const { server, conns } of this.servers.values()) {
      try { server.close(); } catch (_) {}
      for (const c of conns || []) { try { c.destroy(); } catch (_) {} }
    }
    this.servers.clear();
  }

  info() {
    const o = {};
    for (const [h, s] of this.status) o[h] = s;
    return o;
  }
}

const SYNC_LIMITS = { idleMs: 300_000, dripMinBytes: 256, dripWindows: 30, maxReplyBytes: 1024 * 1024 * 1024 };

module.exports = { Gateway, LIMITS, SYNC_LIMITS };
