(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AeolusPrivacy = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ADDR_RE = /ZEPH[1-9A-HJ-NP-Za-km-z]{86,116}/g;
  var ADDR_ONE = /^ZEPH[1-9A-HJ-NP-Za-km-z]{86,116}$/;
  var SEED_RE = /\b(?:[a-z]{3,12}[ \t,]+){11,}[a-z]{3,12}\b/gi;
  // key=value, key: value and JSON ("key":"value"); the key may carry a prefix (unlocked_balance, W.pin)
  var SECRET_KV = /([A-Za-z_.]*?(?:pin|pass(?:word|phrase)?|seed|mnemonic|words|view_?key|spend_?key|secret|private_?key))(["']?)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s,;)\]}]+)/gi;
  var AMOUNT_KV = /([A-Za-z_]*?(?:amount|amt|bal|balance|balances|newBal|delta|net|fee|value|total))(["']?)\s*[=:]\s*["']?-?[0-9]+(?:[.,][0-9]+)*(?:[eE][+-]?[0-9]+)?["']?/gi;
  var AMOUNT_TXT = /-?\b[0-9][0-9,]*(?:\.[0-9]+)?\s*(ZPH|ZSD|ZRS|ZYS|ZEPH)\b/g;
  var BAL_RE = /\b(ZPH|ZSD|ZRS|ZYS)\s*=\s*-?[0-9][0-9.eE+-]*/g;

  function redact(s) {
    s = String(s == null ? '' : s);
    return s
      .replace(SEED_RE, '[seed redacted]')
      .replace(ADDR_RE, function (a) { return a.slice(0, 4) + '…[address]'; })
      .replace(/\b[0-9a-fA-F]{64,}\b/g, '[hex64]')
      .replace(/\b[0-9a-fA-F]{8}\.\.\.[0-9a-fA-F]{6}\b/g, '[txid]')
      .replace(/\b(?:0x)?[0-9a-fA-F]{16,63}\b/g, '[hex]')
      .replace(/\b[a-z2-7]{16,56}\.onion\b/gi, '[onion]')
      .replace(/(\bTor |Chrome\/)?\b(?:\d{1,3}\.){3}\d{1,3}\b/g, function (m, version) { return version ? m : '[ip]'; })
      .replace(/\b(?:[0-9a-fA-F]{1,4}:){4,7}[0-9a-fA-F]{1,4}\b/g, '[ip]')
      .replace(/\b[1-9A-HJ-NP-Za-km-z]{50,}\b/g, '[b58]')
      .replace(SECRET_KV, function (_m, k, q) { return k + q + ':[redacted]'; })
      .replace(AMOUNT_KV, function (m, k, q) { return k + q + ':•'; })
      .replace(/(["'](?:ZPH|ZSD|ZRS|ZYS|ZEPH)["']\s*:\s*)["']?-?\d[\d.]*(?:e[+-]?\d+)?["']?/gi, '$1"•"')
      .replace(/\b\d+ atoms\b/g, '• atoms')
      .replace(/\bfee \d[\d.]*/g, 'fee •')
      .replace(/\bZEPH\w{1,8}\.\.\.\w{4,8}\b/g, '[address]')
      .replace(AMOUNT_TXT, function (m, a) { return '• ' + a; })
      .replace(BAL_RE, function (m, k) { return k + '=•'; });
  }

  function looksLikeSeed(s) {
    var w = String(s || '').trim().split(/\s+/);
    if (w.length < 12 || w.length > 30) return false;
    return w.every(function (x) { return /^[a-z]{3,12}$/.test(x); });
  }

  function isAddress(a) { return ADDR_ONE.test(String(a || '').trim()); }

  function addrGroups(a) { return String(a || '').replace(/\s+/g, '').match(/.{1,4}/g) || []; }

  function lookalike(addr, known) {
    addr = String(addr || '').trim();
    if (!isAddress(addr)) return null;
    var h = addr.slice(6, 12), t = addr.slice(-6);
    for (var i = 0; i < (known || []).length; i++) {
      var k = String((known[i] && (known[i].address || known[i])) || '').trim();
      if (!k || k === addr || !isAddress(k)) continue;
      if (k.slice(6, 12) === h || k.slice(-6) === t) return k;
    }
    return null;
  }

  function clipSwapped(hist, pasted, windowMs) {
    windowMs = windowMs || 2000;
    pasted = String(pasted || '').trim();
    if (!isAddress(pasted)) return false;
    var h = (hist || []).filter(function (x) { return x && typeof x.text === 'string'; });
    for (var i = h.length - 1; i > 0; i--) {
      if (h[i].text.trim() !== pasted) continue;
      var prev = h[i - 1];
      if (isAddress(prev.text.trim()) && prev.text.trim() !== pasted && h[i].t - prev.t <= windowMs) return true;
    }
    return false;
  }

  function quizPositions(n, k, rnd) {
    rnd = rnd || Math.random;
    n = n | 0; k = Math.min(k | 0, n);
    var pool = [], out = [];
    for (var i = 0; i < n; i++) pool.push(i);
    for (var j = 0; j < k; j++) { var r = Math.floor(rnd() * pool.length); out.push(pool.splice(r, 1)[0]); }
    return out.sort(function (a, b) { return a - b; });
  }

  function quizOk(words, pos, answers) {
    words = Array.isArray(words) ? words : String(words || '').trim().split(/\s+/);
    if (!pos || !pos.length || !answers || answers.length !== pos.length) return false;
    for (var i = 0; i < pos.length; i++) {
      if (String(answers[i] || '').trim().toLowerCase() !== String(words[pos[i]] || '').toLowerCase()) return false;
    }
    return true;
  }

  var CAPTURE = {
    OBS: 'OBS Studio', obs: 'OBS Studio', 'QuickTime Player': 'QuickTime Player', screencapture: 'Screenshot', screencaptureui: 'Screenshot',
    ScreenFlow: 'ScreenFlow', Loom: 'Loom', 'CleanShot X': 'CleanShot X', Kap: 'Kap',
    'zoom.us': 'Zoom', MSTeams: 'Microsoft Teams', 'Microsoft Teams': 'Microsoft Teams', Slack: 'Slack', Discord: 'Discord',
    Skype: 'Skype', Webex: 'Webex', FaceTime: 'FaceTime', AnyDesk: 'AnyDesk', TeamViewer: 'TeamViewer', RustDesk: 'RustDesk',
    ScreensharingAgent: 'macOS Screen Sharing',
  };
  function captureApps(names) {
    var seen = {}, out = [];
    (names || []).forEach(function (n) {
      n = String(n || '').trim();
      var hit = Object.prototype.hasOwnProperty.call(CAPTURE, n) ? CAPTURE[n] : null;
      if (hit && !seen[hit]) { seen[hit] = 1; out.push(hit); }
    });
    return out;
  }

  return { redact: redact, looksLikeSeed: looksLikeSeed, isAddress: isAddress, addrGroups: addrGroups, lookalike: lookalike,
    clipSwapped: clipSwapped, quizPositions: quizPositions, quizOk: quizOk, captureApps: captureApps };
});
