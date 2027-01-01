'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');
const h = require('./harness');

const { COIN, PIN } = h;
const skip = !(h.NODE_BIN && h.ENGINE) && 'needs ZEPHYRD_RS_BIN and AEOLUS_TEST_ENGINE';
const sum = (b, a) => BigInt(b.total[a]);
const free = (b, a) => BigInt(b.unlocked[a]);
function peers(pid) {
  if (h.LSOF) return new Promise((r) => execFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-i', '-Fn'], (e, out) => r([...String(out).matchAll(/->(\S+)/g)].map((m) => m[1]))));
  const mine = new Set(), out = [];
  for (const f of fs.readdirSync('/proc/' + pid + '/fd')) { try { mine.add(fs.readlinkSync('/proc/' + pid + '/fd/' + f)); } catch (_) {} }
  for (const f of ['tcp', 'tcp6', 'udp', 'udp6'].filter((n) => fs.existsSync('/proc/net/' + n))) for (const l of fs.readFileSync('/proc/net/' + f, 'utf8').split('\n')) {
    const c = l.trim().split(/\s+/);
    if (mine.has('socket:[' + c[9] + ']')) out.push(c[2].replace('0100007F', '127.0.0.1'));
  }
  return out;
}
const view = (txs) => txs.map((t) => [t.hash, t.height, t.confirmed, t.failed, t.out ? [t.out.asset, t.out.amount, !!t.out.self] : null, t.in.map((x) => x.asset + x.amount)]);

test('the whole wallet on a private stagenet', { skip, timeout: 1_500_000 }, async (t) => {
  const node = await h.startNode(), front = await h.startFront(node.port);
  const apps = [];
  const start = (o) => { const a = h.startApp(front, o); apps.push(a); return a; };
  t.after(() => { for (const a of apps) a.kill(); front.stop(); node.stop(); });
  const a = start(), b = start();
  const sync = async (x) => { const r = await x.w.sync(); assert.strictEqual(r.unfinished, false, JSON.stringify(r)); return r; };
  const settle = async (x) => { await node.mine(12); await sync(x); };
  let A, B;

  await t.test('create, open, first sync', async () => {
    await node.mine(160);
    A = await a.w.createKeys(); B = await b.w.createKeys();
    assert.strictEqual(A.mnemonic.split(' ').length, 25);
    assert.deepStrictEqual(await a.w.restoreKeys({ phrase: A.mnemonic }), A);
    assert.ok(!fs.readdirSync(a.w.dir).some((n) => n.startsWith('keys-')), 'no key files left');
    for (const [x, K] of [[a, A], [b, B]]) {
      assert.ok(x.w.enrollSendPin({ pin: PIN }).ok);
      const o = await x.open(K.mnemonic, 0, K.address);
      assert.deepStrictEqual([o.address, o.viewKey, o.viewOnly], [K.address, K.viewKey, false]);
      await assert.rejects(x.send('ZPH', B.address, 1), /still being scanned/);
      await sync(x);
      assert.strictEqual(sum(await x.w.getBalances(), 'ZPH'), 0n);
    }
    assert.ok([...a.gateway.status.values()].every((s) => s.secure === 'pinned'), 'through the gateway, TLS with a pinned key');
  });

  await t.test('receive, also at a subaddress', async () => {
    const s = await a.w.createSubaddress({ label: 'one', minCount: 1 });
    assert.strictEqual(s.index, 1);
    a.news.length = 0;
    await node.pay(A.address, 'ZPH', 50n * COIN); await node.pay(s.address, 'ZPH', 7n * COIN);
    await settle(a);
    const bal = await a.w.getBalances();
    assert.deepStrictEqual([sum(bal, 'ZPH'), free(bal, 'ZPH')], [57n * COIN, 57n * COIN]);
    assert.strictEqual(a.news.filter((e) => e.type === 'outputReceived' && !e.quiet).length, 2);
    assert.strictEqual(a.events.filter((e) => e.type === 'balancesChanged' && e.a3 === 'ZPH').pop().a1, String(57n * COIN));
  });

  await t.test('send, history, sweep', async () => {
    a.news.length = 0;
    const p = await a.send('ZPH', B.address, 3n * COIN);
    assert.deepStrictEqual([p.amount, p.count, p.txs.length], [String(3n * COIN), 1, 1]);
    const pend = (await a.w.getTxHistory()).txs.find((x) => x.hash === p.txs[0].hash);
    assert.deepStrictEqual([pend.inPool, pend.confirmed, pend.out.amount], [true, false, p.amount]);
    assert.strictEqual(sum(await a.w.getBalances(), 'ZPH'), 54n * COIN - BigInt(p.fee), 'change is counted at once');
    await settle(a); await sync(b);
    assert.strictEqual(a.news.filter((e) => e.type === 'outputReceived').length, 0, 'change is no payment');
    assert.strictEqual(sum(await a.w.getBalances(), 'ZPH'), 54n * COIN - BigInt(p.fee));
    assert.strictEqual(sum(await b.w.getBalances(), 'ZPH'), 3n * COIN);
    const s = await b.send('ZPH', A.address, 0, { sweep: true });
    assert.strictEqual(BigInt(s.amount) + BigInt(s.fee), 3n * COIN);
    await settle(b); await sync(a);
    assert.strictEqual(sum(await b.w.getBalances(), 'ZPH'), 0n);
    await assert.rejects(b.send('ZPH', A.address, COIN), /insufficient funds/);
    await assert.rejects(a.send('ZPH', 'garbage', COIN));
  });

  await t.test('swap ZPH to ZRS, ZSD and ZYS and back', async () => {
    const third = (await b.w.createKeys()).address;
    while (await node.height() < 700) await node.mine(20);
    let zrs;
    for (let i = 0; !zrs; i++) {
      await sync(a);
      try { zrs = await a.send('ZPH', A.address, 10n * COIN, { dst: 'ZRS' }); } catch (e) { if (i > 80) throw e; await node.mine(1); }
    }
    assert.ok(BigInt(zrs.minted) > 0n);
    assert.strictEqual(sum(await a.w.getBalances(), 'ZRS'), BigInt(zrs.minted), 'on its way, already counted');
    for (const s of ['ZRS', 'ZSD', 'ZYS']) await node.pay(third, s, COIN / 10n);
    await settle(a);
    assert.strictEqual(free(await a.w.getBalances(), 'ZRS'), BigInt(zrs.minted));
    for (const [from, to, amount] of [['ZPH', 'ZSD', 4n * COIN], ['ZSD', 'ZYS', COIN], ['ZYS', 'ZSD', COIN / 5n], ['ZSD', 'ZPH', COIN / 2n]]) {
      const before = await a.w.getBalances();
      const p = await a.send(from, A.address, amount, { dst: to });
      await settle(a);
      const after = await a.w.getBalances();
      assert.strictEqual(sum(before, from) - sum(after, from), amount + BigInt(p.fee), from + ' to ' + to);
      assert.strictEqual(sum(after, to) - sum(before, to), BigInt(p.minted), from + ' to ' + to);
      const row = (await a.w.getTxHistory()).txs.find((x) => x.hash === p.txs[0].hash && x.out);
      assert.deepStrictEqual([row.out.asset, row.in[0].asset, row.in[0].amount], [from, to, p.minted]);
    }
    const sub = (await a.w.createSubaddress({ label: '' })).address;
    for (const to of [sub, B.address]) {
      const before = sum(await a.w.getBalances(), 'ZSD'), p = await a.send('ZPH', to, COIN, { dst: 'ZSD' });
      await settle(a);
      assert.strictEqual(sum(await a.w.getBalances(), 'ZSD') - before, to === sub ? BigInt(p.minted) : 0n);
    }
    const r = await a.w.getReserveInfo();
    assert.ok(Number(r.reserveRatio) > 1 && r.hfVersion === 11, JSON.stringify(r));
  });

  await t.test('combine: a node that refuses big batches gets smaller ones, big coins stay', async () => {
    for (let i = 0; i < 12; i++) await node.pay(B.address, 'ZPH', COIN + BigInt(i));
    await settle(b);
    const before = sum(await b.w.getBalances(), 'ZPH');
    let tries = 0;
    front.hook = (p) => (/send_?raw_?transaction/.test(p) && ++tries <= 2
      ? { body: Buffer.from(JSON.stringify({ status: 'Failed', reason: 'tx sanity check failed', sanity_check_failed: true, not_relayed: false })) } : null);
    const { review, end } = await b.combine('ZPH');
    front.hook = null;
    assert.strictEqual(review.inputs, 12);
    assert.deepStrictEqual([end.state, end.joined, end.refusals, end.sent], ['done', 12, 2, 4], JSON.stringify(end) + b.logs.slice(-9).join('\n'));
    assert.strictEqual(sum(await b.w.getBalances(), 'ZPH'), before - BigInt(end.fees), 'combined coins stay in the total');
    await settle(b);
    const bal = await b.w.getBalances();
    assert.deepStrictEqual([sum(bal, 'ZPH'), free(bal, 'ZPH')], [before - BigInt(end.fees), before - BigInt(end.fees)]);
    const rows = (await b.w.getTxHistory()).txs.filter((x) => end.hashes.includes(x.hash) && x.out);
    assert.ok(rows.length === 4 && rows.every((x) => x.out.self && !x.failed), JSON.stringify(rows));
    assert.strictEqual((await b.w.getTxHistory()).txs.filter((x) => x.failed).length, 2, 'refused ones are listed as failed');
  });

  await t.test('combine: a lost answer ends as unsure and is not sent again', async () => {
    for (let i = 0; i < 4; i++) await node.pay(B.address, 'ZPH', COIN);
    await settle(b);
    const before = sum(await b.w.getBalances(), 'ZPH');
    let relays = 0;
    front.hook = async (p, _b, forward) => { if (!/send_?raw_?transaction/.test(p)) return null; relays++; await forward(); return 'drop'; };
    const { review, end } = await b.combine('ZPH');
    front.hook = null;
    assert.deepStrictEqual([end.state, relays], ['unsure', 1], JSON.stringify(end));
    await settle(b);
    assert.strictEqual(sum(await b.w.getBalances(), 'ZPH'), before - BigInt(review.fee), 'it was out');
  });

  await t.test('combine: 300 small coins in batches, with a lock and unlock while the first one is made, the three biggest stay', async () => {
    const c = start(), C = await c.w.createKeys();
    assert.ok(c.w.enrollSendPin({ pin: PIN }).ok);
    for (let i = 0; i < 3; i++) await node.rpc('generateblocks', { amount_of_blocks: 100, wallet_address: C.address });
    for (let i = 1; i <= 5; i++) await node.pay(C.address, 'ZPH', BigInt(90 + i) * COIN);
    await node.mine(80);
    await c.open(C.mnemonic, 0, C.address);
    await sync(c);
    const coins = async () => (await c.w._call('coins', { asset: 'ZPH' })).amounts.map(BigInt);
    const had = await coins(), before = sum(await c.w.getBalances(), 'ZPH'), from = Date.now();
    let ready;
    const { review, end } = await c.combine('ZPH', async () => {
      while (!c.w.combine.run) await h.sleep(1);
      await c.w.lock();
      assert.strictEqual(c.w.combine.run.current, null, 'locked while the first batch was being made');
      assert.ok((await c.w.unlock({ pin: PIN })).ok);
      assert.strictEqual((await c.open('', 0, C.address)).address, C.address);
      ready = Date.now() - from;
    });
    const steps = c.events.filter((e) => e.type === 'combine' && e.at).map((e) => e.at);
    t.diagnostic('combine: ready after ' + ready + ' ms, batches took ' + steps.slice(1, -1).map((x, i) => x - steps[i]).join(', ') + ' ms, fees ' + end.fees);
    assert.deepStrictEqual([had.length, review.inputs, review.coins, review.batches], [305, 20, 302, 4]);
    assert.deepStrictEqual([end.state, end.sent, end.joined, end.unsure, end.refusals], ['done', 4, 302, 0, 0], JSON.stringify(end) + c.logs.slice(-9).join('\n'));
    assert.deepStrictEqual(Object.values(end.parts), [20, 120, 120, 42]);
    assert.deepStrictEqual(await coins(), had.slice(0, 3), 'only the three biggest are left as they were');
    await settle(c);
    const bal = await c.w.getBalances();
    assert.deepStrictEqual([sum(bal, 'ZPH'), free(bal, 'ZPH')], [before - BigInt(end.fees), before - BigInt(end.fees)]);
    assert.strictEqual((await coins()).length, 3 + 3 * 2 + 1, 'each batch gives one coin and its change, the last one a single coin');
    await c.quit();
  });

  await t.test('a send with a lost answer is uncertain, and settles by itself', async () => {
    front.hook = async (p, _b, forward) => { if (!/send_?raw_?transaction/.test(p)) return null; await forward(); return 'drop'; };
    await assert.rejects(a.send('ZPH', B.address, COIN), (e) => /^Broadcast status uncertain: .*[0-9a-f]{64}/.test(e.message) && e.code === 16);
    front.hook = null;
    await settle(a); await sync(b);
    assert.ok((await a.w.getTxHistory()).txs.filter((x) => x.out).every((x) => x.confirmed));
  });

  await t.test('a node that hangs up during a sync is tried again', async () => {
    await node.mine(3);
    let n = 0;
    front.hook = (p) => (/blocks/.test(p) && n++ < 1 ? 'drop' : null);
    a.w.retryMs = 10;
    await sync(a);
    front.hook = null;
    assert.ok(n >= 1);
  });

  let balA, histA;
  await t.test('rescan, reopen, and a second copy restored from the seed agree', async () => {
    balA = await a.w.getBalances(); histA = view((await a.w.getTxHistory()).txs);
    a.w.resetMs = 300;
    front.hook = async (p) => { if (/blocks/.test(p)) await h.sleep(900); };
    const r = await a.w.rescanWallet({ height: 200 });
    front.hook = null;
    assert.ok(r.height >= 200 && r.height < await node.height(), 'stopped after the reset: ' + r.height);
    assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
    await assert.rejects(a.send('ZPH', B.address, COIN), /still being scanned/);
    await sync(a);
    assert.deepStrictEqual(await a.w.getBalances(), balA);
    assert.deepStrictEqual(view((await a.w.getTxHistory()).txs), histA);
    await a.quit();
    const a2 = start({ dir: a.dir });
    assert.strictEqual((await a2.w.unlock({ pin: '111222' })).ok, false);
    await assert.rejects(a2.open(A.mnemonic, 0, A.address), /locked/);
    assert.ok((await a2.w.unlock({ pin: PIN })).ok);
    await a2.open('', 0, A.address);
    assert.deepStrictEqual(await a2.w.getBalances(), balA, 'without a sync');
    const c = start();
    assert.ok(c.w.enrollSendPin({ pin: PIN }).ok);
    await c.open(A.mnemonic, 0, A.address, { subaddresses: 2 });
    await sync(c);
    assert.deepStrictEqual(await c.w.getBalances(), balA);
    const seen = (v) => v.filter((x) => !x[3]).map((x) => JSON.stringify(x)).sort();
    assert.deepStrictEqual(seen(view((await c.w.getTxHistory()).txs)), seen(histA));
    Object.assign(a, a2);
  });

  await t.test('a second instance on the same files is refused and harms nothing', async () => {
    const x = start({ dir: a.dir });
    assert.ok((await x.w.unlock({ pin: PIN })).ok);
    await assert.rejects(x.open(A.mnemonic, 0, A.address), /wallet file/);
    assert.ok(x.w.hasWallet && !fs.existsSync(x.w.walletFile + '.old'));
    await sync(a);
    assert.deepStrictEqual(await a.w.getBalances(), balA);
    await x.quit();
  });

  await t.test('a killed engine and a damaged file both recover', async () => {
    const pid = a.engine.proc.pid;
    process.kill(pid, 'SIGKILL');
    await assert.rejects(a.w.getBalances(), /stopped|No wallet/);
    await a.open(A.mnemonic, 0, A.address);
    assert.deepStrictEqual(await a.w.getBalances(), balA);
    await a.w.closeWallet();
    fs.writeFileSync(a.w.walletFile, 'broken');
    await assert.rejects(a.open('', 0, A.address), /seed phrase|PIN/);
    await a.open(A.mnemonic, 0, A.address, { subaddresses: 2 });
    assert.deepStrictEqual(await a.w.getBalances(), { scanning: true });
    await sync(a);
    assert.deepStrictEqual(await a.w.getBalances(), balA);
  });

  await t.test('All traffic over Tor: the engine only talks to the local gateway, and the gateway only to Tor', async () => {
    const asked = [];
    const socks = net.createServer((s) => {
      s.once('data', () => { s.write(Buffer.from([5, 0])); s.once('data', (d) => {
        asked.push(d.subarray(5, 5 + d[4]).toString());
        const u = net.connect(front.port, '127.0.0.1', () => { s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); s.pipe(u).pipe(s); });
        u.on('error', () => s.destroy()); s.on('error', () => u.destroy());
      }); });
    });
    await new Promise((r) => socks.listen(0, '127.0.0.1', r));
    const { Tor } = require('../../src/core/tor');
    const tor = new Tor({ binary: null, dataDir: h.tmp() });
    tor.ready = async () => { if (!tor.up) throw new Error('Tor is not running'); };
    const x = start({ tor, mode: 'all' });
    assert.ok(x.w.enrollSendPin({ pin: PIN }).ok);
    await x.open(B.mnemonic, 0, B.address);
    x.w.retryMs = 5;
    await assert.rejects(x.w.sync());
    assert.strictEqual(asked.length, 0, 'Tor is down: nothing goes out');
    tor.up = true; tor.socksPort = socks.address().port;
    let seen = 0, bad = '';
    const watch = setInterval(async () => {
      for (const peer of await peers(x.engine.proc.pid)) { seen++; if (!peer.startsWith('127.0.0.1:')) bad = peer; }
    }, 20);
    await sync(x);
    clearInterval(watch);
    assert.strictEqual(bad, '');
    assert.ok(seen > 0 && asked.length > 0 && asked.every((n) => n === 'nodes.hashvault.pro'), 'names are resolved by Tor: ' + asked);
    assert.deepStrictEqual(await x.w.getBalances(), await b.w.getBalances());
    socks.close();
  });

  await t.test('a node shorter than the start block never ends the scan, and a rescan has to reach the old height', async () => {
    const x = start(), K = await x.w.createKeys(), tip = await node.height();
    assert.ok(x.w.enrollSendPin({ pin: PIN }).ok);
    await x.open(K.mnemonic, tip + 30, K.address);
    const r = await x.w.sync();
    assert.deepStrictEqual([r.unfinished, r.daemonSynced, r.height], [true, false, tip]);
    await assert.rejects(x.send('ZPH', B.address, COIN), /still being scanned/);
    await node.mine(40);
    await node.pay(K.address, 'ZPH', COIN);
    await node.mine(12);
    const was = (await sync(x)).height;
    assert.strictEqual(sum(await x.w.getBalances(), 'ZPH'), COIN);
    await x.w.rescanWallet({ height: tip });
    assert.strictEqual(x.w.scan.from, was);
    await sync(x);
    assert.strictEqual(sum(await x.w.getBalances(), 'ZPH'), COIN);
    await x.quit();
  });

  await t.test('deleting the wallet leaves no file', async () => {
    await a.w.wipe();
    assert.deepStrictEqual(fs.readdirSync(a.w.dir), []);
    assert.ok(!path.relative(fs.realpathSync(a.dir), a.w.dir).startsWith('..'));
  });
});
