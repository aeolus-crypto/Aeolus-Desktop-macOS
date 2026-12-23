"""Offline smoke test of a built aeolus-engine over its JSON-lines protocol.

Checks the ready event and its macOS sandbox report, the slow-hash known answers, and a wallet
round trip: create in memory, export, close, reopen from the export, same address. No network.
Usage: python3 -I macos/smoke_engine.py path/to/aeolus-engine
"""
import json
import platform
import subprocess
import sys
import threading

ENGINE = sys.argv[1]
PASSWORD = "smoke-test-only-not-a-wallet"


class Engine:
    def __init__(self, path):
        cmd = [path]
        if platform.machine() == "arm64" and "x86_64" in subprocess.run(
                ["lipo", "-archs", path], capture_output=True, text=True).stdout:
            cmd = ["arch", "-x86_64", path]
        self.translated = cmd[0] == "arch"
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.next_id = 0
        timer = threading.Timer(120, self.p.kill)
        timer.start()
        try:
            self.ready = self.read()
        finally:
            timer.cancel()

    def read(self):
        line = self.p.stdout.readline()
        if not line:
            raise SystemExit("engine exited (status %s)" % self.p.wait())
        return json.loads(line)

    def call(self, method, params=None, timeout=300):
        self.next_id += 1
        self.p.stdin.write(json.dumps({"id": self.next_id, "m": method, "p": params or {}}) + "\n")
        self.p.stdin.flush()
        timer = threading.Timer(timeout, self.p.kill)
        timer.start()
        try:
            while True:
                msg = self.read()
                if msg.get("id") == self.next_id:
                    if not msg.get("ok"):
                        raise SystemExit("%s failed: %s" % (method, msg.get("e")))
                    return msg.get("r")
        finally:
            timer.cancel()

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=30)


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        raise SystemExit(1)


e = Engine(ENGINE)
d = e.ready.get("d", {})
print("ready: version %s, sandbox %s" % (d.get("version"), json.dumps(d.get("sandbox"))))
check(e.ready.get("ev") == "ready", "ready event")
sb = d.get("sandbox", {})
if e.translated and sb.get("dumpable") is not False:
    print("  note  debugger protection can't be checked under Rosetta")
else:
    check(sb.get("dumpable") is False, "debugger attach denied (PT_DENY_ATTACH)")
check(sb.get("coreLimitZero") is True, "core dumps off")
check(sb.get("crashHandler") is True, "crash handler")
check(sb.get("seatbelt") is True, "Seatbelt profile (no exec)")

st = e.call("selftest")
check(st.get("ok") is True, "slow-hash known answers (%s failed)" % st.get("failed"))

e.call("create", {"config": json.dumps({"password": PASSWORD, "networkType": 0, "language": "English"})})
info = e.call("info")
address = info.get("primaryAddress") or info.get("address")
check(bool(address), "wallet created in memory")
data = e.call("get_data", {"password": PASSWORD})
e.call("close")
e.call("open_data", {"password": PASSWORD, "keys": data["keys"], "cache": data.get("cache", "")})
info2 = e.call("info")
check((info2.get("primaryAddress") or info2.get("address")) == address, "reopened from export, same address")
e.call("close")
e.close()
print("smoke test passed")
