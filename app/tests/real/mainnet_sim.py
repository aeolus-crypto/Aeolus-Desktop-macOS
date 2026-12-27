# A small stand-in for a mainnet node: blocks 899500 up to a tip, with coins for one wallet. For tests only.
#   mainnet_sim.py <address>  <view secret>     needs pynacl and pycryptodome
# The pricing records are not signed: it can be scanned, not spent from.
import http.server
import json
import struct
import sys
import time

import nacl.bindings as nb
from Crypto.Hash import keccak

BASE, TIP, FIRST_OUT = 899500, 902600, 5_000_000
COIN = 10 ** 12
PAY = {900010: [5 * COIN], 900050: [2 * COIN, 3 * COIN], 900700: [COIN], 901500: [7 * COIN]}
L = 2 ** 252 + 27742317777372353535851937790883648493
HP = bytes.fromhex("8b655970153799af2aeadc9ff1add0ea6c7251d54154cfa92c173a0dd39c1f94")
SIG = b"\x01\x11\x01\x01\x01\x01\x02\x01\x01"
NOW = int(time.time())

add = nb.crypto_core_ed25519_add
G = nb.crypto_scalarmult_ed25519_base_noclamp
mul = nb.crypto_scalarmult_ed25519_noclamp


def K(b):
    return keccak.new(digest_bits=256, data=b).digest()


def sc(n):
    return (n % L).to_bytes(32, "little")


def Hs(b):
    return sc(int.from_bytes(K(b), "little"))


def varint(n):
    o = b""
    while n >= 128:
        o += bytes([n & 127 | 128])
        n >>= 7
    return o + bytes([n])


def spend_key(address):
    abc = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    size = [0, 0, 1, 2, 0, 3, 4, 5, 0, 6, 7, 8]
    raw = b""
    for i in range(0, len(address), 11):
        n, part = 0, address[i:i + 11]
        for c in part:
            n = n * 58 + abc.index(c)
        raw += n.to_bytes(size[len(part)], "big")
    assert K(raw[:-4])[:4] == raw[-4:], "address checksum"
    return raw[-68:-36]


class U8(int):
    pass


# the binary format of the node's .bin calls
def size(n):
    return struct.pack("<B", n << 2) if n < 64 else struct.pack("<H", n << 2 | 1) if n < 16384 else struct.pack("<I", n << 2 | 2)


def section(d):
    return size(len(d)) + b"".join(bytes([len(k)]) + k.encode() + entry(v) for k, v in d.items())


def raw(v):
    if isinstance(v, bool):
        return 11, bytes([v])
    if isinstance(v, U8):
        return 8, bytes([v])
    if isinstance(v, int):
        return 5, struct.pack("<Q", v)
    if isinstance(v, str):
        v = v.encode()
    if isinstance(v, bytes):
        return 10, size(len(v)) + v
    return 12, section(v)


def entry(v):
    if isinstance(v, list):
        return bytes([(raw(v[0])[0] if v else 12) | 0x80]) + size(len(v)) + b"".join(raw(x)[1] for x in v)
    t, b = raw(v)
    return bytes([t]) + b


def decode(b):
    p = len(SIG)

    def length():
        nonlocal p
        n = [1, 2, 4, 8][b[p] & 3]
        v = int.from_bytes(b[p:p + n], "little") >> 2
        p += n
        return v

    def value(t):
        nonlocal p
        if t & 0x80:
            return [value(t & 0x7F) for _ in range(length())]
        if t == 12:
            return read()
        n = length() if t == 10 else {11: 1, 8: 1, 7: 2, 6: 4, 5: 8, 1: 8, 2: 4, 3: 2, 4: 1, 9: 8}[t]
        r = b[p:p + n]
        p += n
        return r if t == 10 else int.from_bytes(r, "little")

    def read():
        nonlocal p
        d = {}
        for _ in range(length()):
            n = b[p]
            k = b[p + 1:p + 1 + n].decode()
            t = b[p + 1 + n]
            p += n + 2
            d[k] = value(t)
        return d

    return read()


class Chain:
    def __init__(self, view_secret, spend_pub):
        self.ids, self.blocks, self.outs, self.per = {}, {}, [], {}
        A = G(view_secret)
        for h in range(BASE, TIP):
            r = Hs(b"r%d" % h)
            D = mul(sc(8 * int.from_bytes(r, "little")), A)
            vout, index = b"", []
            coins = [(a, True) for a in PAY.get(h, [])] + [(COIN + i, False) for i in range(3)]
            for i, (a, own) in enumerate(coins):
                P = add(G(Hs(D + varint(i))), spend_pub) if own else G(Hs(b"o%d,%d" % (h, i)))
                vout += varint(a) + b"\x02" + P + b"\x03ZPH" + K(b"view_tag" + D + varint(i))[:1]
                index.append(FIRST_OUT + len(self.outs))
                self.outs.append((P, add(G(sc(1)), mul(sc(a), HP)), h))
            self.per[h] = len(coins)
            prefix = (varint(3) + varint(h + 60) + varint(1) + b"\xff" + varint(h) + varint(len(coins)) + vout +
                      varint(33) + b"\x01" + G(r) + varint(0) * 3)
            txid = K(K(prefix) + K(b"\0") + bytes(32))
            head = varint(11) * 2 + varint(self.time(h)) + self.id(h - 1) + struct.pack("<I", h) + self.price(h)
            blob = head + txid + varint(1)
            self.ids[h] = K(varint(len(blob)) + blob)
            self.blocks[h] = (head + prefix + b"\0" + varint(0), index)
        self.low = None

    def time(self, h):
        return NOW - (TIP - 1 - h) * 120

    def id(self, h):
        return self.ids.get(h) or K(b"old%d" % h)

    def price(self, h):
        return struct.pack("<10Q", *[int(x * 10 ** 11) for x in (20, 20, 5, 5, 30, 30, 50, 50, 11)], self.time(h)) + b"\1" * 64

    def header(self, h):
        names = ["spot", "moving_average", "stable", "stable_ma", "reserve", "reserve_ma", "reserve_ratio", "reserve_ratio_ma",
                 "yield_price", "timestamp"]
        return dict(height=h, hash=self.id(h).hex(), prev_hash=self.id(h - 1).hex(), timestamp=self.time(h), major_version=11,
                    minor_version=11, difficulty=1, nonce=0, depth=TIP - 1 - h, reward=0, orphan_status=False, block_weight=5000,
                    long_term_weight=5000, num_txes=0, miner_tx_hash="0" * 64,
                    pricing_record=dict(zip(names, struct.unpack("<10Q", self.price(h)[:80])), signature="01" * 64))

    def info(self):
        return dict(height=TIP, target_height=0, nettype="mainnet", mainnet=True, testnet=False, stagenet=False, restricted=True,
                    status="OK", synchronized=True, version="", top_block_hash=self.id(TIP - 1).hex(), untrusted=False,
                    block_weight_limit=600000, block_weight_median=300000)

    def rpc(self, m, p):
        if m == "get_block_headers_range":
            return dict(status="OK", headers=[self.header(h) for h in range(p["start_height"], p["end_height"] + 1)])
        if m in ("getblockheaderbyheight", "get_block_header_by_height"):
            return dict(status="OK", block_header=self.header(p["height"]))
        if m in ("getlastblockheader", "get_last_block_header"):
            return dict(status="OK", block_header=self.header(TIP - 1))
        if m == "hard_fork_info":
            return dict(status="OK", version=11, enabled=True, earliest_height=536000, state=2, threshold=0, votes=0, voting=11, window=10080)
        if m == "get_fee_estimate":
            return dict(status="OK", fee=20000, fees=[20000, 80000, 320000, 4000000], quantization_mask=10000)
        if m == "get_info":
            return self.info()
        if m == "get_version":
            return dict(status="OK", version=(3 << 16) | 14, release=True, untrusted=False, current_height=TIP, target_height=0,
                        hard_forks=[dict(height=1, hf_version=1), dict(height=536000, hf_version=11)])
        return None

    def handle(self, path, b):
        ok = dict(status="OK", untrusted=False, credits=0, top_hash="")
        if path in ("/get_height", "/getheight"):
            return json.dumps(dict(height=TIP, hash=self.id(TIP - 1).hex(), **ok)).encode()
        if path in ("/get_info", "/getinfo"):
            return json.dumps(self.info()).encode()
        if path == "/json_rpc":
            q = json.loads(b)
            r = self.rpc(q["method"], q.get("params") or {})
            return json.dumps(dict(jsonrpc="2.0", id=q.get("id"), **(dict(result=r) if r else dict(error=dict(code=-1, message="x"))))).encode()
        if path in ("/gethashes.bin", "/get_hashes.bin"):
            ids = split(decode(b)["block_ids"])
            if self.low is None:
                self.low = [ids[-1]] + [K(b"old%d" % h) for h in range(1, BASE)]
            known = {v: h for h, v in list(enumerate(self.low)) + list(self.ids.items())}
            start = next((known[i] for i in ids if i in known), 0)
            found = b"".join(self.low[h] if h < BASE else self.ids[h] for h in range(start, min(start + 100000, TIP)))
            return SIG + section(dict(m_block_ids=found, start_height=start, current_height=TIP, **ok))
        if path == "/get_transaction_pool_hashes.bin":
            return json.dumps(ok).encode()
        if path in ("/get_blocks.bin", "/getblocks.bin"):
            ids = split(decode(b)["block_ids"])
            known = {v: h for h, v in self.ids.items()}
            start = next((known[i] for i in ids if i in known), None)
            if start is None:
                start = next(h for h in range(BASE - 1, BASE - 3000, -1) if self.id(h) in ids)
            hs = [h for h in range(start, min(start + 1000, TIP)) if h in self.blocks]
            indices = [dict(indices=[dict(indices=self.blocks[h][1])]) for h in hs]
            return SIG + section(dict(blocks=[dict(pruned=True, block=self.blocks[h][0], block_weight=5000) for h in hs],
                                      start_height=hs[0] if hs else start, current_height=TIP, output_indices=indices,
                                      asset_type_output_indices=indices, daemon_time=NOW, pool_info_extent=U8(0), **ok))
        print("unknown path", path, file=sys.stderr)
        return b"{}"


def split(ids):
    return [ids[i:i + 32] for i in range(0, len(ids), 32)]


address, view_secret = sys.argv[1:3]
chain = Chain(bytes.fromhex(view_secret), spend_key(address))


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_POST(self):
        out = chain.handle(self.path, self.rfile.read(int(self.headers.get("content-length", 0) or 0)))
        self.send_response(200)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = do_POST


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_address[1], flush=True)
server.serve_forever()
