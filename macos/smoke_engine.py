# The engine on its own: sandbox, create, wrong password, reopen, restore. No network.
import json
import os
import platform
import subprocess
import sys
import tempfile
import threading

ENGINE, VERSION = sys.argv[1], sys.argv[2]


class Engine:
    def __init__(self, path, folder):
        cmd = [path]
        if platform.machine() == "arm64" and "x86_64" in subprocess.run(
                ["lipo", "-archs", path], capture_output=True, text=True).stdout:
            cmd = ["arch", "-x86_64", path]
        self.translated = cmd[0] == "arch"
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                  env={"AEOLUS_WALLET_DIR": folder})
        self.next_id = 0
        self.ready = self.timed(120, self.read)

    def timed(self, seconds, work):
        timer = threading.Timer(seconds, self.p.kill)
        timer.start()
        try:
            return work()
        finally:
            timer.cancel()

    def read(self):
        line = self.p.stdout.readline()
        if not line:
            raise SystemExit("engine exited (status %s)" % self.p.wait())
        return json.loads(line)

    def ask(self, method, **params):
        self.next_id += 1
        self.p.stdin.write(json.dumps({"id": self.next_id, "m": method, "p": params}) + "\n")
        self.p.stdin.flush()

        def answer():
            while True:
                msg = self.read()
                if msg.get("id") == self.next_id:
                    return msg
        return self.timed(300, answer)

    def call(self, method, **params):
        msg = self.ask(method, **params)
        if not msg.get("ok"):
            raise SystemExit("%s failed: %s" % (method, msg.get("e")))
        return msg["r"]

    def close(self):
        self.p.stdin.close()
        if self.p.wait(timeout=30) != 0:
            raise SystemExit("the engine did not end cleanly")


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        raise SystemExit(1)


with tempfile.TemporaryDirectory() as top:
    top = os.path.realpath(top)
    folder = os.path.join(top, "wallet")
    os.mkdir(folder)
    a, b, outside = os.path.join(folder, "a"), os.path.join(folder, "b"), os.path.join(top, "outside")
    e = Engine(ENGINE, folder)
    d = e.ready["d"]
    print("ready: " + json.dumps(d))
    check(d["version"] == "zephyr-wallet-ffi " + VERSION and d["network"] == "mainnet", "version " + VERSION + ", mainnet")
    sb = d["sandbox"]
    if e.translated and sb["dumpable"] is not False:
        print("  note  debugger protection can't be checked under Rosetta")
    else:
        check(sb["dumpable"] is False, "debugger attach denied (PT_DENY_ATTACH)")
    check(sb["coreLimitZero"] is True and sb["crashHandler"] is True, "no core dumps")
    check(sb["seatbelt"] is True, "Seatbelt profile")
    check(e.call("selftest")["ok"] is True, "self-test")

    seed = e.call("keys", file=a, password="first")
    check(e.ask("open", file=a, password="wrong").get("c") == 9, "wrong password refused")
    e.call("open", file=a, password="first")
    check(e.call("info")["address"] == seed["address"], "wallet reopened, same address")
    e.call("create", file=b, password="second", mnemonic=seed["mnemonic"], restoreHeight=500)
    check(e.call("info")["address"] == seed["address"], "restored from the seed, same address")
    check(e.call("node")["restoreHeight"] == 500, "start height kept")
    check(not e.ask("create", file=outside, password="x", mnemonic=seed["mnemonic"], restoreHeight=0)["ok"]
          and not os.path.exists(outside), "no wallet outside its folder")
    e.close()
print("engine smoke test passed")
