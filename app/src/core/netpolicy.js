'use strict';
// Where the page's own outside requests (the two fiat-rate APIs) go, as Electron proxy settings.
//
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

module.exports = { proxyPlan, DEAD };
