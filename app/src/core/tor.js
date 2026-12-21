'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

class Tor {
  constructor({ binary, dataDir, log = () => {}, onChange = () => {} }) {
    this.binary = binary;
    this.onChange = onChange;     // (status, socksPort) whenever either changes: re-route the page
    this._last = 'OFF:0';
    this.dataDir = dataDir;
    this.log = log;
    this.proc = null;
    this.progress = 0;
    this.socksPort = 0;
    this.lastError = null;
    this.lines = [];
    this._ctl = null;
    this._poll = null;
    this._exitCode = null;
  }

  get status() {
    if (!this.proc) return 'OFF';
    return this.progress >= 100 && this.socksPort ? 'ON' : 'STARTING';
  }

  _changed() {
    const now = this.status + ':' + this.socksPort;
    if (now === this._last) return;
    this._last = now;
    try { this.onChange(this.status, this.socksPort); } catch (_) {}
  }

  _note(line) {
    this.lines.push(line);
    if (this.lines.length > 60) this.lines.shift();
  }

  start() {
    if (this.proc) return this.status;
    if (!this.binary) {
      this.lastError = 'tor is not installed';
      return 'OFF';
    }
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dataDir, 0o700); } catch (_) {}
    const portFile = path.join(this.dataDir, 'control.port');
    try { fs.rmSync(portFile, { force: true }); } catch (_) {}
    const args = [
      '-f', '/dev/null',
      '--ignore-missing-torrc',
      '--DataDirectory', this.dataDir,
      '--SocksPort', '127.0.0.1:auto IsolateDestAddr',
      '--ControlPort', '127.0.0.1:auto',
      '--CookieAuthentication', '1',
      '--ControlPortWriteToFile', portFile,
      '--__OwningControllerProcess', String(process.pid),
      '--Log', 'notice stdout',
      '--AvoidDiskWrites', '1',
      '--ClientOnly', '1',
    ];
    this.progress = 0;
    this.socksPort = 0;
    this._exitCode = null;
    let p;
    try {
      p = spawn(this.binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      this.lastError = 'tor did not start: ' + e.message;
      return 'OFF';
    }
    this.proc = p;
    const onData = (d) => String(d).split('\n').filter(Boolean).forEach((l) => {
      this._note(l.replace(/\s+$/, ''));
      const m = /Bootstrapped (\d+)%/.exec(l);
      if (m) this.progress = Math.max(this.progress, Number(m[1]));
    });
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (e) => { this.lastError = e.message; this._stopped(-1); });
    p.on('exit', (code) => this._stopped(code));
    this._poll = setInterval(() => this._tick(portFile), 500);
    this.log('tor started');
    this._changed();
    return this.status;
  }

  _stopped(code) {
    this._exitCode = code;
    this.proc = null;
    this.progress = 0;
    this.socksPort = 0;
    clearInterval(this._poll);
    this._poll = null;
    if (this._ctl) { try { this._ctl.destroy(); } catch (_) {} this._ctl = null; }
    this.log('tor exited (' + code + ')');
    this._changed();
  }

  async _tick(portFile) {
    if (this.socksPort && this.progress >= 100) { clearInterval(this._poll); this._poll = null; return; }
    if (this._busy) return;
    this._busy = true;
    try {
      if (!this._ctl) {
        if (!fs.existsSync(portFile)) return;
        const m = /PORT=127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(portFile, 'utf8'));
        if (!m) return;
        this._ctl = await this._control(Number(m[1]));
      }
      const phase = await this._ctl.cmd('GETINFO status/bootstrap-phase');
      const pm = /PROGRESS=(\d+)/.exec(phase);
      if (pm) this.progress = Math.max(this.progress, Number(pm[1]));
      if (!this.socksPort) {
        const ls = await this._ctl.cmd('GETINFO net/listeners/socks');
        const sm = /127\.0\.0\.1:(\d+)/.exec(ls);
        if (sm) this.socksPort = Number(sm[1]);
      }
    } catch (e) {
      this.lastError = e.message;
      if (this._ctl) { try { this._ctl.destroy(); } catch (_) {} this._ctl = null; }
    } finally {
      this._busy = false;
      this._changed();
    }
  }

  _control(port) {
    const cookie = fs.readFileSync(path.join(this.dataDir, 'control_auth_cookie')).toString('hex');
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port });
      let buf = '', waiters = [];
      s.setEncoding('utf8');
      s.on('data', (d) => {
        buf += d;
        let m;
        while ((m = /(^|\r\n)(\d{3}) [^\r\n]*\r\n/.exec(buf))) {
          const end = m.index + m[0].length;
          const reply = buf.slice(0, end);
          buf = buf.slice(end);
          const w = waiters.shift();
          if (w) (m[2] === '250' ? w.res : w.rej)(m[2] === '250' ? reply : new Error(reply.trim()));
        }
      });
      s.on('error', (e) => { waiters.forEach((w) => w.rej(e)); waiters = []; reject(e); });
      s.on('close', () => { waiters.forEach((w) => w.rej(new Error('control closed'))); waiters = []; });
      const cmd = (line) => new Promise((res, rej) => { waiters.push({ res, rej }); s.write(line + '\r\n'); });
      s.on('connect', () => {
        cmd('AUTHENTICATE ' + cookie)
          .then(() => cmd('TAKEOWNERSHIP'))
          .then(() => resolve({ cmd, destroy: () => s.destroy() }), reject);
      });
    });
  }

  async ready(maxMs = 90_000) {
    this.start();
    const t0 = Date.now();
    while (this.status !== 'ON') {
      if (!this.proc) throw new Error('Tor is not running' + (this.lastError ? ': ' + this.lastError : ''));
      if (Date.now() - t0 > maxMs) throw new Error('Tor did not connect in time');
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  socks5(host, port, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      if (!this.socksPort) return reject(new Error('Tor is not connected'));
      const s = net.connect({ host: '127.0.0.1', port: this.socksPort });
      const fail = (e) => { s.destroy(); reject(e instanceof Error ? e : new Error(String(e))); };
      const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);
      let stage = 0, buf = Buffer.alloc(0);
      s.on('error', (e) => { clearTimeout(timer); fail(e); });
      s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 5 || buf[1] !== 0) { clearTimeout(timer); return fail(new Error('SOCKS auth refused')); }
          buf = buf.subarray(2);
          const h = Buffer.from(host, 'utf8');
          const req = Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]);
          stage = 1;
          s.write(req);
        }
        if (stage === 1) {
          if (buf.length < 5) return;
          if (buf[1] !== 0) { clearTimeout(timer); return fail(new Error('Tor could not reach the node (SOCKS ' + buf[1] + ')')); }
          const atyp = buf[3];
          const len = atyp === 1 ? 10 : atyp === 4 ? 22 : 7 + buf[4];
          if (buf.length < len) return;
          clearTimeout(timer);
          s.removeListener('data', onData);
          const rest = buf.subarray(len);
          if (rest.length) s.unshift(rest);
          resolve(s);
        }
      };
      s.on('data', onData);
    });
  }

  get diagnostics() {
    const state = this.proc ? 'running' : this._exitCode === null ? 'never started' : 'exited (code ' + this._exitCode + ')';
    return 'Tor: ' + state + ' · status=' + this.status + ' progress=' + this.progress + '% socks=' + (this.socksPort || 'none') +
      (this.lastError ? '\nlast error: ' + this.lastError : '') + '\n' + this.lines.slice(-40).join('\n');
  }

  stop() {
    if (this.proc) { try { this.proc.kill(); } catch (_) {} }
  }
}

module.exports = { Tor };
