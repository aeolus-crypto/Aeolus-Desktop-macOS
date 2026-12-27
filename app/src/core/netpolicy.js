'use strict';

const DEAD = { proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' };

function proxyPlan(mode, torStatus, socksPort) {
  const torUp = torStatus === 'ON' && Number.isInteger(socksPort) && socksPort > 0 && socksPort < 65536;
  const viaTor = { proxyRules: 'socks5://127.0.0.1:' + socksPort, proxyBypassRules: '<-loopback>' };
  if (mode === 'all') return torUp ? viaTor : { ...DEAD };
  if (mode === 'onion' && torUp) return viaTor;
  if (mode === 'off' || mode === 'onion') return { mode: 'direct' };
  return { ...DEAD };
}

/* never direct on a read error */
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
