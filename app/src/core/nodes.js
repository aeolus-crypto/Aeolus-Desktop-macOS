'use strict';
// The only nodes the app talks to: the page's BUILTIN_NODES (keep in sync with index.html,
// iOS NodeAllowlist.swift and the Android plugin's NODE_HOSTS).
//
// Every link to a node is encrypted:
//  - a .onion node is reached through Tor (end-to-end encrypted by the onion service protocol);
//  - every other node is reached over TLS, also when the page asks for its plain-http address:
//    the gateway upgrades it to the node's TLS port (TLS_PORTS) and never sends a byte in clear.

const ONION = 'aeolusapp73rry66dbykwbigrkxtreexlqckguc3n5ityz2znnrrlqyd.onion';

const NODES = [
  { name: 'Lateo SSL', url: 'https://node.lateo.dev:443' },
  { name: 'Lateo HTTP', url: 'http://node.lateo.dev:80' },
  { name: 'Zephyr Protocol', url: 'http://remote-node.zephyrprotocol.com:17767', alt: 'https://remote-node.zephyrprotocol.com:17767' },
  { name: 'HashVault', url: 'http://nodes.hashvault.pro:17767', alt: 'https://nodes.hashvault.pro:17767' },
  { name: 'Aeolus.Onion', url: 'http://' + ONION + ':17767', tor: true },
];

const TLS_PORTS = {
  'node.lateo.dev': { 80: 443, 443: 443 },
  'remote-node.zephyrprotocol.com': { 17767: 17767 },
  'nodes.hashvault.pro': { 17767: 17767 },
};

// The onion node's only port: the gateway refuses any other port on it.
const ONION_PORTS = new Set([17767]);

// How each clearnet node's TLS certificate is trusted. Nothing is ever learned silently:
//   'ca'         a valid CA chain for the host name, nothing else. Never pinned on first use, so a
//                network attacker can't get a self-signed key accepted on a first connection.
//   'ca-or-pin'  a valid CA chain, or a key listed in PINS, or a key the user approved by its
//                fingerprint (gateway.trustKey). An unknown key is refused and held for approval.
const TRUST = {
  'node.lateo.dev': 'ca',
  'remote-node.zephyrprotocol.com': 'ca-or-pin',
  'nodes.hashvault.pro': 'ca-or-pin',
};

// Shipped keys for nodes with self-signed certificates: 'host:tlsPort' -> [SHA-256 of the
// SubjectPublicKeyInfo (DER), base64]. Fill with app/scripts/node_pins.sh from a trusted network
// and keep a second key per node where the operator has one, so a key rotation doesn't break users.
const PINS = {
  'remote-node.zephyrprotocol.com:17767': [],
  'nodes.hashvault.pro:17767': [],
};

const HOSTS = new Set([...Object.keys(TLS_PORTS), ONION]);

/** 'ca' | 'ca-or-pin' for a clearnet node host ('ca' for anything not listed). */
function trustPolicy(host) { return TRUST[String(host || '').toLowerCase()] || 'ca'; }

/** The shipped keys for host:port (empty when none). */
function shippedPins(host, port) { return (PINS[String(host).toLowerCase() + ':' + Number(port)] || []).slice(); }

function isOnion(host) { return /\.onion$/i.test(String(host || '')); }

/** Parses and checks a node URL. Throws unless it is http(s) to an allowed host without user info. */
function check(url) {
  let u;
  try { u = new URL(String(url)); } catch (_) { throw new Error('bad url'); }
  const scheme = u.protocol.replace(':', '');
  if (scheme !== 'http' && scheme !== 'https') throw new Error('bad url');
  if (u.username || u.password) throw new Error('bad url');
  const host = u.hostname.toLowerCase();
  if (!HOSTS.has(host)) throw new Error('node not allowed: ' + host);
  if (isOnion(host) && scheme !== 'http') throw new Error('bad url');
  const port = Number(u.port || (scheme === 'https' ? 443 : 80));
  if (isOnion(host) && !ONION_PORTS.has(port)) throw new Error('node port not allowed: ' + port);
  if (!isOnion(host) && !(TLS_PORTS[host] && TLS_PORTS[host][port])) throw new Error('node port not allowed: ' + port);
  return { url: u, scheme, host, port, onion: isOnion(host) };
}

function upstream(url) {
  const c = check(url);
  if (c.onion) return { host: c.host, port: c.port, tls: false, onion: true };
  const map = TLS_PORTS[c.host] || {};
  const tlsPort = map[c.port];
  if (!tlsPort) throw new Error('no encrypted endpoint known for ' + c.host + ':' + c.port);
  return { host: c.host, port: tlsPort, tls: true, onion: false };
}

module.exports = { NODES, HOSTS, TLS_PORTS, ONION, ONION_PORTS, TRUST, PINS, isOnion, check, upstream, trustPolicy, shippedPins };
