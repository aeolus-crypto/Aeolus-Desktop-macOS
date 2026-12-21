'use strict';
// Client for the aeolus-engine helper process (engine/aeolus_engine_main.cpp): JSON lines over its
// stdin/stdout. Emits 'wallet' events; if the helper dies, pending calls fail and 'exit' fires
// (the wallet plugin then reopens from disk on the next call).
//
// Boundary rules on this side (the engine checks every request again):
//  - only known methods, with a plain-object params argument, and a request line under MAX_REQUEST;
//  - a reply line over MAX_REPLY, or one that isn't a JSON object, means a broken engine: it is killed,
//    every pending call fails at once and the next call starts a fresh one, so nothing waits forever;
//  - a reply must carry ok true with an object result, or ok false with a message; events must be
//    one of the four wallet event types;
//  - calls on the engine's keys thread (no wallet state) time out; wallet calls don't, because a
//    sync legitimately runs for a long time and later calls queue behind it.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const METHODS = new Set([
  'selftest', 'version', 'keys', 'validate_address', 'create', 'open_data', 'get_data', 'close', 'info',
  'set_daemon', 'sync', 'stop_syncing', 'create_subaddress', 'balances', 'tx_history', 'reserve_info',
  'prepare_txs', 'relay_prepared', 'discard_prepared', 'rescan',
]);
const EVENT_TYPES = new Set(['progress', 'balancesChanged', 'outputReceived', 'outputSpent']);
const TIMEOUTS = { selftest: 120_000, version: 30_000, keys: 60_000, validate_address: 30_000, stop_syncing: 30_000 };
const MAX_REQUEST = 48 * 1024 * 1024;
const MAX_REPLY = 64 * 1024 * 1024;
const STOP_GRACE_MS = 5000;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

class Engine extends EventEmitter {
  constructor(binary, { log = () => {}, limits = {} } = {}) {
    super();
    this.binary = binary;
    this.log = log;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.version = null;
    this.sandbox = null;
    this._ready = null;
    this._stopTimer = null;
    this.maxRequest = limits.maxRequest || MAX_REQUEST;
    this.maxReply = limits.maxReply || MAX_REPLY;
    this.timeouts = Object.assign({}, TIMEOUTS, limits.timeouts || {});
    this.stopGraceMs = limits.stopGraceMs || STOP_GRACE_MS;
  }

  start() {
    if (this._ready) return this._ready;
    this._ready = new Promise((resolve, reject) => {
      const p = spawn(this.binary, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '', LANG: 'C.UTF-8' },
        windowsHide: true,
      });
      this.proc = p;
      let started = false;
      let broken = null;
      const kill = (why) => {
        if (broken) return;
        broken = why;
        this.log('engine protocol error: ' + why + '; restarting it');
        try { p.kill('SIGKILL'); } catch (_) {}
      };
      const onLine = (line) => {
        if (broken || !line) return;
        let m;
        try { m = JSON.parse(line); } catch (_) { kill('reply is not JSON'); return; }
        if (!isPlainObject(m)) { kill('reply is not an object'); return; }
        if (m.ev === 'ready') {
          started = true;
          this.version = typeof (m.d && m.d.version) === 'string' ? m.d.version.slice(0, 200) : null;
          this.sandbox = m.d && isPlainObject(m.d.sandbox) ? m.d.sandbox : null;
          const sb = this.sandbox || {};
          if (sb.dumpable !== false) this.log('engine: debugger attach is not blocked for the wallet engine');
          if (sb.coreLimitZero !== true) this.log('engine: core dumps are not disabled for the wallet engine');
          if (process.platform === 'darwin' && sb.seatbelt !== true) this.log('engine: the Seatbelt profile is not active');
          resolve(this);
          return;
        }
        if (m.ev === 'wallet') {
          if (isPlainObject(m.d) && EVENT_TYPES.has(m.d.type)) this.emit('wallet', m.d);
          return;
        }
        if (m.ev === 'error') { this.log('engine: ' + String(m.d && m.d.reason).slice(0, 120)); return; }
        if (!Number.isSafeInteger(m.id)) return;
        const w = this.pending.get(m.id);
        if (!w) return;
        this._settle(m.id);
        if (m.ok === true && isPlainObject(m.r)) w.resolve(m.r);
        else if (m.ok === false) w.reject(new Error(typeof m.e === 'string' && m.e ? m.e.slice(0, 500) : 'engine error'));
        else w.reject(new Error('Wallet engine sent a malformed reply'));
      };
      // Line splitter with a size cap (readline has none), so an endless line can't grow memory forever.
      let buf = '';
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (chunk) => {
        if (broken) return;
        let start = 0;
        let nl;
        while ((nl = chunk.indexOf('\n', start)) !== -1) {
          const line = buf + chunk.slice(start, nl);
          buf = '';
          start = nl + 1;
          if (line.length > this.maxReply) { kill('reply too large'); return; }
          onLine(line);
          if (broken) return;
        }
        buf += chunk.slice(start);
        if (buf.length > this.maxReply) { buf = ''; kill('reply too large'); }
      });
      let errTail = '';
      p.stderr.on('data', (d) => { errTail = (errTail + d).slice(-600); });   // loader errors, crash notes
      p.stdin.on('error', (e) => { this.log('engine stdin: ' + e.code); });
      p.on('error', (e) => { if (!started) reject(new Error('Wallet engine failed to start: ' + e.message)); });
      p.on('exit', (code, sig) => {
        const crashed = sig !== null || (code !== null && code >= 128);
        this.log('engine exited ' + (code !== null ? code : sig) + (crashed ? ' (crashed)' : '') +
          (errTail ? ': ' + errTail.trim() : ''));
        if (this._stopTimer) { clearTimeout(this._stopTimer); this._stopTimer = null; }
        const why = broken ? 'Wallet engine sent a malformed reply' : 'Wallet engine stopped';
        for (const id of [...this.pending.keys()]) {
          const w = this.pending.get(id);
          this._settle(id);
          w.reject(new Error(why));
        }
        if (this.proc === p) { this.proc = null; this._ready = null; }
        if (!started) {
          const last = errTail.trim().split('\n').pop() || ('exit ' + (code !== null ? code : sig));
          reject(new Error('Wallet engine failed to start: ' + last.slice(0, 240)));
        }
        this.emit('exit', { code, signal: sig, crashed, broken });
      });
    });
    return this._ready;
  }

  _settle(id) {
    const w = this.pending.get(id);
    if (w && w.timer) clearTimeout(w.timer);
    this.pending.delete(id);
  }

  async call(m, p) {
    if (typeof m !== 'string' || !METHODS.has(m)) throw new Error('Unknown engine method');
    if (p !== undefined && !isPlainObject(p)) throw new Error('Engine params must be an object');
    const id = this.nextId++;
    const line = JSON.stringify(p === undefined ? { id, m } : { id, m, p }) + '\n';
    if (Buffer.byteLength(line) > this.maxRequest) throw new Error('Request too large for the wallet engine');
    await this.start();
    const proc = this.proc;
    if (!proc || !proc.stdin.writable) throw new Error('Wallet engine stopped');
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, timer: null };
      const ms = this.timeouts[m];
      if (ms) {
        w.timer = setTimeout(() => {
          if (this.pending.get(id) !== w) return;
          this.pending.delete(id);
          reject(new Error('Wallet engine timed out (' + m + ')'));
        }, ms);
        if (w.timer.unref) w.timer.unref();
      }
      this.pending.set(id, w);
      proc.stdin.write(line);
    });
  }

  stop() {
    const p = this.proc;
    if (!p) return;
    try { p.stdin.end(); } catch (_) {}
    // It closes its wallet and exits at end of input; if it doesn't, don't leave it running.
    this._stopTimer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} }, this.stopGraceMs);
    if (this._stopTimer.unref) this._stopTimer.unref();
  }
}

module.exports = { Engine, METHODS };
