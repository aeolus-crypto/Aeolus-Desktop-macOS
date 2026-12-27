# The wallet library on its own: create, wrong password, reopen, restore. No network.
import ctypes as C
import json
import os
import sys
import tempfile

LIB, VERSION = sys.argv[1], sys.argv[2]


class Buf(C.Structure):
    _fields_ = [("ptr", C.c_void_p), ("len", C.c_size_t)]


z = C.CDLL(LIB)
z.zephyr_wallet_new.restype = C.c_uint64
z.zephyr_wallet_version.restype = C.c_char_p
z.zephyr_wallet_dispatch.restype = Buf
z.zephyr_wallet_dispatch.argtypes = [C.c_uint64, C.c_char_p, C.c_size_t, C.c_char_p, C.c_size_t]
z.zephyr_wallet_buf_free.argtypes = [Buf]
z.zephyr_wallet_destroy.argtypes = [C.c_uint64]


def call(h, method, **params):
    p = json.dumps(params).encode()
    b = z.zephyr_wallet_dispatch(h, method.encode(), len(method), p, len(p))
    try:
        r = json.loads(C.string_at(b.ptr, b.len))
    finally:
        z.zephyr_wallet_buf_free(b)
    assert r["schema_version"] == 1, "schema"
    return r


def ok(h, method, **params):
    r = call(h, method, **params)
    if not r["ok"]:
        raise SystemExit("%s failed: %s" % (method, r["error"]))
    return r["result"]


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        raise SystemExit(1)


check(z.zephyr_wallet_version().decode() == VERSION, "version " + VERSION)
with tempfile.TemporaryDirectory() as d:
    def cfg(name):
        return {"network": "mainnet", "wallet_path": os.path.join(d, name)}

    a = z.zephyr_wallet_new()
    check(a != 0, "handle")
    made = ok(a, "create", config=cfg("a"), password="first", restore_height=1000)
    check(made["primary_address"].startswith("ZEPHYR") and len(made["mnemonic"].split()) == 25, "wallet created")
    check(os.stat(os.path.join(d, "a")).st_mode & 0o777 == 0o600, "file readable by its owner only")
    b = z.zephyr_wallet_new()
    r = call(b, "open", config=cfg("a"), password="first")
    check(not r["ok"] and r["error"]["code"] == 10, "a second open of the same file is refused")
    ok(a, "close")
    r = call(b, "open", config=cfg("a"), password="wrong")
    check(not r["ok"] and r["error"]["code"] == 9, "wrong password refused")
    r = ok(b, "open", config=cfg("a"), password="first")
    check(r["primary_address"] == made["primary_address"] and r["restore_height"] == 1000, "reopened, same address and height")
    ok(b, "close")
    r = ok(a, "restore", config=cfg("b"), password="other", mnemonic=made["mnemonic"], restore_height=500)
    check(r["primary_address"] == made["primary_address"], "restored from the seed, same address")
    r = call(b, "restore", config=cfg("b"), password="x", mnemonic=made["mnemonic"], restore_height=0)
    check(not r["ok"] and r["error"]["code"] == 7, "an existing file is never replaced")
    ok(a, "close")
    z.zephyr_wallet_destroy(a)
    z.zephyr_wallet_destroy(b)
print("library smoke test passed")
