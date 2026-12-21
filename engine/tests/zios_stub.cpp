// Test double for zephyr_ios.h: lets the engine's protocol layer (aeolus_engine_main.cpp) and its
// process hardening be built and tested without the Zephyr core. Never shipped.
//
// It echoes what reached the "core", so tests can check what the boundary let through, and has a few
// hooks: selftest probes the sandbox; validate_address "CRASH-SEGV"/"CRASH-ABORT"/"CRASH-THROW" crash
// the keys thread; info reports the last config, password and node the core received.
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <string>
#include <thread>

#include <errno.h>
#include <sched.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <unistd.h>

#include "zephyr_ios.h"

struct zios_wallet {
  std::string cfg, pw, keys, cache, daemon;
  zios_listener l{};
};

namespace {
char* dup(const std::string& s) {
  char* p = static_cast<char*>(std::malloc(s.size() + 1));
  std::memcpy(p, s.c_str(), s.size() + 1);
  return p;
}
std::string esc(const std::string& s) {
  std::string o;
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { o += '\\'; o += (char)c; }
    else if (c < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); o += b; }
    else o += (char)c;
  }
  return o;
}
#pragma GCC diagnostic ignored "-Winfinite-recursion"
__attribute__((noinline)) int recurse(int n) {
  volatile char buf[4096];
  buf[0] = (char)n;
  return recurse(n + 1) + buf[0];
}
std::string b(bool v) { return v ? "true" : "false"; }
}

extern "C" {

char* zios_selftest(int) {
  // Probes what the sandbox allows, from the keys thread (so seccomp's TSYNC/inheritance is covered).
  errno = 0;
  char* argv[] = {(char*)"/bin/true", nullptr};
  int ex = execve("/bin/true", argv, environ);
  int ex_errno = errno;
  long pt = ptrace(PTRACE_TRACEME, 0, nullptr, nullptr);
  int pt_errno = errno;
  int us = unshare(CLONE_NEWUSER);
  int us_errno = errno;
  int pk = socket(AF_PACKET, SOCK_RAW, 0);
  int pk_errno = errno;
  int in = socket(AF_INET, SOCK_STREAM, 0);
  if (in >= 0) close(in);
  bool thread_ok = false;
  std::thread([&] { thread_ok = true; }).join();
  struct rlimit rl{};
  getrlimit(RLIMIT_CORE, &rl);
  std::string r = "{\"ok\":true,\"probe\":{\"execBlocked\":" + b(ex == -1 && ex_errno == EPERM) +
                  ",\"ptraceBlocked\":" + b(pt == -1 && pt_errno == EPERM) +
                  ",\"unshareBlocked\":" + b(us == -1 && us_errno == EPERM) +
                  ",\"packetSocketBlocked\":" + b(pk == -1 && pk_errno == EAFNOSUPPORT) +
                  ",\"inetSocketAllowed\":" + b(in >= 0) + ",\"threadsWork\":" + b(thread_ok) +
                  ",\"dumpable\":" + std::to_string(prctl(PR_GET_DUMPABLE)) +
                  ",\"coreSoft\":" + std::to_string((long long)rl.rlim_cur) +
                  ",\"coreHard\":" + std::to_string((long long)rl.rlim_max) + "}}";
  return dup(r);
}
char* zios_diag_keys(void) { return dup("{}"); }
const char* zios_version(void) { return "stub-1"; }
void zios_free(char* s) {
  if (!s) return;
  std::memset(s, 0, std::strlen(s));
  std::free(s);
}
void zios_free_bytes(uint8_t* p, size_t n) {
  if (!p) return;
  std::memset(p, 0, n);
  std::free(p);
}
void zios_configure_logging(const char*, int) {}
void zios_set_log_level(int) {}

zios_wallet* zios_wallet_create(const char* cfg, char** err) {
  if (std::strstr(cfg, "FAIL")) { if (err) *err = dup("stub create failed"); return nullptr; }
  auto* w = new zios_wallet;
  w->cfg = cfg;
  return w;
}
zios_wallet* zios_wallet_open(const char*, const char*, int, char** err) {
  if (err) *err = dup("not in stub");
  return nullptr;
}
zios_wallet* zios_wallet_open_data(const char* pw, int, const uint8_t* k, size_t kl, const uint8_t* c, size_t cl, char**) {
  auto* w = new zios_wallet;
  w->pw = pw;
  w->keys.assign((const char*)k, kl);
  w->cache.assign((const char*)c, cl);
  return w;
}
int zios_wallet_get_data(zios_wallet* w, const char* pw, uint8_t** k, size_t* kl, uint8_t** c, size_t* cl, char**) {
  w->pw = pw;
  *kl = w->keys.size();
  *cl = w->cache.size();
  *k = (uint8_t*)std::malloc(*kl + 1);
  *c = (uint8_t*)std::malloc(*cl + 1);
  std::memcpy(*k, w->keys.data(), *kl);
  std::memcpy(*c, w->cache.data(), *cl);
  return 0;
}
char* zios_wallet_primary_address(zios_wallet*, char**) { return dup("ZEPHYRstubaddress"); }
char* zios_wallet_mnemonic(zios_wallet*, char**) { return dup("abandon \"quoted\" words\\ stub"); }
int zios_wallet_close(zios_wallet* w, int, char**) { delete w; return 0; }
int zios_wallet_set_listener(zios_wallet* w, const zios_listener* l, char**) {
  w->l = l ? *l : zios_listener{};
  return 0;
}
int zios_wallet_set_daemon(zios_wallet* w, const char* uri, const char*, const char*, char**) {
  w->daemon = uri ? uri : "(none)";
  return 0;
}
char* zios_wallet_sync(zios_wallet* w, char**) {
  if (w->l.on_progress) {
    w->l.on_progress(w->l.ctx, 10, 0, 20, 0.5);
    w->l.on_progress(w->l.ctx, 10, 0, 20, 0.0 / 0.0);   // NaN must not reach the shell as NaN
  }
  if (w->l.on_output) w->l.on_output(w->l.ctx, 0, -1, "ab\"cd");
  return dup("{\"fetched\":1,\"receivedMoney\":false,\"height\":20}");
}
void zios_wallet_stop_syncing(zios_wallet*) {}
char* zios_wallet_info(zios_wallet* w, char**) {
  return dup("{\"address\":\"ZEPHYRstub\",\"viewKey\":\"vk\",\"cfg\":\"" + esc(w->cfg) + "\",\"pw\":\"" + esc(w->pw) +
             "\",\"pwLen\":" + std::to_string(w->pw.size()) + ",\"keysLen\":" + std::to_string(w->keys.size()) +
             ",\"cacheLen\":" + std::to_string(w->cache.size()) + ",\"daemon\":\"" + esc(w->daemon) + "\"}");
}
char* zios_wallet_create_subaddress(zios_wallet*, const char* label, int min_count, char**) {
  return dup("{\"index\":" + std::to_string(min_count) + ",\"label\":\"" + esc(label) + "\"}");
}
char* zios_wallet_balances(zios_wallet*, char**) { return dup("{\"total\":{},\"unlocked\":{}}"); }
char* zios_wallet_tx_history(zios_wallet*, char**) { return dup("{\"txs\":[],\"viewOnly\":false}"); }
char* zios_wallet_reserve_info(zios_wallet*, char**) { return dup("{}"); }
char* zios_wallet_prepare_txs(zios_wallet*, const char* j, int sweep, char**) {
  return dup("{\"fee\":\"1\",\"amount\":\"2\",\"count\":1,\"sweep\":" + std::to_string(sweep) + ",\"len\":" +
             std::to_string(std::strlen(j)) + "}");
}
char* zios_wallet_relay_prepared(zios_wallet*, char**) { return dup("{\"txs\":[]}"); }
void zios_wallet_discard_prepared(zios_wallet*) {}
char* zios_wallet_rescan(zios_wallet*, uint64_t h, char**) { return dup("{\"height\":" + std::to_string(h) + "}"); }

int zios_validate_address(const char* a, int, char** reason) {
  if (!std::strcmp(a, "CRASH-SEGV")) { volatile int* p = nullptr; *p = 1; }
  if (!std::strcmp(a, "CRASH-ABORT")) std::abort();
  if (!std::strcmp(a, "CRASH-THROW")) throw std::runtime_error("secret-in-exception-message");
  if (!std::strcmp(a, "CRASH-STACK")) {
    return recurse(0);
  }
  if (std::strlen(a) == 10 && !std::strncmp(a, "ZEPHYR", 6)) return 1;
  if (reason) *reason = dup("stub: invalid (" + std::to_string(std::strlen(a)) + " bytes)");
  return 0;
}

int zios_tor_start(const char*, char**) { return -1; }
int zios_tor_bootstrap(void) { return -1; }
int zios_tor_socks_port(void) { return 0; }
int zios_tor_state(int*) { return 0; }
}
