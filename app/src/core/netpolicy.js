'use strict';
//   'all'    Tor's SOCKS port when Tor is ON; otherwise a dead proxy (127.0.0.1:9, a privileged
//            port no ordinary program can take over), so nothing leaves directly while Tor starts
//            or after it drops. Chromium hands socks5 host names to the proxy (remote DNS).
//   'onion'  Tor's SOCKS port whenever Tor is ON (it runs for the onion node), else direct.
//   'off'    direct.

const DEAD = { proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' };

function proxyPlan(mode, torStatus, socksPort) {
  const torUp = torStatus === 'ON' && Number.isInteger(socksPort) && socksPort > 0 && socksPort < 65536;
  const viaTor = { proxyRules: 'socks5://127.0.0.1:' + socksPort, proxyBypassRules: '<-loopback>' };
  if (mode === 'all') return torUp ? viaTor : { ...DEAD };
  if (mode === 'onion' && torUp) return viaTor;
  if (mode === 'off' || mode === 'onion') return { mode: 'direct' };
  return { ...DEAD };
}

/** The Tor choice. Until the settings can be read it is 'all', so a read error never sends traffic out directly. */
function torModeReader(settings) {
  let last = null;
  const mode = () => {
    if (last) return last;
    let m;
    try { m = settings.get('tor_mode'); } catch (_) { return 'all'; }
    last = m === 'onion' || m === 'all' ? m : 'off';
    return last;
  };
  mode.chosen = (m) => { last = m; };
  return mode;
}

module.exports = { proxyPlan, torModeReader };
