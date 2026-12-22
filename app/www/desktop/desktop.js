(function () {
  'use strict';
  var D = window.AeolusDesktop || {};
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, attrs, html) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) { if (k === 'class') e.className = attrs[k]; else e.setAttribute(k, attrs[k]); }
    if (html != null) e.innerHTML = html;
    return e;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var ICON = {
    wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 7H5a2 2 0 0 1 0-4h13v4"/><path d="M3 5v14a2 2 0 0 0 2 2h15V7"/><circle cx="16" cy="14" r="1.5"/></svg>',
    swap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
    chain: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M10 6.5h4a3 3 0 0 1 3 3V14"/><path d="M7 10v4a3 3 0 0 0 3 3h4"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
    recv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>',
    hist: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    lock: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    finger: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 11c0 3.5-1 6.5-3 9"/><path d="M8.5 6.5A6 6 0 0 1 18 11c0 1.5-.1 3-.4 4.4"/><path d="M6 9.5A6 6 0 0 0 6 11c0 2-.5 3.8-1.4 5.3"/><path d="M15 11c0 3-.6 6-1.8 8.4"/><path d="M9 11a3 3 0 0 1 6 0"/><path d="M4.2 7.5A9 9 0 0 1 20.8 9"/></svg>',
  };

  function chrome() {
    var a = el('div', { id: 'dsk-aurora' }, '<i></i><i></i><i></i><i></i>');
    document.body.insertBefore(a, document.body.firstChild);
    var bar = el('div', { id: 'dsk-bar' },
      '<div class="sp"></div>' +
      '<div class="chip" id="dsk-chip-tor" title="Tor"><b></b>Tor off</div>' +
      '<div class="wb"><button id="dsk-min" title="Minimize">&#8211;</button><button id="dsk-max" title="Full screen">&#9633;</button><button class="x" id="dsk-x" title="Close">&#10005;</button></div>');
    document.body.appendChild(bar);
    $('dsk-min').addEventListener('click', function () { D.minimize && D.minimize(); });
    $('dsk-max').addEventListener('click', function () { D.maximize && D.maximize(); });
    D.on && D.on('win-state', function (st) { var b = $('dsk-max'); if (b) { b.innerHTML = st === 'full' ? '&#10697;' : '&#9633;'; b.title = st === 'full' ? 'Exit full screen (Esc)' : 'Full screen'; } });
    $('dsk-x').addEventListener('click', function () { D.close && D.close(); });
    bar.addEventListener('dblclick', function (e) { if (e.target === bar || e.target.classList.contains('sp')) D.maximize && D.maximize(); });

    document.body.appendChild(el('div', { id: 'dsk-cover' }, 'Aeolus Wallet'));
    D.on && D.on('privacy', function (on) { $('dsk-cover').classList.toggle('on', !!on); });

    var bio = el('div', { id: 'dsk-bio' }, '<div class="b"><div class="ring">' + ICON.finger + '</div>' +
      '<div style="font-size:17px;font-weight:700" id="dsk-bio-t">Touch the fingerprint reader</div>' +
      '<div style="font-size:12.5px;color:var(--muted);margin-top:6px">Verified by your system\u2019s fingerprint service</div>' +
      '<button id="dsk-bio-c">Use PIN instead</button></div>');
    document.body.appendChild(bio);
    $('dsk-bio-c').addEventListener('click', function () { D.cancelBiometric && D.cancelBiometric(); bio.classList.remove('on'); });
    D.on && D.on('bio-prompt', function (s) {
      bio.classList.toggle('on', !!(s && s.open));
      if (s && s.open) $('dsk-bio-t').textContent = s.send ? 'Touch the reader to confirm' : 'Touch the reader to unlock';
    });
  }

  var TABS = [
    { id: 'wallet', label: 'Wallet', icon: 'wallet', pages: ['page-home', 'page-history'], go: function () { navTo('home'); } },
    { id: 'swap', label: 'Swap', icon: 'swap', pages: ['page-swap'], go: function () { navTo('swap'); } },
    { id: 'chain', label: 'Network', icon: 'chain', pages: ['page-chain'], go: function () { openChain(); } },
    { id: 'settings', label: 'Settings', icon: 'settings', pages: ['page-settings', 'page-node', 'page-chg-pin', 'page-seed-pin'], go: function () { navTo('settings'); } },
  ];
  var APP_PAGES = {};
  TABS.forEach(function (t) { t.pages.forEach(function (p) { APP_PAGES[p] = t.id; }); });

  function sidebar() {
    var s = el('aside', { id: 'dsk-side' });
    s.innerHTML = '<div class="brand"><img src="aeolus_logo.png" alt=""><div><div class="n">Aeolus Wallet</div><div class="s">v1.0</div></div></div>' +
      '<nav>' + TABS.map(function (t) { return '<button class="it" data-tab="' + t.id + '">' + ICON[t.icon] + '<span>' + t.label + '</span></button>'; }).join('') + '</nav>' +
      '<div class="grow"></div>' +
      '<div class="stat"><div class="r"><span><span class="dot" id="dsk-s-dot"></span>Node</span><span class="v" id="dsk-s-node">—</span></div>' +
      '<div class="r"><span>Height</span><span class="v" id="dsk-s-h">—</span></div></div>' +
      '<button class="lock" id="dsk-lock">' + ICON.lock + 'Lock wallet</button>';
    document.body.appendChild(s);
    s.querySelectorAll('.it').forEach(function (b) {
      b.addEventListener('click', function () {
        var t = TABS.filter(function (x) { return x.id === b.getAttribute('data-tab'); })[0];
        document.querySelectorAll('.so.open').forEach(function (x) { closeSheet(x.id); });
        try { t.go(); } catch (e) { console.warn(e); }
      });
    });
    $('dsk-lock').addEventListener('click', function () { try { lockWallet(); } catch (e) {} });
  }

  function visiblePage() {
    var ps = document.querySelectorAll('.page');
    for (var i = 0; i < ps.length; i++) if (!ps[i].classList.contains('hidden')) return ps[i].id;
    return '';
  }

  var _lastPage = null;
  function syncChrome() {
    var p = visiblePage(), moved = p !== _lastPage;
    _lastPage = p;
    var tab = APP_PAGES[p];
    var unlocked = !!tab && !(typeof _locked !== 'undefined' && _locked);
    document.body.classList.toggle('dsk-nav', unlocked);
    document.querySelectorAll('#dsk-side .it').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === tab); });
    passUi(moved);
    reportLock();
  }

  function walletActions() {
    var head = $('tot-card');
    if (!head || $('dsk-actions')) return;
    var a = el('div', { id: 'dsk-actions' },
      '<button id="dsk-a-send">' + ICON.send + 'Send</button><button id="dsk-a-recv">' + ICON.recv + 'Receive</button><button id="dsk-a-hist">' + ICON.hist + 'History</button>');
    head.parentNode.insertBefore(a, head.nextSibling);
    $('dsk-a-send').addEventListener('click', function () { try { openSend(); } catch (e) {} });
    $('dsk-a-recv').addEventListener('click', function () { try { openRecv(); } catch (e) {} });
    $('dsk-a-hist').addEventListener('click', function () { try { renderAllTxs(); } catch (e) {} wpShow('hist'); });
    wpInit();
  }

  var WP = null;
  function abDefault() {
    // The built-in contact can't be removed: put it back on every save, and hide its delete button.
    var oL = window.abLoad, oS = window.abStore, oRn = window.abRender;
    var TIP = { n: 'Tip Developer', a: 'ZEPHYR3E2UhHa4tqXWs3DBHpRbQBDrX8p4eK6F3R4iozWH4zBJeG2LicLtejgizbMW3tMvemM3X6iFTnsE61mSFrFnttJDVM5uR5D' };
    // Earlier versions saved their built-in contacts with the user's own.
    var RETIRED = /^ZEPHYR(2GA22RuEDYd9PeNZb2jQ|38oDGYLyrSoYdbCKQnZk)/;
    var fix = function (l) {
      var own = (l || []).filter(function (c) { return c.a !== TIP.a && !RETIRED.test(c.a); });
      return [{ n: TIP.n, a: TIP.a }].concat(own);
    };
    if (oL) window.abLoad = function () { return fix(oL.apply(this, arguments)); };
    if (oS) window.abStore = function (l) { return oS.call(this, fix(l)); };
    if (oRn) window.abRender = function () {
      var r = oRn.apply(this, arguments);
      var d = document.querySelector('#ab-list .ab-del[data-i="0"]'); if (d) d.remove();
      return r;
    };
  }
  // Show the onion node as "aeolus.onion" everywhere, never the long address.
  function onionName() {
    var RE = /(https?:\/\/)?aeolusapp73rry66dbykwbigrkxtreexlqckguc3n5ityz2znnrrlqyd\.onion(:17767)?/g, RE2 = /Aeolus\.Onion/g;
    var fix = function (root) {
      var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), n;
      while ((n = w.nextNode())) { var t = n.nodeValue; if (t.indexOf('aeolusapp73') >= 0 || t.indexOf('Aeolus.Onion') >= 0) n.nodeValue = t.replace(RE, 'aeolus.onion').replace(RE2, 'aeolus.onion'); }
    };
    fix(document.body);
    new MutationObserver(function (ms) { ms.forEach(function (m) { if (m.type === 'characterData') { if (m.target.parentNode) fix(m.target.parentNode); } else m.addedNodes.forEach(function (x) { fix(x.nodeType === 3 ? x.parentNode || document.body : x); }); }); })
      .observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  function wpInit() {
    abDefault();
    if (typeof window.setSyncBlocks === 'function' && !window.setSyncBlocks._dsk) {
      var _ssb = window.setSyncBlocks;
      window.setSyncBlocks = function (cur, tip) {
        _ssb.apply(this, arguments);
        var c = Number(cur) || 0, t = Number(tip) || window._dskTip || 0;
        window._dskSyncing = t > 0 && c > 0 && c < t - 1;
        var h = document.getElementById('dsk-s-h');
        if (h) h.textContent = window._dskSyncing ? (c.toLocaleString() + ' / ' + t.toLocaleString()) : (t || c).toLocaleString();
      };
      window.setSyncBlocks._dsk = true;
    }
    try { var oT = window.toast; if (oT) window.toast = function (m) { if (/press and hold/i.test(String(m))) return; return oT.apply(this, arguments); }; } catch (e) {}
    setInterval(function () {
      if (!document.body.classList.contains('dsk-nav')) return;
      var fresh = window._dskChainAt && Date.now() - window._dskChainAt < 45000;
      if (!fresh) { try { loadChainMin(); } catch (e) {} }
      var dot = $('netdot');
      if (dot && /nerr/.test(dot.className) && typeof refreshSync === 'function' && !window._dskKick) {
        window._dskKick = true; setTimeout(function () { window._dskKick = false; }, 60000);
        try { refreshSync('watchdog'); } catch (e) {}
      }
    }, 15000);
    try {
      window._torNoteShown = true;
      var oSel = window.selectAndSaveNode;
      if (oSel) window.selectAndSaveNode = async function (url) {
        try { if (/\.onion/i.test(String(url)) && D.info && D.setTorMode) { var ti = await D.info(); if (ti.torMode === 'off') await D.setTorMode('onion'); } } catch (e) {}
        return oSel.apply(this, arguments);
      };
    } catch (e) {}
    try { var tb = $('total-bal'); if (tb) tb.removeAttribute('title'); } catch (e) {}
    try { onionName(); } catch (e) {}
    if (WP || !$('dsk-actions')) return;
    var host = el('div', { id: 'dsk-wpanel' });
    $('dsk-actions').parentNode.insertBefore(host, $('dsk-actions').nextSibling);
    var back = el('button', { id: 'dsk-a-back' }, '\u2715 Back to assets');
    $('dsk-actions').appendChild(back);
    back.addEventListener('click', wpHide);
    var send = document.querySelector('#sh-send .sh'), recv = document.querySelector('#sh-recv .sh'), hist = $('page-history');
    WP = { send: el('div', { class: 'wp', 'data-wp': 'send' }), recv: el('div', { class: 'wp', 'data-wp': 'recv' }), hist: el('div', { class: 'wp', 'data-wp': 'hist' }) };
    if (send) WP.send.appendChild(send);
    if (recv) {
      WP.recv.appendChild(recv);
      var list = $('addr-list');
      if (list) { var wrap = el('div', { id: 'dsk-subs' }, '<div class="fl">Your addresses</div>'); wrap.appendChild(list); recv.appendChild(wrap); }
    }
    if (hist) { hist.classList.remove('hidden', 'page'); WP.hist.appendChild(hist); }
    host.appendChild(WP.send); host.appendChild(WP.recv); host.appendChild(WP.hist);
    var oS = window.openSend, oR = window.openRecv, oC = window.closeSheet, oN = window.newSubaddress, oA = window.openAddrList, oRR = window.renderRecv;
    window.openSend = function () { oS.apply(this, arguments); wpShow('send'); };
    window.openRecv = function () { oR.apply(this, arguments); wpShow('recv'); subs(); };
    window.openAddrList = function () { oA.apply(this, arguments); oC('sh-addrs'); };
    if (oRR) window.renderRecv = function () { var r = oRR.apply(this, arguments); setTimeout(subs, 0); return r; };
    if (oN) window.newSubaddress = async function () { var r = await oN.apply(this, arguments); subs(); return r; };
    window.closeSheet = function (id) { oC.apply(this, arguments); if ((id === 'sh-send' || id === 'sh-recv') && WP.cur === id.slice(3)) wpHide(); };
    function subs() { try { oA(); oC('sh-addrs'); } catch (e) {} }
    var oNav = window.navTo; WP.nav = oNav;
    window.navTo = function (t) {
      if (t === 'history') { oNav('home'); try { renderAllTxs(); } catch (e) {} wpShow('hist'); return; }
      if (t !== 'home') wpHide();
      return oNav.apply(this, arguments);
    };
  }
  function wpShow(k) {
    if (!WP) return;
    if (WP.nav && !$('page-home').offsetParent) try { WP.nav('home'); } catch (e) {}
    WP.cur = k;
    document.body.classList.add('dsk-wp');
    Object.keys(WP).forEach(function (n) { if (WP[n].nodeType) WP[n].classList.toggle('on', n === k); });
    ['dsk-a-send', 'dsk-a-recv', 'dsk-a-hist'].forEach(function (id, i) { $(id).classList.toggle('on', ['send', 'recv', 'hist'][i] === k); });
  }
  function wpHide() {
    if (!WP) return; WP.cur = null;
    document.body.classList.remove('dsk-wp');
    ['dsk-a-send', 'dsk-a-recv', 'dsk-a-hist'].forEach(function (id) { $(id).classList.remove('on'); });
  }

  function chainPage() {
    var app = $('app');
    var p = el('div', { class: 'page hidden', id: 'page-chain' });
    p.innerHTML = '<div class="ph"><div><h2>Network</h2><div style="font-size:12.5px;color:var(--muted);margin-top:4px" id="ch-sub">Zephyr mainnet</div></div>' +
      '<button class="pill" id="ch-refresh">Refresh</button></div>' +
      '<div class="scroll" style="padding-bottom:28px">' +
      '<div class="dsk-err" id="ch-err"></div>' +
      '<div class="dsk-grid">' +
      tile('hero', 'Block height', 'ch-height', 'ch-height-u') +
      tile('', 'Network hashrate', 'ch-hash', 'ch-hash-u') +
      tile('', 'Difficulty', 'ch-diff', 'ch-diff-u') +
      tile('', 'Mempool', 'ch-pool', 'ch-pool-u') +
      tile('', 'Last block', 'ch-age', 'ch-age-u') +
      tile('', 'Block reward', 'ch-reward', 'ch-reward-u') +
      tile('', 'Peers', 'ch-peers', 'ch-peers-u') +
      tile('', 'Node version', 'ch-ver', 'ch-ver-u') +
      '</div>' +
      '<div class="dsk-sec">Djed reserve</div>' +
      '<div class="dsk-grid">' + tile('hero', 'Reserve ratio', 'ch-rr', 'ch-rr-u', '<div class="dsk-bar"><i id="ch-rr-bar" style="width:0"></i></div>') +
      tile('', 'ZSD in circulation', 'ch-zsd', 'ch-zsd-u') + tile('', 'ZRS in circulation', 'ch-zrs', 'ch-zrs-u') + '</div>' +
      '<div class="dsk-sec">Oracle prices (USD)</div>' +
      '<div class="dsk-grid">' + tile('', 'ZPH', 'ch-p-zph', '') + tile('', 'ZSD', 'ch-p-zsd', '') + tile('', 'ZRS', 'ch-p-zrs', '') + tile('', 'ZYS', 'ch-p-zys', '') + '</div>' +
      '<div class="dsk-sec">Latest blocks</div>' +
      '<div class="dsk-blocks card" style="padding:0" id="ch-blocks"><div class="row h"><span>Height</span><span>Hash</span><span>Txs</span><span>Age</span></div></div>' +
      '</div>';
    app.appendChild(p);
    $('ch-refresh').addEventListener('click', loadChain);
  }
  function tile(cls, k, id, uid, extra) {
    return '<div class="dsk-tile ' + cls + '"><div class="k">' + k + '</div><div class="v" id="' + id + '">—</div>' +
      (uid ? '<div class="u" id="' + uid + '"></div>' : '') + (extra || '') + '</div>';
  }
  function set(id, v) { var e = $(id); if (e) e.textContent = v; }
  function fmtN(n) { return Number(n || 0).toLocaleString(); }
  function fmtHash(h) {
    var u = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s'], i = 0;
    while (h >= 1000 && i < u.length - 1) { h /= 1000; i++; }
    return h.toFixed(2) + ' ' + u[i];
  }
  function ago(ts) {
    var s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's ago';
    return Math.floor(s / 3600) + 'h ' + Math.floor(s % 3600 / 60) + 'm ago';
  }
  function nodeUrl() {
    try { return fixNodeUrl(W.nodeUrl || BUILTIN_NODES[0].url); } catch (e) { return 'https://node.lateo.dev:443'; }
  }
  async function rpc(method, params) {
    var r = await nativePost(nodeUrl() + '/json_rpc', { jsonrpc: '2.0', id: '0', method: method, params: params || {} });
    if (!r || !r.result) throw new Error((r && r.error && r.error.message) || 'No answer from node');
    return r.result;
  }
  function openChain() {
    goPage('page-chain');
    syncChrome();
    loadChain();
  }
  var _chainBusy = false;
  async function loadChain() {
    if (_chainBusy) return;
    _chainBusy = true;
    var err = $('ch-err');
    err.style.display = 'none';
    try {
      var info = await rpc('get_info');
      set('ch-height', fmtN(info.height - 1));
      set('ch-height-u', 'Synced ' + (info.synchronized ? 'yes' : 'no') + ' \u00b7 ' + (info.nettype || 'mainnet'));
      var target = info.target || 120;
      set('ch-hash', fmtHash(info.difficulty / target));
      set('ch-hash-u', 'Block time ' + target + 's');
      set('ch-diff', fmtN(info.difficulty));
      set('ch-diff-u', 'Cumulative ' + (Number(info.cumulative_difficulty || 0) / 1e12).toFixed(2) + 'T');
      set('ch-pool', fmtN(info.tx_pool_size));
      set('ch-pool-u', 'transactions waiting');
      set('ch-peers', fmtN((info.incoming_connections_count || 0) + (info.outgoing_connections_count || 0)));
      set('ch-peers-u', (info.outgoing_connections_count || 0) + ' out \u00b7 ' + (info.incoming_connections_count || 0) + ' in');
      set('ch-ver', info.version || '—');
      set('ch-ver-u', 'Database ' + ((info.database_size || 0) / 1e9).toFixed(1) + ' GB');
      set('ch-sub', 'Zephyr mainnet \u00b7 via ' + new URL(nodeUrl()).hostname);
      window._dskTip = info.height - 1; if (!window._dskSyncing) set('dsk-s-h', fmtN(info.height - 1)); window._dskChainAt = Date.now();

      var hdr = (await rpc('get_last_block_header')).block_header;
      set('ch-age', ago(hdr.timestamp));
      set('ch-age-u', 'Block ' + fmtN(hdr.height));
      set('ch-reward', (hdr.reward / 1e12).toFixed(4));
      set('ch-reward-u', 'ZPH to the miner');
      var pr = hdr.pricing_record || {};
      if (pr.spot) {
        var spot = pr.spot / 1e12;
        set('ch-p-zph', '$' + spot.toFixed(4));
        set('ch-p-zsd', '$' + (pr.stable / 1e12 * spot).toFixed(4));
        set('ch-p-zrs', '$' + (pr.reserve / 1e12 * spot).toFixed(4));
        set('ch-p-zys', '$' + ((pr.yield_price || 0) / 1e12 * (pr.stable / 1e12) * spot).toFixed(4));
      }

      var from = Math.max(0, hdr.height - 9);
      var rng = await rpc('get_block_headers_range', { start_height: from, end_height: hdr.height });
      var rows = (rng.headers || []).slice().reverse().map(function (b) {
        return '<div class="row"><span>' + fmtN(b.height) + '</span><span class="hash">' + esc(b.hash) + '</span><span>' + fmtN(b.num_txes) + '</span><span>' + ago(b.timestamp) + '</span></div>';
      }).join('');
      $('ch-blocks').innerHTML = '<div class="row h"><span>Height</span><span>Hash</span><span>Txs</span><span>Age</span></div>' + rows;

      try {
        var ri = await rpc('get_reserve_info');
        var rr = Number(ri.reserve_ratio || 0);
        set('ch-rr', (rr * 100).toFixed(0) + '%');
        set('ch-rr-u', 'Moving average ' + (Number(ri.reserve_ratio_ma || 0) * 100).toFixed(0) + '% \u00b7 healthy above 400%');
        $('ch-rr-bar').style.width = Math.min(100, rr / 8 * 100) + '%';
        set('ch-zsd', fmtN(Math.round(Number(ri.num_stables || 0) / 1e12)));
        set('ch-zrs', fmtN(Math.round(Number(ri.num_reserves || 0) / 1e12)));
      } catch (_) {}
    } catch (e) {
      err.textContent = 'Could not reach the node: ' + (e && e.message || e);
      err.style.display = 'block';
    } finally {
      _chainBusy = false;
    }
  }

  // The page acts when the buffer reaches _pinLen(), so a passphrase sets that length and is fed in the same way.
  var PASS = 'pass', passLen = 0;
  function passValid(v) { return typeof v === 'string' && v.length >= 6 && v.length <= 128 && /[A-Za-z\u00C0-\uFFFF]/.test(v) && !/[\u0000-\u001F\u007F]/.test(v); }
  function passWeak(v) {
    if (!passValid(v)) return true;
    var l = v.toLowerCase();
    if (/^(.{1,3})\1+$/.test(l)) return true;
    // Same rule as core/pinrule.js, or the main process refuses what this page accepted.
    return ['password', 'passwort', 'qwerty', 'qwertz', 'azerty', 'letmein', 'aeolus', 'zephyr', 'abcdef', 'abc123'].some(function (w) { return l.indexOf(w) === 0 && l.length < w.length + 3; });
  }
  function patchPinFlows() {
    var o = { pinMode: _pinMode, modeLen: _modeLen, weak: isWeakPin, setSetup: setSetupMode, cpMode: cpMode, finish: finishPinSetup, cpApply: cpApply, cpOpen: cpOpen };
    var st = setText;
    setText = function (id, v) {
      var pass = /^(pintitle|pinsub)$/.test(id) ? _setupMode === PASS
        : id === 'chg-label' ? (_cpPhase === 0 ? _pinMode() : _cpNewMode) === PASS
        : /^(pinlabel|seed-pin-label)$/.test(id) && _pinMode() === PASS;
      return st(id, pass ? String(v).replace(/^PIN/, 'Passphrase').replace(/PIN/g, id === 'pintitle' ? 'Passphrase' : 'passphrase') : v);
    };
    _pinMode = function () { return localStorage.getItem('zw_pin_mode') === PASS ? PASS : o.pinMode(); };
    _pinLen = function () { var m = _pinMode(); return m === PASS ? passLen : (m === 'pin8' ? 8 : 6); };
    _modeLen = function (m) { return m === PASS ? passLen : o.modeLen(m); };
    _authNoun = function () { return _pinMode() === PASS ? 'passphrase' : 'PIN'; };
    isWeakPin = function (v) {
      var inPass = (_setupMode === PASS && visiblePage() === 'page-setup-pin') || (_cpNewMode === PASS && visiblePage() === 'page-chg-pin');
      return inPass ? passWeak(v) : o.weak(v);
    };
    setSetupMode = function (m) {
      if (m !== PASS) { o.setSetup(m); passUi(); return; }
      _setupMode = PASS; spBuf = ''; spFirst = ''; spPhase = 0;
      document.querySelectorAll('#setup-mode-row .pill').forEach(function (p) { p.classList.toggle('active', p.getAttribute('data-mode') === PASS); });
      setText('pintitle', 'Set Your Passphrase');
      setText('pinsub', 'At least 6 characters with a letter. Longer is stronger.');
      passUi(true);
    };
    finishPinSetup = async function (secret, mode) {
      var r = await o.finish(secret, _setupMode === PASS ? PASS : mode);
      if (W.wallet && W._hasPinSet) setTimeout(maybeOfferBio, 900);
      return r;
    };
    cpMode = function (m) {
      if (m !== PASS) { o.cpMode(m); passUi(); return; }
      _cpNewMode = PASS; _cpBuf = ''; _cpFirst = ''; _cpPhase = 1; _cpBusy = false;
      document.querySelectorAll('#cp-mode-row .pill').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-mode') === PASS); });
      setText('chg-label', 'Enter a new passphrase');
      passUi(true);
    };
    cpOpen = function () {
      o.cpOpen();
      if (_pinMode() === PASS) _cpNewMode = PASS;
      passUi(true);
    };
    cpApply = async function (oldPin, newPin) {
      var wantPass = _cpNewMode === PASS;
      await o.cpApply(oldPin, newPin);
      if (wantPass && W.pin === newPin) {
        localStorage.setItem('zw_pin_mode', PASS);
        try { cpUpdSub(); } catch (e) {}
      }
    };
    var bioShow = _scBioShow;
    _scBioShow = function () {
      // Enter after the PIN must not press the Send button again.
      if (document.activeElement) document.activeElement.blur();
      passUi(true);
      return bioShow.apply(this, arguments);
    };
    var cpSub = cpUpdSub;
    cpUpdSub = function () { if (_pinMode() === PASS) { var e = $('cp-sub'); if (e) e.textContent = 'Passphrase \u00b7 click to change'; } else cpSub(); };

    var alt = function (rowId, toPass, toPin) {
      var r = $(rowId); if (!r || $(rowId + '-alt')) return;
      var a = el('button', { class: 'dsk-alt', id: rowId + '-alt', type: 'button' }, 'Use a passphrase instead');
      r.parentNode.insertBefore(a, r.nextSibling);
      a.addEventListener('click', function () {
        var inPass = rowId === 'setup-mode-row' ? _setupMode === PASS : _cpNewMode === PASS;
        if (inPass) toPin(); else toPass();
      });
    };
    alt('setup-mode-row', function () { setSetupMode(PASS); }, function () { setSetupMode('pin6'); });
    alt('cp-mode-row', function () { cpMode(PASS); }, function () { cpMode('pin6'); });
    var row = $('setup-mode-row');
    if (row && !row.querySelector('[data-mode="pass"]')) {
      var b = el('button', { class: 'pill', 'data-mode': PASS }, 'Passphrase');
      b.addEventListener('click', function () { setSetupMode(PASS); });
      row.appendChild(b);
    }
    var crow = $('cp-mode-row');
    if (crow && !crow.querySelector('[data-mode="pass"]')) {
      var c = el('button', { class: 'pill', 'data-mode': PASS }, 'Passphrase');
      c.addEventListener('click', function () { cpMode(PASS); });
      crow.appendChild(c);
    }
  }

  var PADS = [
    { pad: 'sp-keypad', dots: 'spindots', key: function (c) { sp(c); }, on: function () { return _setupMode === PASS; }, reset: function () { spBuf = ''; } },
    { pad: 'pin-keypad', dots: 'pindots', key: function (c) { pp(c); }, on: function () { return _pinMode() === PASS; }, reset: function () { pinBuf = ''; } },
    { pad: 'seed-keypad', dots: 'seed-pin-dots', key: function (c) { seedPinKey(c); }, on: function () { return _pinMode() === PASS; }, reset: function () { _seedRevealBuf = ''; } },
    { pad: 'chg-keypad', dots: 'chg-dots', key: function (c) { cpKey(c); }, on: function () { return _cpPhase === 0 ? _pinMode() === PASS : _cpNewMode === PASS; }, reset: function () { _cpBuf = ''; } },
    { pad: 'sc-keypad', dots: 'sc-dots', key: function (c) { scKey(c); }, on: function () { return _pinMode() === PASS; }, reset: function () { _scBuf = ''; } },
  ];
  function passBoxes() {
    PADS.forEach(function (P) {
      var pad = $(P.pad);
      if (!pad || $(P.pad + '-pass')) return;
      var box = el('form', { class: 'dsk-pass', id: P.pad + '-pass', autocomplete: 'off' },
        '<input type="password" autocomplete="off" spellcheck="false" maxlength="128" placeholder="Passphrase">' +
        '<button type="submit">Continue</button><div class="hint">6+ characters, at least one letter</div>');
      pad.parentNode.insertBefore(box, pad);
      box.addEventListener('submit', function (e) {
        e.preventDefault();
        var inp = box.querySelector('input'), v = inp.value;
        inp.value = '';
        if (!passValid(v)) { box.querySelector('.hint').textContent = 'Use at least 6 characters including a letter'; return; }
        box.querySelector('.hint').textContent = '6+ characters, at least one letter';
        passLen = v.length;
        P.reset();
        for (var i = 0; i < v.length; i++) P.key(v[i]);
      });
    });
  }
  function passUi(focus) {
    try { var nn = _authNoun(), h = $('m-unlock-hint'); if (h) h.style.display = nn === 'PIN' ? '' : 'none'; var sb = document.querySelector('#page-pin .m-sub'); if (sb) sb.textContent = 'Enter your ' + nn + ' to unlock Aeolus Wallet.'; } catch (e) {}
    var a1 = $('setup-mode-row-alt'); if (a1) a1.textContent = _setupMode === PASS ? 'Use a PIN instead' : 'Use a passphrase instead';
    var a2 = $('cp-mode-row-alt');
    if (a2) { a2.textContent = _cpNewMode === PASS ? 'Use a PIN instead' : 'Use a passphrase instead'; var cr = $('cp-mode-row'); a2.style.display = cr && cr.style.display !== 'none' ? '' : 'none'; }
    PADS.forEach(function (P) {
      var pad = $(P.pad), box = $(P.pad + '-pass'), dots = $(P.dots);
      if (!pad || !box) return;
      var on = false;
      try { on = P.on(); } catch (e) {}
      pad.classList.toggle('dsk-hide', on);
      if (dots) dots.classList.toggle('dsk-hide', on);
      box.classList.toggle('on', on);
      if (on && focus && box.offsetParent) setTimeout(function () { box.querySelector('input').focus(); }, 50);
    });
  }

  function keyboard() {
    document.addEventListener('keydown', function (e) {
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      var pad = null;
      PADS.forEach(function (P) { var p = $(P.pad); if (p && p.offsetParent && !p.classList.contains('dsk-hide')) pad = p; });
      if (!pad) return;
      var btns = pad.querySelectorAll('.pk');
      if (/^[0-9]$/.test(e.key)) {
        for (var i = 0; i < btns.length; i++) if (btns[i].textContent.trim() === e.key) { btns[i].click(); e.preventDefault(); return; }
      } else if (e.key === 'Backspace') {
        var d = pad.querySelector('.pkd') || btns[btns.length - 1];
        if (d) { d.click(); e.preventDefault(); }
      }
    });
  }

  function settingsCard() {
    var sc = document.querySelector('#page-settings .scroll');
    if (!sc || $('dsk-settings')) return;
    var c = el('div', { class: 'card', id: 'dsk-settings' },
      '<div class="label" style="margin-bottom:4px">Desktop security</div>' +
      '<div class="row"><div><div style="font-weight:600">Tor</div><div class="sub" id="dsk-tor-sub">—</div></div>' +
      '<div class="seg"><button data-m="off">Off</button><button data-m="onion">Onion node</button><button data-m="all">All traffic</button></div></div>' +
      '<div id="dsk-nodekeys"></div>' +
      '<div class="row"><div><div style="font-weight:600">Key storage</div><div class="sub" id="dsk-key-sub">—</div></div><span id="dsk-key-st">—</span></div>' +
      '<div class="row"><div><div style="font-weight:600">Version</div><div class="sub" id="dsk-eng-sub">Zephyr v2.3.0 wallet engine</div></div><span>Aeolus Wallet v1.0</span></div>' +
      '<div class="row" id="dsk-run-bg"><div><div style="font-weight:600">Keep running when closed</div><div class="sub">Closing the window hides Aeolus to the menu bar so it keeps syncing. Quit from the menu bar icon, with Cmd+Q or below.</div></div>' +
      '<div class="seg"><button data-p="run_in_bg" data-v="0">Off</button><button data-p="run_in_bg" data-v="1">On</button></div></div>' +
      '<div class="row" id="dsk-lock-idle"><div><div style="font-weight:600">Auto-lock</div><div class="sub">Lock after this long without using the wallet. It also locks when your screen locks or the computer sleeps.</div></div>' +
      '<div class="seg"><button data-p="lock_idle_min" data-v="1">1 min</button><button data-p="lock_idle_min" data-v="5">5 min</button><button data-p="lock_idle_min" data-v="15">15 min</button><button data-p="lock_idle_min" data-v="30">30 min</button><button data-p="lock_idle_min" data-v="0">Never</button></div></div>' +
      '<div class="row" id="dsk-lock-hide"><div><div style="font-weight:600">Lock when minimized</div><div class="sub">Also when the window is hidden.</div></div>' +
      '<div class="seg"><button data-p="lock_on_hide" data-v="0">Off</button><button data-p="lock_on_hide" data-v="1">On</button></div></div>' +
      '<div class="row" id="dsk-quit-row"><div><div style="font-weight:600">Quit Aeolus Wallet</div><div class="sub" id="dsk-bg-st">Stops syncing and payment alerts until you open it again.</div></div>' +
      '<div class="seg"><button id="dsk-quit">Quit</button></div></div>');
    sc.insertBefore(c, sc.firstChild);
    c.querySelectorAll('.seg button[data-p]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var k = b.getAttribute('data-p'), v = b.getAttribute('data-v');
        try { await D.setPref(k, k === 'lock_idle_min' ? Number(v) : v === '1'); } catch (e) { toast('Could not change this setting', 2500); }
        refreshDesktop();
      });
    });
    var q = $('dsk-quit'); if (q) q.addEventListener('click', function () { D.quit && D.quit(); });
    c.querySelectorAll('.seg button[data-m]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var m = b.getAttribute('data-m');
        if (m === 'all') toast('Starting Tor… the first connection can take up to a minute', 4000);
        await D.setTorMode(m);
        refreshDesktop();
      });
    });
  }
  async function refreshDesktop() {
    if (!D.info) return;
    var i = await D.info();
    document.querySelectorAll('.seg button[data-m]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-m') === i.torMode); });
    set('dsk-tor-sub', i.torMode === 'all' ? 'Every node request and price lookup goes through Tor. Slower, hides your IP from every node.'
      : i.torMode === 'off' ? 'Tor is off. The Aeolus.Onion node can\u2019t be used.' : 'Tor runs for the Aeolus.Onion node; price lookups use Tor while it runs. Clearnet nodes see your IP.');
    if (!i.torBinary) set('dsk-tor-sub', 'Tor is missing from this copy of the app. Reinstall Aeolus Wallet to use Tor.');
    set('dsk-key-sub', 'Required. Your wallet keys are sealed by your macOS Keychain.');
    var ks = $('dsk-key-st'); if (ks) { ks.textContent = i.keyring === 'keychain' ? 'Protected' : 'Missing'; ks.className = i.keyring === 'keychain' ? 'ok' : 'bad'; }
    keyringGate(i.keyring);
    torChip(i.torMode);
    bgPrefs(i);
    nodeKeys();
  }
  function bgPrefs(i) {
    var p = i.prefs; if (!p) return;
    var cur = { run_in_bg: p.runInBackground ? '1' : '0', lock_on_hide: p.lockOnHide ? '1' : '0', lock_idle_min: String(p.lockIdleMin) };
    document.querySelectorAll('.seg button[data-p]').forEach(function (b) { b.classList.toggle('on', cur[b.getAttribute('data-p')] === b.getAttribute('data-v')); });
    try {
      if (typeof _bgSyncEnabled !== 'undefined' && _bgSyncEnabled !== !!p.bgSync) {
        _bgSyncEnabled = !!p.bgSync; localStorage.setItem('zw_bg_sync2', p.bgSync ? '1' : '0');
        updateBgSyncUI();
      }
      if (typeof _bgSyncEnabled !== 'undefined' && _bgSyncEnabled) bgHistoryFromWallet();
      if (typeof _payAlertsOn !== 'undefined' && _payAlertsOn !== !!p.paymentAlerts) {
        _payAlertsOn = !!p.paymentAlerts; localStorage.setItem('zw_pay_alerts', p.paymentAlerts ? '1' : '0'); updateBgSyncUI();
      }
    } catch (e) {}
    var st = i.bgStatus || {};
    set('dsk-bg-st', st.state === 'syncing' ? 'Syncing in the background\u2026' : 'Stops syncing and payment alerts until you open it again.');
  }
  // Payments found while locked get their row only when history comes from the wallet's records.
  function bgHistoryFromWallet() {
    try {
      if (typeof _histFromWallet !== 'function' || _histFromWallet()) return;
      localStorage.setItem(_HIST_LEGACY_KEY, JSON.stringify(W.transactions || []));
      localStorage.setItem(_HIST_SRC_KEY, 'wallet');
      updateHistSrcUI();
      if (W.wallet) _rebuildHistoryFromWallet().then(function (ok) { if (ok) { save(); renderRecentTxs(); renderAllTxs(); } }).catch(function () {});
    } catch (e) {}
  }

  var _lastLockReport = null, _lastActivity = 0;
  function pageLocked() {
    return !!((typeof _locked !== 'undefined' && _locked) || visiblePage() === 'page-pin');
  }
  function reportLock() {
    var l = pageLocked();
    if (l === _lastLockReport || !D.lockState) return;
    _lastLockReport = l;
    D.lockState(l).catch(function () { _lastLockReport = null; });
  }
  function lockWiring() {
    D.on && D.on('lock-now', function () { window._lockSeq = (window._lockSeq | 0) + 1; try { if (!pageLocked()) lockWallet(); } catch (e) {} reportLock(); });
    // Mouse use counts as activity for the idle auto-lock (the main process sees the keyboard itself).
    ['mousedown', 'mousemove', 'wheel', 'touchstart'].forEach(function (ev) {
      document.addEventListener(ev, function () {
        var n = Date.now();
        if (n - _lastActivity < 15000 || !D.activity) return;
        _lastActivity = n; D.activity().catch(function () {});
      }, { passive: true, capture: true });
    });
    if (typeof updateBgSyncUI === 'function') {
      var orig = updateBgSyncUI;
      updateBgSyncUI = function () {
        orig();
        var sub = $('bgsync-sub');
        if (sub) sub.textContent = _bgSyncEnabled ? ('Keeps syncing while locked or hidden' + (_payAlertsOn ? ' \u00b7 notifies you of payments' : '')) : 'Only syncs while unlocked';
        var note = $('bgsync-note'); if (note) note.textContent = 'Sending always needs your PIN.';
      };
    }
    setInterval(reportLock, 2000);
    reportLock();
  }
  // Nothing is trusted here until the user compares the fingerprint and approves.
  var _seenKeys = {};
  async function nodeKeys() {
    var box = $('dsk-nodekeys');
    if (!D.nodeKeys) return;
    var p = {};
    try { p = (await D.nodeKeys()) || {}; } catch (e) { return; }
    var ks = Object.keys(p);
    ks.forEach(function (k) {
      if (_seenKeys[k] === p[k].spki) return;
      _seenKeys[k] = p[k].spki;
      try { toast(p[k].changed ? 'A node\u2019s key changed. Connection refused. See Settings' : 'A node needs your OK for its key. See Settings', 5000); } catch (e) {}
    });
    if (!box) return;
    box.textContent = '';
    ks.forEach(function (k) {
      var i = k.lastIndexOf(':'), host = k.slice(0, i), port = Number(k.slice(i + 1)), it = p[k];
      var row = el('div', { class: 'row' }, '<div><div class="dsk-nk-t" style="font-weight:600"></div><div class="sub dsk-nk-s"></div>' +
        '<div class="sub dsk-nk-f" style="font-family:var(--mono);user-select:text;word-break:break-all"></div></div>' +
        '<div style="display:flex;gap:8px"><button class="dsk-nk-ok"></button></div>');
      var d = [row.querySelector('.dsk-nk-t'), row.querySelector('.dsk-nk-s'), row.querySelector('.dsk-nk-f')];
      d[0].textContent = (it.changed ? 'Changed key: ' : 'Unknown key: ') + host + ':' + port;
      d[1].textContent = it.changed
        ? 'This node now shows a different key than the one you approved. Someone may be intercepting it. Only re-trust if the node operator announced a new key.'
        : 'This node uses its own certificate. Compare this SHA-256 key fingerprint with the one the node operator publishes, then trust it.';
      d[2].textContent = it.spki;
      var b = row.querySelector('.dsk-nk-ok');
      b.textContent = it.changed ? 'Re-trust' : 'Trust';
      b.addEventListener('click', async function () {
        try {
          await D.trustNodeKey(host, port, it.spki);
          toast('Key trusted for ' + host, 3000);
        } catch (e) { toast(String(e && e.message || e), 4000); }
        nodeKeys();
      });
      box.appendChild(row);
    });
  }
  async function torChip(mode) {
    var chip = $('dsk-chip-tor');
    if (!chip || !D.torInfo) return;
    var t = await D.torInfo();
    chip.classList.toggle('on', t.status === 'ON');
    chip.classList.toggle('warn', t.status === 'STARTING');
    chip.lastChild.textContent = t.status === 'ON' ? 'Tor on' : t.status === 'STARTING' ? 'Tor ' + t.progress + '%' : 'Tor off';
  }
  function sideStatus() {
    try {
      var u = new URL(nodeUrl());
      set('dsk-s-node', u.hostname.replace(/^(.{14}).*\.onion$/, '$1….onion'));
      var dot = $('netdot');
      $('dsk-s-dot').classList.toggle('ok', !!(dot && /nok|ok|synced/.test(dot.className) && !/nsync|nerr/.test(dot.className)));
      var st = $('dsk-s-st'), txt = ($('net-status-text') || {}).textContent || '';
      if (!st) { var hr = $('dsk-s-h'); if (hr && hr.parentNode) { st = el('div', { class: 'r', id: 'dsk-s-strow' }, '<span>Status</span><span class="v" id="dsk-s-st">—</span>'); hr.parentNode.parentNode.appendChild(st); st = $('dsk-s-st'); } }
      if (st) {
        var live = window._dskChainAt && Date.now() - window._dskChainAt < 60000;
        var cls = dot ? dot.className : '', sy = /nsync/.test(cls), er = /nerr|noff/.test(cls) || (!live && /not connected|offline|error/i.test(txt));
        if (live && !/nok|nerr|noff/.test(cls)) sy = !!window._dskSyncing;
        var pc = (txt.match(/(\d{1,3})\s*%/) || [])[1];
        st.textContent = er ? (live ? 'Sync error' : 'Not connected') : sy ? ('Syncing' + (pc ? ' ' + pc + '%' : '…')) : 'Connected · synced';
        st.className = 'v ' + (er ? 'bad' : sy ? 'warn' : 'good');
        var sd = $('dsk-s-dot'); if (sd) { sd.classList.remove('good', 'warn', 'bad'); sd.classList.add(er ? 'bad' : sy ? 'warn' : 'good'); }
      }
    } catch (e) {}
  }

  function patchRecent() {
    renderRecentTxs = function () {
      expireStalePending();
      var box = $('recent-txs'); if (!box) return;
      if (!Array.isArray(W.transactions)) W.transactions = [];
      var txs = W.transactions.slice(0, 2);
      var msg = W.scanHeight > 0 ? 'No transactions found' : 'Sync wallet to see transactions';
      box.innerHTML = txs.length ? txs.map(function (tx) { return safeTxRow(tx, false); }).join('')
        : '<div style="font-size:13px;color:var(--muted);text-align:center;padding:24px 0">' + msg + '</div>';
      setTimeout(_fitHome, 0);
    };
  }

  function keyringGate(state) {
    var g = $('dsk-keyring');
    if (!g) {
      g = el('div', { id: 'dsk-keyring' }, '<div class="b"><h2>The macOS Keychain is required</h2>' +
        '<p>Aeolus Wallet seals your wallet keys with your Mac\u2019s login Keychain, so no other program or user can read them. The Keychain isn\u2019t available right now.</p>' +
        '<p>Unlock your login Keychain in Keychain Access, then reopen Aeolus Wallet.</p>' +
        '<button id="dsk-keyring-q">Quit Aeolus Wallet</button></div>');
      document.body.appendChild(g);
      $('dsk-keyring-q').addEventListener('click', function () { (D.quit || D.close)(); });
    }
    g.classList.toggle('on', state !== 'keychain');
  }

  function bioOffer() {
    var o = el('div', { id: 'dsk-bio-offer' }, '<div class="b"><div class="ring">' + ICON.finger + '</div>' +
      '<div style="font-size:18px;font-weight:800">Unlock with your fingerprint?</div>' +
      '<div style="font-size:12.5px;color:var(--muted);margin-top:8px;line-height:1.5">Use your fingerprint to unlock and to confirm sends. Your PIN still works, and you can change this in Settings.</div>' +
      '<div class="row"><button id="dsk-bo-no">Not now</button><button class="p" id="dsk-bo-yes">Turn on</button></div></div>');
    document.body.appendChild(o);
    $('dsk-bo-no').addEventListener('click', function () { o.classList.remove('on'); });
    $('dsk-bo-yes').addEventListener('click', function () {
      o.classList.remove('on');
      try { Android.setBiometricEnabled(true); } catch (e) {}
      setTimeout(function () { try { updateBioRow(); } catch (e) {} }, 1500);
    });
  }
  function maybeOfferBio() {
    try { if (bioAvailable() && !bioEnabled()) $('dsk-bio-offer').classList.add('on'); } catch (e) {}
  }

  function seedPage() {
    var pg = $('page-create'); if (!pg) return;
    var copy = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    var eye = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    pg.classList.add('dsk-seed');
    pg.innerHTML =
      '<div class="ds-top"><button class="ds-back" data-act="goPage(\'page-onboard\')" title="Back">&#8249;</button><div class="ds-k">New wallet</div>' +
      '<div class="ds-prog"><span>Step 1 of 2</span><i class="on"></i><i id="step2bar"></i></div></div>' +
      '<h1 class="ds-h">Your seed phrase</h1>' +
      '<p class="ds-sub">Write these 25 words on paper, in order, and keep them somewhere safe. <b>Anyone with these words controls your funds.</b></p>' +
      '<div class="ds-words" id="seed-display"><div class="ds-gen">Generating real wallet keys...</div></div>' +
      '<div class="ds-foot"><button class="ds-link" data-act="copySeed()">' + copy + 'Copy to clipboard</button>' +
      '<button class="ds-link" id="ds-hide">' + eye + '<span>Hide words</span></button><div class="ds-sp"></div>' +
      '<button class="btn btn-p ds-next" id="btn-next" data-act="goSetupPin()" disabled style="opacity:0.4">I\'ve written it down &nbsp;&#8594;</button></div>';
    $('ds-hide').addEventListener('click', function () {
      var on = pg.classList.toggle('ds-hidden');
      this.querySelector('span').textContent = on ? 'Show words' : 'Hide words';
    });
    var orig = window.renderSeed;
    window.renderSeed = function (id, str) {
      if (id !== 'seed-display') return orig.apply(this, arguments);
      var g = $(id); if (!g) return;
      pg.classList.remove('ds-hidden'); var h = $('ds-hide'); if (h) h.querySelector('span').textContent = 'Hide words';
      g.innerHTML = String(str).split(' ').map(function (w, i) {
        return '<div class="sw"><span class="snum">' + (i < 9 ? '0' : '') + (i + 1) + '</span><span class="stxt">' + esc(w) + '</span></div>';
      }).join('');
    };
  }

  var VER = 'v1.0';
  var IC = {
    copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    fp: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 11c0 3.5-1 6.5-3 9"/><path d="M8.5 5.5A7 7 0 0 1 19 11c0 2-.2 4-.8 5.8"/><path d="M5 9a7 7 0 0 1 1.3-2.5"/><path d="M5 13c0 1.6-.3 3-1 4.4"/><path d="M15 12c0 3-.6 5.6-1.8 7.8"/><path d="M9 12a3 3 0 0 1 6 0"/></svg>'
  };

  // The strict CSP blocks inline onclick, so these buttons carry data-act, limited to the functions below.
  var ACTS = { goCreate: 1, goPage: 1, copySeed: 1, goSetupPin: 1 };
  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest && ev.target.closest('[data-act]');
    if (!b || b.disabled) return;
    var m = /^(\w+)\((?:'([\w-]*)')?\)$/.exec(b.getAttribute('data-act') || '');
    if (!m || !ACTS[m[1]] || typeof window[m[1]] !== 'function') return;
    ev.preventDefault();
    m[2] === undefined ? window[m[1]]() : window[m[1]](m[2]);
  });
  function minTop(label, step, backJs) {
    return '<div class="ds-top"><button class="ds-back" data-act="' + backJs + '" title="Back">&#8249;</button><div class="ds-k">' + label + '</div>' +
      (step ? '<div class="ds-prog"><span>' + step + '</span><i class="on"></i><i class="' + (/^Step 2/.test(step) ? 'on' : '') + '"></i></div>' : '') + '</div>';
  }
  function minOnboard() {
    var pg = $('page-onboard'); if (!pg) return;
    pg.classList.add('dsk-mpage');
    pg.innerHTML = '<div class="m-center"><img class="m-logo" src="aeolus_logo.png" alt=""><h1 class="m-h big">Aeolus Wallet</h1>' +
      '<p class="m-sub">Built for Zephyr Protocol</p>' +
      '<div class="m-row"><button class="btn btn-p m-lg" data-act="goCreate()">Create new wallet</button><button class="btn btn-s m-lg" data-act="goPage(\'page-import-seed\')">Import with seed phrase</button></div>' +
      '<div class="m-tick">ZPH<i></i>ZSD<i></i>Aeolus<i></i>ZRS<i></i>ZYS</div></div>';
  }
  function minSetupPin() {
    var pg = $('page-setup-pin'); if (!pg) return;
    pg.classList.add('dsk-mpage', 'm-pin');
    var box = pg.firstElementChild;
    var bar = box.firstElementChild; if (bar) bar.style.display = 'none';
    var head = el('div', { class: 'm-pinhead' }, minTop('New wallet', 'Step 2 of 2', "goPage('page-create')"));
    pg.insertBefore(head, box);
    var go = goSetupPin;
    goSetupPin = function () {
      var imp = visiblePage() === 'page-import-seed';
      head.innerHTML = minTop(imp ? 'Import wallet' : 'New wallet', 'Step 2 of 2', "goPage('" + (imp ? 'page-import-seed' : 'page-create') + "')");
      return go.apply(this, arguments);
    };
    var t = $('pintitle'); if (t) t.classList.add('m-h');
    var hint = el('div', { class: 'm-typehint' }, 'Type it on your keyboard.');
    var dots = $('spindots'); if (dots) dots.parentNode.insertBefore(hint, dots.nextSibling);
  }
  function minUnlock() {
    var pg = $('page-pin'); if (!pg) return;
    pg.classList.add('dsk-mpage', 'm-pin', 'm-unlock');
    var brand = pg.querySelector('img[src="aeolus_logo.png"]');
    if (brand) { var p = brand.parentNode; var kids = p.children; if (kids[1]) { kids[1].textContent = 'Welcome back'; kids[1].className = 'm-h mid'; } if (kids[2]) { kids[2].textContent = 'Enter your PIN to unlock Aeolus Wallet.'; kids[2].className = 'm-sub'; } }
    var b = $('bio-btn'); if (b) b.innerHTML = IC.fp + '<span>' + 'Unlock with fingerprint' + '</span>';
    // The subtitle already asks for the PIN, so the label only shows warnings: wrong PIN, attempts left, wait time.
    var pl = $('pinlabel');
    if (pl) {
      var idle = function () { pl.classList.toggle('idle', /^Enter your \w+$/.test(pl.textContent)); };
      idle(); new MutationObserver(idle).observe(pl, { childList: true, characterData: true, subtree: true });
    }
    var pd = $('pindots'); if (pd && !$('m-unlock-hint')) pd.parentNode.insertBefore(el('div', { class: 'm-typehint', id: 'm-unlock-hint' }, 'Type your PIN on the keyboard'), pd.nextSibling);
  }
  function minImport() {
    var pg = $('page-import-seed'); if (!pg) return;
    var ta = $('imp-seed'); if (!ta) return;
    pg.classList.add('dsk-mpage', 'm-import');
    var ph = pg.querySelector('.ph'); if (ph) ph.style.display = 'none';
    var sc = pg.querySelector('.scroll');
    var top = el('div', { class: 'm-imphead' }, minTop('Import wallet', 'Step 1 of 2', "goPage('page-onboard')") +
      '<h1 class="ds-h">Enter your seed phrase</h1><p class="ds-sub">Type the 25 words in order, or paste the whole phrase into any box.</p>');
    pg.insertBefore(top, sc);
    var grid = el('div', { class: 'ds-words m-inwords' });
    var html = '';
    for (var i = 0; i < 25; i++) html += '<label class="sw"><span class="snum">' + (i < 9 ? '0' : '') + (i + 1) + '</span><input class="stxt" data-i="' + i + '" autocomplete="off" spellcheck="false" autocapitalize="off"></label>';
    grid.innerHTML = html;
    var lbl = ta.previousElementSibling; if (lbl) lbl.style.display = 'none';
    var help = ta.nextElementSibling; if (help) help.style.display = 'none';
    ta.style.display = 'none';
    ta.parentNode.insertBefore(grid, ta);
    var ins = grid.querySelectorAll('input');
    var cnt = el('span', { class: 'm-count' }, '0 of 25 words');
    function sync() {
      var w = []; ins.forEach(function (x) { var v = x.value.trim().toLowerCase(); if (v) w.push(v); });
      ta.value = w.join(' ');
      cnt.textContent = w.length + ' of 25 words';
    }
    ins.forEach(function (x, i) {
      x.addEventListener('input', function () {
        var parts = x.value.trim().split(/\s+/).filter(Boolean);
        if (parts.length > 1 || / $/.test(x.value)) {
          var at = parts.length >= 25 ? 0 : i;
          for (var k = 0; k < parts.length && at + k < 25; k++) ins[at + k].value = parts[k];
          if (parts.length <= 1) x.value = parts[0] || '';
          var nx = ins[Math.min(24, at + Math.max(1, parts.length))]; if (nx) nx.focus();
        }
        sync();
      });
      x.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === 'Tab' && !e.shiftKey) { if (i < 24) { e.preventDefault(); ins[i + 1].focus(); } }
        if (e.key === 'Backspace' && !x.value && i > 0) { e.preventDefault(); ins[i - 1].focus(); }
      });
    });
    var btn = sc.querySelector('.btn.btn-p');
    if (btn) {
      var foot = el('div', { class: 'ds-foot m-impfoot' });
      var paste = el('button', { class: 'ds-link', type: 'button' }, IC.copy + 'Paste phrase');
      paste.addEventListener('click', async function () {
        try { var t = await navigator.clipboard.readText(); var p = t.trim().split(/\s+/); ins.forEach(function (x, k) { x.value = p[k] || ''; }); sync(); } catch (e) { ins[0].focus(); toast('Press Cmd+V to paste your phrase', 4000); }
      });
      var clear = el('button', { class: 'ds-link', type: 'button' }, 'Clear');
      clear.addEventListener('click', function () { ins.forEach(function (x) { x.value = ''; }); sync(); ins[0].focus(); });
      foot.appendChild(paste); foot.appendChild(clear);
      foot.appendChild(el('div', { class: 'ds-sp' }));
      foot.appendChild(cnt);
      btn.classList.add('ds-next'); btn.innerHTML = 'Import wallet &nbsp;&#8594;';
      foot.appendChild(btn);
      pg.appendChild(foot);
      var st = $('imp-seed-status'); if (st) foot.parentNode.insertBefore(st, foot);
    }
    new MutationObserver(function () { if (!pg.classList.contains('hidden') && !ta.value) ins.forEach(function (x) { x.value = ''; }), sync(); })
      .observe(pg, { attributes: true, attributeFilter: ['class'] });
  }
  function minSidebar() {
    var s = document.querySelector('#dsk-side .brand .s'); if (s) s.textContent = VER;
    var lk = $('dsk-lock'); if (lk) lk.lastChild.textContent = 'Lock';
    var stat = document.querySelector('#dsk-side .stat');
    if (stat) { stat.title = 'Reconnect and sync'; stat.style.cursor = 'pointer'; stat.addEventListener('click', function () { refreshSync('button'); }); }
  }
  function minHome() {
    var hd = document.querySelector('#home-assets .home-h'); if (hd) hd.style.display = 'none';
    var rows = document.querySelectorAll('#home-assets .tr');
    if (!rows.length || $('m-ahead')) return;
    var head = el('div', { class: 'm-ahead', id: 'm-ahead' }, '<span>Asset</span><span></span><span>Amount</span><span>Price</span><span>Value</span>');
    rows[0].parentNode.insertBefore(head, rows[0]);
    rows.forEach(function (r) {
      var amt = r.querySelector('[id^="b-"]'); if (!amt) return;
      var tk = amt.id.slice(2).toUpperCase();
      r.setAttribute('data-tk', tk);
      var pr = el('div', { class: 'm-price', 'data-tk': tk }, '—');
      r.appendChild(pr);
    });
    var lab = $('tot-label'); if (lab) lab.textContent = 'Total balance';
    minPrices();
  }
  function minPrices() {
    var p = (typeof W !== 'undefined' && W.prices) || {};
    document.querySelectorAll('.m-price').forEach(function (e) {
      var v = Number(p[e.getAttribute('data-tk')]);
      e.textContent = v > 0 ? '$' + (v < 1 ? v.toFixed(4) : v.toFixed(2)) : '—';
    });
  }
  function minSwap() {
    var ph = document.querySelector('#page-swap .ph'); if (!ph || $('m-mint')) return;
    var sub = ph.querySelector('h2 + div'); if (sub) sub.textContent = 'Convert between Zephyr assets at the protocol rate. No third party.';
    ph.appendChild(el('div', { class: 'm-mint', id: 'm-mint' }, '<span class="k">Minting right now</span><span class="mp" id="m-mint-zsd"><i></i>ZSD …</span><span class="mp" id="m-mint-zrs"><i></i>ZRS …</span>'));
    var rr = $('sw-rr'); if (rr && rr.parentNode) rr.parentNode.style.display = 'none';
  }
  function mintState(rr, ma) {
    return { zsd: rr >= 4 && ma >= 4, zrs: rr < 8 && ma < 8 };
  }
  async function loadMint() {
    try {
      var ri = await rpc('get_reserve_info');
      var s = mintState(Number(ri.reserve_ratio), Number(ri.reserve_ratio_ma));
      [['m-mint-zsd', 'ZSD', s.zsd], ['m-mint-zrs', 'ZRS', s.zrs]].forEach(function (x) {
        var e = $(x[0]); if (!e) return;
        e.className = 'mp ' + (x[2] ? 'op' : 'cl'); e.lastChild.textContent = x[1] + (x[2] ? ' Open' : ' Closed');
      });
    } catch (e) {}
  }
  function minSettings() {
    var sc = document.querySelector('#page-settings .scroll'); if (!sc || $('m-set')) return;
    var rows = {};
    sc.querySelectorAll('.si2').forEach(function (r) {
      var t = (r.querySelector('div[style*="font-weight:600"]') || {}).textContent || '';
      rows[t.trim()] = r;
    });
    var dsk = $('dsk-settings');
    var dr = dsk ? dsk.querySelectorAll('.row') : [];
    function grp(title, items) {
      var g = el('div', { class: 'm-grp' }, '<div class="m-gh">' + title + '</div>');
      items.forEach(function (x) { if (x) g.appendChild(x); });
      return g;
    }
    var resc = $('rescan-panel');
    var ver = dr[2];
    if (ver) { var vs = ver.querySelector('span'); if (vs) vs.textContent = 'Aeolus Wallet ' + VER; }
    var colA = el('div', { class: 'm-col' }), colB = el('div', { class: 'm-col' });
    colA.appendChild(grp('Security', [rows['Change PIN'], rows['Fingerprint Unlock'], dr[1], rows['View Seed Phrase']]));
    colA.appendChild(grp('Wallet', [rows['Copy Address'], rows['Address Book'], rows['Display Currency'], rows['Rescan Wallet'], resc, rows['History from Wallet Records']]));
    colB.appendChild(grp('Privacy &amp; network', [dr[0], rows['Node / RPC'], rows['Auto-Sync Interval']]));
    colB.appendChild(grp('Background &amp; auto-lock', [rows['Background Sync'], rows['Payment Alerts'], $('dsk-run-bg'), $('dsk-lock-idle'), $('dsk-lock-hide'), $('dsk-quit-row')]));
    colB.appendChild(grp('About', [ver, rows['Email Debug Log'], rows['Delete Wallet']]));
    var wrap = el('div', { class: 'm-set', id: 'm-set' });
    wrap.appendChild(colA); wrap.appendChild(colB);
    sc.insertBefore(wrap, sc.firstChild);
    if (dsk) dsk.style.display = 'none';
    var av = $('app-version'); if (av) av.textContent = 'Aeolus Wallet ' + VER;
    sc.querySelectorAll(':scope > .sp3, :scope > div[style*="text-align:center"]').forEach(function (x) { if (x.id !== 'app-version') x.style.display = 'none'; });
    if (av) av.style.display = 'none';
  }
  function minChain() {
    var p = $('page-chain'); if (!p) return;
    p.classList.add('m-chain');
    function z(id, k) { return '<div class="zc"><div class="zv" id="' + id + '">—</div><div class="zk">' + k + '</div></div>'; }
    p.innerHTML = '<div class="ph"><h2>Network</h2><div class="m-live"><i id="mc-dot"></i><span id="mc-live">Connecting…</span></div></div>' +
      '<div class="scroll m-cbody"><div class="dsk-err" id="ch-err"></div>' +
      '<div class="rrt"><div class="rrt-h"><span class="k">Reserve ratio</span><b id="mc-rr">—</b><span class="muted" id="mc-rrma"></span><span class="sp"></span><span class="rrt-s" id="mc-rrs"><i></i><span>—</span></span></div>' +
      '<div class="thin"><span class="z r"></span><span class="z y"></span><span class="z g"></span><b id="mc-mark" style="left:0"></b></div>' +
      '<div class="rrt-t"><span>0%</span><span style="left:33.333%">400% · minting paused below</span><span style="left:66.667%">800% · strong above</span><span style="left:100%">1200%+</span></div></div>' +
      '<div class="zs"><div class="zh">Protocol info</div><div class="zrow c6">' + z('mc-res', 'Reserve') + z('mc-zsd', 'Stable dollar circulation') + z('mc-zrs', 'Reserve share circulation') + z('mc-assets', 'Assets') + z('mc-eq', 'Equity') + z('mc-rrma2', 'Reserve ratio (MA)') + '</div></div>' +
      '<div class="zg2"><div><div class="zs"><div class="zh">Yield info</div><div class="zrow c3">' + z('mc-zysp', 'ZYS price') + z('mc-zysc', 'ZYS circulation') + z('mc-yres', 'Yield reserve') + '</div></div>' +
      '<div class="zs"><div class="zh">Exchange rates</div><div class="zrow c3">' + z('mc-spot', 'Spot') + z('mc-ma', 'Moving average') + z('mc-st', 'Stable rate') + z('mc-stma', 'Stable rate (MA)') + z('mc-rs', 'Reserve rate') + z('mc-rsma', 'Reserve rate (MA)') + '</div></div></div>' +
      '<div class="zs"><div class="zh">ZPH price history<span class="seg sm" id="mc-range"><button data-r="1d">1D</button><button data-r="1m" class="on">1M</button><button data-r="1y">1Y</button></span></div>' +
      '<div class="lp"><b id="mc-last">—</b><span>Last price</span></div><div class="chart" id="mc-chart"><div class="m-cload">Loading price history…</div></div></div></div></div>';
    p.querySelectorAll('#mc-range button').forEach(function (b) {
      b.addEventListener('click', function () {
        p.querySelectorAll('#mc-range button').forEach(function (x) { x.classList.toggle('on', x === b); });
        _range = b.getAttribute('data-r'); drawHistory(true);
      });
    });
  }
  var _range = '1m', _hist = {}, _histBusy = false;
  function a12(v) { return Number(v || 0) / 1e12; }
  function fmtA(v, d) { return Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }); }
  function setH(id, h) { var e = $(id); if (e) e.innerHTML = h; }
  async function loadChainMin() {
    if (_chainBusy) return;
    _chainBusy = true;
    var err = $('ch-err'); if (err) err.style.display = 'none';
    try {
      var info = await rpc('get_info');
      var target = info.target || 120;
      var host = new URL(nodeUrl()).hostname;
      set('mc-live', 'Live · height ' + fmtN(info.height - 1) + ' · ' + fmtHash(info.difficulty / target) + ' · ' + host);
      $('mc-dot').className = 'ok';
      window._dskTip = info.height - 1; if (!window._dskSyncing) set('dsk-s-h', fmtN(info.height - 1)); window._dskChainAt = Date.now();
      var ri = await rpc('get_reserve_info');
      var rr = Number(ri.reserve_ratio), ma = Number(ri.reserve_ratio_ma);
      var cls = rr < 4 ? 'red' : rr <= 8 ? 'yel' : 'grn';
      var st = mintState(rr, ma);
      var e = $('mc-rr'); e.textContent = (rr * 100).toFixed(2) + '%'; e.className = cls;
      set('mc-rrma', 'MA ' + (ma * 100).toFixed(2) + '%');
      $('mc-mark').style.left = Math.min(100, rr / 12 * 100) + '%';
      var s = $('mc-rrs'); s.className = 'rrt-s ' + cls;
      s.lastChild.textContent = rr < 4 ? 'ZSD minting paused · ZRS minting encouraged' : rr <= 8 ? 'Normal · all conversions open' : 'Strong · ZRS minting paused';
      if (!st.zsd && rr >= 4) s.lastChild.textContent = 'ZSD minting paused (moving average below 400%)';
      if (!st.zrs && rr < 8) s.lastChild.textContent = 'ZRS minting paused (moving average above 800%)';
      var pr = ri.pr || {};
      var spot = a12(pr.spot), spotMa = a12(pr.moving_average);
      setH('mc-res', fmtA(a12(ri.zeph_reserve), 2) + ' <em>ZPH</em>');
      setH('mc-zsd', fmtA(a12(ri.num_stables), 2) + ' <em>ZSD</em>');
      setH('mc-zrs', fmtA(a12(ri.num_reserves), 2) + ' <em>ZRS</em>');
      set('mc-assets', '$' + fmtA(a12(ri.assets), 2));
      set('mc-eq', '$' + fmtA(a12(ri.equity), 2));
      var e2 = $('mc-rrma2'); e2.textContent = (ma * 100).toFixed(2) + '%'; e2.className = 'zv ' + (ma < 4 ? 'red' : ma <= 8 ? 'yel' : 'grn');
      var ysd = a12(pr.yield_price) * a12(pr.stable) * spot;
      set('mc-zysp', ysd > 0 ? '$' + ysd.toFixed(4) : '—');
      setH('mc-zysc', fmtA(a12(ri.num_zyield), 2) + ' <em>ZYS</em>');
      setH('mc-yres', fmtA(a12(ri.zyield_reserve), 2) + ' <em>ZSD</em>');
      set('mc-spot', '$' + spot.toFixed(4));
      set('mc-ma', '$' + spotMa.toFixed(4));
      setH('mc-st', fmtA(a12(pr.stable), 4) + ' <em>ZPH</em>');
      setH('mc-stma', fmtA(a12(pr.stable_ma), 4) + ' <em>ZPH</em>');
      setH('mc-rs', fmtA(a12(pr.reserve), 4) + ' <em>ZPH</em>');
      setH('mc-rsma', fmtA(a12(pr.reserve_ma), 4) + ' <em>ZPH</em>');
      set('mc-last', '$' + spot.toFixed(4));
      _tip = info.height - 1;
      drawHistory(false);
    } catch (e) {
      if (err) { err.textContent = 'Could not reach the node: ' + (e && e.message || e); err.style.display = 'block'; }
      var d = $('mc-dot'); if (d) d.className = 'bad';
      set('mc-live', 'Offline');
      var cl = document.querySelector('#mc-chart .m-cload'); if (cl) cl.textContent = 'Price history unavailable';
    } finally { _chainBusy = false; }
  }
  var _tip = 0;
  // The oracle price is in each block header; sample blocks instead of reading all of them.
  async function drawHistory(force) {
    if (!_tip) return;
    if (_histBusy) { _histAgain = true; return; }
    var c = _hist[_range];
    if (c && !force && Date.now() - c.t < 600000) return paint(c.pts);
    if (c && force && Date.now() - c.t < 600000) return paint(c.pts);
    _histBusy = true;
    var rg = _range;
    try {
      var span = { '1d': 720, '1m': 21600, '1y': 262800 }[rg];
      var hs = [];
      for (var i = 47; i >= 0; i--) hs.push(Math.max(1, _tip - Math.round(span * i / 47)));
      var pts = [];
      if (rg === '1d') {
        var r = await rpc('get_block_headers_range', { start_height: hs[0], end_height: _tip });
        (r.headers || []).forEach(function (h, k) { if (k % 12 === 0 && h.pricing_record) pts.push({ v: a12(h.pricing_record.spot), t: h.timestamp }); });
      } else {
        for (var j = 0; j < hs.length; j += 8) {
          var part = await Promise.all(hs.slice(j, j + 8).map(function (h) {
            return rpc('get_block_header_by_height', { height: h }).then(function (x) { return x.block_header && x.block_header.pricing_record ? { v: a12(x.block_header.pricing_record.spot), t: x.block_header.timestamp } : null; }).catch(function () { return null; });
          }));
          pts = pts.concat(part);
        }
      }
      pts = pts.filter(function (p) { return p && p.v > 0; });
      if (pts.length >= 2) _hist[rg] = { t: Date.now(), pts: pts };
      if (rg === _range) paint(pts);
    } catch (e) {
      var ch = $('mc-chart'); if (ch) ch.innerHTML = '<div class="m-cload">Price history unavailable from this node</div>';
    } finally { _histBusy = false; if (_histAgain) { _histAgain = false; setTimeout(function () { drawHistory(); }, 0); } }
  }
  var _histAgain = false;
  function paint(raw) {
    var ch = $('mc-chart'); if (!ch) return;
    if (raw.length < 2) { ch.innerHTML = '<div class="m-cload">Not enough price data yet</div>'; return; }
    var pts = raw.map(function (p) { return p.v; });
    var mx = Math.max.apply(null, pts), mn = Math.min.apply(null, pts); if (mx === mn) { mx += 1e-9; }
    var W2 = 600, H2 = 140, n = pts.length - 1;
    var poly = pts.map(function (p, i) { return (i * W2 / n).toFixed(1) + ',' + (H2 - (p - mn) / (mx - mn) * (H2 - 12) - 6).toFixed(1); }).join(' ');
    var money = function (v) { return '$' + (v < 1 ? v.toFixed(4) : v.toFixed(2)); };
    var t0 = raw[0].t, t1 = raw[raw.length - 1].t, xs = [];
    for (var k = 0; k < 5; k++) {
      var d = new Date((t0 + (t1 - t0) * k / 4) * 1000);
      xs.push(_range === '1d' ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : _range === '1y' ? d.toLocaleDateString([], { month: 'short', year: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' }));
    }
    ch.innerHTML = '<div class="m-cgrid"><div class="m-cy"><span>' + money(mx) + '</span><span>' + money((mx + mn) / 2) + '</span><span>' + money(mn) + '</span></div><div class="m-cplot">' +
      '<svg viewBox="0 0 ' + W2 + ' ' + H2 + '" preserveAspectRatio="none"><defs><linearGradient id="mcg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7C5CFC" stop-opacity=".35"/><stop offset="1" stop-color="#7C5CFC" stop-opacity="0"/></linearGradient></defs>' +
      '<polygon points="0,' + H2 + ' ' + poly + ' ' + W2 + ',' + H2 + '" fill="url(#mcg)"/><polyline points="' + poly + '" fill="none" stroke="#9C86FF" stroke-width="1.8" vector-effect="non-scaling-stroke"/></svg>' +
      '<div class="m-cx">' + xs.map(function (x) { return '<span>' + x + '</span>'; }).join('') + '</div></div></div>';
  }
  function minimal() {
    document.body.classList.add('dsk-min');
    [minOnboard, minSetupPin, minUnlock, minImport, minSidebar, minHome, minSwap, minSettings, minChain].forEach(function (f) {
      try { f(); } catch (e) { console.warn('[desktop] minimal', f.name, e); }
    });
    loadChain = loadChainMin;
    var sw = $('page-swap');
    if (sw) new MutationObserver(function () { if (!sw.classList.contains('hidden')) loadMint(); }).observe(sw, { attributes: true, attributeFilter: ['class'] });
    setInterval(function () {
      minPrices();
      var pc = $('page-chain'); if (pc && !pc.classList.contains('hidden')) loadChainMin();
    }, 10000);
  }

  function boot() {
    chrome();
    sidebar();
    chainPage();
    walletActions();
    try { seedPage(); } catch (e) { console.warn('[desktop] seed page:', e); }
    settingsCard();
    try { patchPinFlows(); } catch (e) { console.warn('[desktop] passphrase mode unavailable:', e); }
    try { patchRecent(); } catch (e) {}
    var bgn = $('bgsync-note'); if (bgn) bgn.textContent = 'Sending always needs your PIN.';
    try { lockWiring(); } catch (e) { console.warn('[desktop] lock wiring:', e); }
    bioOffer();
    passBoxes();
    keyboard();
    minimal();
    new MutationObserver(syncChrome).observe($('app'), { subtree: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('aeolus-bio', function () { try { updateBioRow(); } catch (e) {} });
    syncChrome();
    refreshDesktop();
    setInterval(function () { sideStatus(); refreshDesktop(); }, 4000);
    sideStatus();
    setTimeout(function () { document.dispatchEvent(new Event('deviceready')); }, 0);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
