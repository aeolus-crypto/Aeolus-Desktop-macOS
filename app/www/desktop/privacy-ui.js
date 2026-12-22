(function () {
  'use strict';
  var D = window.AeolusDesktop || {};
  var A = window.Android || {};
  var P = window.AeolusPrivacy;
  if (!P) return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  function init() {
  var $ = function (id) { return document.getElementById(id); };
  function wrap(name, fn) {
    var orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = function () { return fn.call(this, orig, arguments); };
  }
  function call(f) { try { return f(); } catch (e) { return null; } }
  function note(msg, ms) { if (typeof toast === 'function') toast(msg, ms || 4000); }

  function copySecret(text, kind) {
    try { if (A.copySensitive && A.copySensitive(text, kind)) return true; } catch (e) {}
    return false;
  }
  var _seedCopyArmed = 0;
  window.copySeed = function () {
    var s = (typeof curWallet !== "undefined" && curWallet && curWallet.mnemonic) || (W.wallet && W.wallet.mnemonic);
    if (!s) { note('No seed'); return; }
    // Clipboard managers keep a history: ask twice.
    if (Date.now() - _seedCopyArmed > 6000) {
      _seedCopyArmed = Date.now();
      note('Writing the words on paper is safer: clipboard managers can keep a copy. Click Copy again to copy anyway.', 6000);
      return;
    }
    _seedCopyArmed = 0;
    if (copySecret(s, 'seed')) note('Seed copied. The clipboard clears in 30 seconds.', 4500);
    else note('Copy is not available here. Write the words down.', 4000);
  };
  wrap('_copyText', function (orig, a) { if (!copySecret(a[0], 'addr')) return orig.apply(this, a); });
  window.abCopy = function (i) {
    var c = (typeof abLoad === 'function' ? abLoad() : [])[i]; if (!c) return;
    if (!copySecret(c.a, 'addr')) call(function () { navigator.clipboard.writeText(c.a); });
    note('Address copied');
  };
  wrap('lockWallet', function (orig, a) {
    call(function () { D.clipClear && D.clipClear(); });
    call(function () { D.clipWatch && D.clipWatch(false); });
    call(function () { closeSheet('sh-send'); });
    return orig.apply(this, a);
  });

  var focused = true;
  function blurSecrets() {
    ['seed-view', 'seed-display', 'pv-quiz-box'].forEach(function (id) { var e = $(id); if (e) e.style.filter = focused ? '' : 'blur(12px)'; });
  }
  D.on && D.on('win-focus', function (on) { focused = !!on; blurSecrets(); });

  async function captureWarning() {
    try {
      var r = D.captureCheck ? await D.captureCheck() : null;
      return r && r.apps && r.apps.length ? r.apps : [];
    } catch (e) { return []; }
  }
  function captureText(apps) {
    return apps.join(', ') + (apps.length > 1 ? ' are' : ' is') + ' running. Screen recorders and screen sharing can capture your seed phrase. Close ' + (apps.length > 1 ? 'them' : 'it') + ' first.';
  }

  var newSeed = false, verified = false;
  wrap('goCreate', function (orig, a) { newSeed = true; verified = false; return orig.apply(this, a); });
  wrap('doImportSeed', async function (orig, a) {
    newSeed = false;
    var old = $('seed-display'); if (old) old.textContent = '';
    var r = await orig.apply(this, a);
    call(function () { D.clearSeedClipboard && D.clearSeedClipboard(); });
    var st = $('imp-seed-status');
    if (st && !st.textContent) {   // imported (a failure leaves its message there): don't leave the words on the page
      var ta = $('imp-seed'); if (ta) ta.value = '';
      document.querySelectorAll('#page-import-seed input.stxt').forEach(function (x) { x.value = ''; });
    }
    return r;
  });
  document.addEventListener('paste', function (e) {
    var pg = $('page-import-seed');
    if (pg && !pg.classList.contains('hidden') && pg.contains(e.target)) setTimeout(function () { call(function () { D.clearSeedClipboard(); }); }, 300);
  }, true);
  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest && e.target.closest('#page-import-seed .ds-link');
    if (b && /Paste/.test(b.textContent)) setTimeout(function () { call(function () { D.clearSeedClipboard(); }); }, 800);
  }, true);

  function hideNewWords() {
    var pg = $('page-create'), g = $('seed-display');
    if (pg && g && pg.classList.contains('dsk-seed') && g.querySelector('.stxt')) {
      pg.classList.add('ds-hidden');
      var h = $('ds-hide'); if (h && h.querySelector('span')) h.querySelector('span').textContent = 'Show words';
    }
    blurSecrets();
  }
  ['seed-display', 'seed-view'].forEach(function (id) {
    var g = $(id); if (g) new MutationObserver(hideNewWords).observe(g, { childList: true });
  });
  var showArmed = 0;
  document.addEventListener('click', async function (e) {
    var h = e.target && e.target.closest && e.target.closest('#ds-hide');
    var pg = $('page-create');
    if (!h || !pg || !pg.classList.contains('ds-hidden')) return;   // only when about to show
    if (Date.now() - showArmed < 8000) { showArmed = 0; return; }
    e.stopImmediatePropagation(); e.preventDefault();
    var apps = await captureWarning();
    if (apps.length) { showArmed = Date.now(); note(captureText(apps) + ' Click Show words again to show them anyway.', 8000); return; }
    showArmed = Date.now(); h.click();
  }, true);

  var seedSheetTimer = null;
  wrap('_revealSeedAfterAuth', async function (orig, a) {
    var r = await orig.apply(this, a);
    var sh = $('sh-seed');
    if (sh && sh.classList.contains('open')) {
      var apps = await captureWarning();
      var w = $('pv-cap-warn');
      if (!w) { w = document.createElement('div'); w.id = 'pv-cap-warn'; w.style.cssText = 'color:var(--coral);font-size:12.5px;line-height:1.5;margin:-8px 0 14px'; var sv = $('seed-view'); if (sv) sv.parentNode.insertBefore(w, sv); }
      w.textContent = apps.length ? '\u26a0 ' + captureText(apps) : '';
      blurSecrets();
      clearTimeout(seedSheetTimer);
      seedSheetTimer = setTimeout(function () { if (sh.classList.contains('open')) { closeSheet('sh-seed'); note('Seed phrase hidden after 2 minutes'); } }, 120000);
    }
    return r;
  });

  function quiz(done) {
    var words = String((typeof curWallet !== "undefined" && curWallet && curWallet.mnemonic) || '').trim().split(/\s+/);
    if (words.length < 12) return done();
    var pos = P.quizPositions(words.length, 4, function () { var u = new Uint32Array(1); crypto.getRandomValues(u); return u[0] / 4294967296; });
    var ov = $('pv-quiz'); if (ov) ov.remove();
    ov = document.createElement('div'); ov.id = 'pv-quiz';
    ov.style.cssText = 'position:fixed;inset:0;z-index:320;background:rgba(5,7,15,.97);display:flex;align-items:center;justify-content:center';
    var box = document.createElement('div'); box.id = 'pv-quiz-box';
    box.style.cssText = 'width:100%;max-width:460px;padding:28px;background:var(--card,#10142A);border:1px solid var(--border);border-radius:20px';
    var h = document.createElement('div'); h.style.cssText = 'font-size:22px;font-weight:700;margin-bottom:6px'; h.textContent = 'Check your backup';
    var sub = document.createElement('div'); sub.style.cssText = 'font-size:13.5px;color:var(--muted);line-height:1.5;margin-bottom:18px';
    sub.textContent = 'Type these words from the paper you wrote them on. This makes sure your backup is complete before the wallet holds any funds.';
    box.appendChild(h); box.appendChild(sub);
    var ins = pos.map(function (p) {
      var row = document.createElement('label'); row.style.cssText = 'display:flex;align-items:center;gap:12px;margin-bottom:10px';
      var n = document.createElement('span'); n.style.cssText = 'width:70px;color:var(--muted);font-size:13px'; n.textContent = 'Word ' + (p + 1);
      var i = document.createElement('input'); i.type = 'text'; i.autocomplete = 'off'; i.spellcheck = false; i.setAttribute('autocapitalize', 'off'); i.style.margin = '0';
      row.appendChild(n); row.appendChild(i); box.appendChild(row); return i;
    });
    var msg = document.createElement('div'); msg.style.cssText = 'min-height:20px;font-size:13px;color:var(--coral);margin:6px 0 10px';
    var bar = document.createElement('div'); bar.style.cssText = 'display:flex;gap:10px';
    var back = document.createElement('button'); back.className = 'btn btn-s'; back.textContent = 'Back to the words';
    var ok = document.createElement('button'); ok.className = 'btn btn-p'; ok.textContent = 'Continue';
    bar.appendChild(back); bar.appendChild(ok); box.appendChild(msg); box.appendChild(bar);
    ov.appendChild(box); document.body.appendChild(ov);
    function close() { ins.forEach(function (i) { i.value = ''; }); ov.remove(); }
    back.addEventListener('click', close);
    function check() {
      if (P.quizOk(words, pos, ins.map(function (i) { return i.value; }))) { close(); verified = true; done(); }
      else { msg.textContent = 'One or more words don\u2019t match. Check your paper, or go back to the words.'; }
    }
    ok.addEventListener('click', check);
    ins.forEach(function (i, k) { i.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); if (k < ins.length - 1) ins[k + 1].focus(); else check(); } }); });
    blurSecrets();
    setTimeout(function () { ins[0].focus(); }, 50);
  }
  wrap('goSetupPin', function (orig, a) {
    var self = this;
    var pg = $('page-create');
    var bk = document.querySelector('#page-setup-pin .ds-back'), kk = document.querySelector('#page-setup-pin .ds-k');
    if (bk) bk.setAttribute('data-act', newSeed ? "goPage('page-create')" : "goPage('page-import-seed')");
    if (kk) kk.textContent = newSeed ? 'New wallet' : 'Import wallet';
    if (newSeed && !verified && pg && !pg.classList.contains('hidden')) return quiz(function () { orig.apply(self, a); });
    return orig.apply(this, a);
  });

  var addrSrc = '', swapped = '', lookArmed = '';
  wrap('openSend', function (orig, a) {
    var r = orig.apply(this, a);
    addrSrc = ''; swapped = ''; lookArmed = '';
    call(function () { D.clipWatch && D.clipWatch(true); });
    return r;
  });
  wrap('closeSheet', function (orig, a) {
    if (a[0] === 'sh-send') call(function () { D.clipWatch && D.clipWatch(false); });
    if (a[0] === 'sh-seed') clearTimeout(seedSheetTimer);
    return orig.apply(this, a);
  });
  function sendStatus(t) { var st = $('send-status'); if (st) { st.textContent = t; st.style.color = 'var(--coral)'; } }
  var sa = $('send-addr');
  if (sa) {
    sa.addEventListener('paste', function (e) {
      addrSrc = 'paste';
      var t = (e.clipboardData && e.clipboardData.getData('text')) || '';
      t = t.trim();
      if (!P.isAddress(t) || !D.clipCheck) return;
      D.clipCheck(t).then(function (r) {
        if (r && r.swapped) {
          swapped = t; sa.value = '';
          sendStatus('\u26a0 Your clipboard switched to a different address right after you copied. Clipboard-hijacking malware does this. Nothing was sent. Scan a QR code or check this computer for malware.');
        }
      }).catch(function () {});
    });
    sa.addEventListener('input', function (e) { if (!e.isTrusted) addrSrc = 'book'; else if (e.inputType && e.inputType !== 'insertFromPaste') addrSrc = 'typed'; });
  }
  function knownAddrs() {
    var k = [];
    call(function () { abLoad().forEach(function (c) { k.push({ address: c.a, name: c.n }); }); });
    call(function () { _subStore().list.forEach(function (x) { k.push({ address: x.a, name: 'your address' }); }); });
    if (W.wallet && W.wallet.address) k.push({ address: W.wallet.address, name: 'your address' });
    return k;
  }
  wrap('doSend', function (orig, a) {
    var addr = (($('send-addr') || {}).value || '').trim();
    if (swapped && addr === swapped) { sendStatus('\u26a0 This address replaced the one you copied. Nothing was sent.'); return; }
    var known = knownAddrs();
    var look = P.lookalike(addr, known);
    if (look && lookArmed !== addr) {
      var who = known.filter(function (k) { return k.address === look; })[0];
      lookArmed = addr;
      sendStatus('\u26a0 This address starts or ends like ' + ((who && who.name) || 'a saved address') + ' (' + look.slice(0, 12) + '\u2026' + look.slice(-6) + ') but is different. Lookalike addresses are a common theft trick. Check every character. Press Send again only if you are sure.');
      return;
    }
    return orig.apply(this, a);
  });
  wrap('_scBioShow', function (orig, a) {
    var r = orig.apply(this, a);
    var box = $('sc-addr'), addr = _sendPending && _sendPending.addr;
    if (!addr || !box) return r;
    var known = knownAddrs();
    box.textContent = '';
    var g = P.addrGroups(addr), head = addr.slice(0, 6 + 6), tail = addr.slice(-6);
    var bold = document.createElement('b'); bold.style.color = 'var(--light,#fff)'; bold.textContent = head;
    var mid = document.createElement('span'); mid.style.opacity = '.7'; mid.textContent = ' ' + P.addrGroups(addr.slice(12, -6)).join(' ') + ' ';
    var bt = document.createElement('b'); bt.style.color = 'var(--light,#fff)'; bt.textContent = tail;
    box.appendChild(bold); box.appendChild(mid); box.appendChild(bt);
    if (g.length && addrSrc === 'paste') {
      var s = $('sc-sub'); if (s) s.textContent = 'You pasted this address. Compare the first and last characters with where you copied it from: malware can swap addresses on the clipboard.';
    }
    if (known.some(function (k) { return k.address === addr && k.name === 'your address'; })) {
      var s2 = $('sc-sub'); if (s2) s2.textContent = 'This is one of your own addresses: the funds stay in this wallet.';
    }
    return r;
  });

  function hidden() { return call(function () { return _balHidden(); }) === true; }
  function paintRow() {
    var d = $('pv-hide-dot'), k = $('pv-hide-knob'), s = $('pv-hide-sub');
    if (d) d.style.background = hidden() ? 'var(--accent)' : 'var(--dim)';
    if (k) k.style.left = hidden() ? '18px' : '2px';
    if (s) s.textContent = hidden() ? 'On \u00b7 amounts show as \u2022\u2022\u2022\u2022\u2022\u2022' : 'Off \u00b7 Control+Shift+H toggles';
  }
  wrap('toggleHideBal', function (orig, a) { var r = orig.apply(this, a); paintRow(); return r; });
  document.addEventListener('keydown', function (e) {
    if (e.ctrlKey && e.shiftKey && (e.key === 'H' || e.key === 'h') && !_locked && W.wallet) { e.preventDefault(); toggleHideBal(); }
  });
  function addRow() {
    if ($('pv-hide-row')) return;
    var row = document.createElement('div'); row.className = 'si2'; row.id = 'pv-hide-row';
    row.innerHTML = '<div class="sii"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10 10 0 0 1 12 20c-7 0-11-8-11-8a18 18 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9 9 0 0 1 12 4c7 0 11 8 11 8a18 18 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg></div>' +
      '<div style="flex:1"><div style="font-size:15px;font-weight:600">Hide Balances</div><div id="pv-hide-sub" style="font-size:12px;color:var(--muted);margin-top:2px"></div></div>' +
      '<div id="pv-hide-dot" style="width:36px;height:20px;border-radius:10px;background:var(--dim);position:relative;transition:.3s;flex-shrink:0"><div id="pv-hide-knob" style="position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:white;transition:.3s"></div></div>';
    row.addEventListener('click', function () { toggleHideBal(); });
    var grp = null;
    document.querySelectorAll('#m-set .m-grp').forEach(function (g) { var h = g.querySelector('.m-gh'); if (h && /^Privacy/.test(h.textContent)) grp = g; });
    var host = grp || document.querySelector('#page-settings .scroll');
    if (!host) return;
    if (grp) grp.appendChild(row); else host.insertBefore(row, host.firstChild);
    paintRow();
  }
  addRow(); setTimeout(addRow, 1500); setTimeout(addRow, 5000);
  }
})();
