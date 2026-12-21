// aeolus-engine: the Zephyr wallet engine (zephyr_ios.h's C interface, shared with the iOS app) as a
// helper process for the desktop apps. The shell (Electron main process, or a native shell) talks to
// it over stdin/stdout, one JSON object per line:
//
//   request   {"id":n,"m":"method","p":{...}}
//   response  {"id":n,"ok":true,"r":{...}}   |   {"id":n,"ok":false,"e":"message"}
//   event     {"ev":"wallet","d":{"type":"progress"|"balancesChanged"|"outputReceived"|"outputSpent",...}}
//
// Threading, as the iOS and Android plugins:
//  - wallet methods run in order on ONE wallet thread (a zios_wallet is not thread-safe);
//  - key derivation (keys, validate_address, selftest, version) runs on its own thread;
//  - stop_syncing is answered on the reader thread at once, so it can reach a running sync.
// Secrets (mnemonic, vault password, keys data) only travel over this process's own pipes and are
// wiped from engine memory after use: request lines are parsed in place and the buffer is wiped when
// the call ends, and responses are written with write(2) from buffers that are wiped afterwards.
// stdout carries protocol lines only; the core logs nowhere unless AEOLUS_ENGINE_LOG is set (level 0,
// errors only).
//
// Boundary checks (every request, before the core sees it): a line is at most kMaxLine bytes; id is an
// integer 1..2^53-1; m is a known method; p is an object holding only that method's known fields, each
// of its type, size-limited, with no NUL byte; base64 is strict; set_daemon only takes the shell's
// loopback gateway; create's config only takes the fields the shell uses (never a path or a node).
// A bad request gets {"ok":false,"e":"Invalid request: <field>"} and never reaches the core.
//
// Process hardening (engine_sandbox.cpp): no core dumps, no debugger attach, crashes exit without a
// dump, no-new-privs and a seccomp filter. The ready event reports what took effect.

#include <algorithm>
#include <cerrno>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <iterator>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <unistd.h>

#include "rapidjson/document.h"

#include "engine_sandbox.h"
#include "zephyr_ios.h"

namespace {

constexpr size_t kMaxLine = 48u << 20;
constexpr size_t kMaxKeysB64 = 1u << 20;        // keys file, base64
constexpr size_t kMaxCacheB64 = 46u << 20;
constexpr size_t kMaxPassword = 1024;
constexpr size_t kMaxPhrase = 1024;
constexpr size_t kMaxAddress = 256;
constexpr size_t kMaxLabel = 256;
constexpr size_t kMaxConfig = 64u << 10;
constexpr size_t kMaxTxJson = 256u << 10;
constexpr size_t kMaxUri = 256;
constexpr int64_t kMaxId = (int64_t(1) << 53) - 1;
constexpr int64_t kMaxHeight = int64_t(1) << 53;
constexpr int64_t kMaxSubaddresses = 10000;

void wipe(void* p, size_t n) {
  if (!p || !n) return;
  volatile unsigned char* v = static_cast<volatile unsigned char*>(p);
  while (n--) *v++ = 0;
}

void wipe(std::string& s) {
  wipe(s.empty() ? nullptr : &s[0], s.size());
  s.clear();
}

// Appends without leaving a copy of earlier contents in freed memory: grows by allocating, copying
// and wiping the old buffer ourselves.
void append(std::string& dst, const char* p, size_t n) {
  if (dst.size() + n > dst.capacity()) {
    std::string bigger;
    bigger.reserve(std::max(dst.capacity() * 2, dst.size() + n + 64));
    bigger.append(dst);
    wipe(dst);
    dst.swap(bigger);   // bigger now holds the old (wiped, empty) buffer and frees it
  }
  dst.append(p, n);
}
void append(std::string& dst, const std::string& s) { append(dst, s.data(), s.size()); }
void append(std::string& dst, const char* s) { append(dst, s, std::strlen(s)); }

std::mutex out_mu;

void write_line(const std::string& s) {
  std::lock_guard<std::mutex> g(out_mu);
  struct Part { const char* p; size_t n; } parts[2] = {{s.data(), s.size()}, {"\n", 1}};
  for (auto& part : parts) {
    const char* p = part.p;
    size_t n = part.n;
    while (n > 0) {
      ssize_t w = ::write(1, p, n);
      if (w < 0 && errno == EINTR) continue;
      if (w <= 0) _exit(0);
      p += w;
      n -= (size_t)w;
    }
  }
}

// Same, and wipes the line afterwards.
void write_secret_line(std::string& s) {
  write_line(s);
  wipe(s);
}

// JSON string literal, sized up front so a secret is never copied by a reallocation.
std::string quote(const char* s, size_t n) {
  size_t len = 2;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    len += (c == '"' || c == '\\') ? 2 : c < 0x20 ? 6 : 1;
  }
  std::string o;
  o.reserve(len);
  o += '"';
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') { o += '\\'; o += (char)c; }
    else if (c < 0x20) {
      static const char* hex = "0123456789abcdef";
      o += "\\u00";
      o += hex[c >> 4];
      o += hex[c & 15];
    } else o += (char)c;
  }
  o += '"';
  return o;
}
std::string quote(const std::string& s) { return quote(s.data(), s.size()); }
std::string quote(const char* s) { return s ? quote(s, std::strlen(s)) : std::string("\"\""); }

const char* B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

std::string b64enc(const uint8_t* p, size_t n) {
  std::string o;
  o.reserve((n + 2) / 3 * 4);
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = p[i] << 16 | (i + 1 < n ? p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
    o += B64[v >> 18 & 63];
    o += B64[v >> 12 & 63];
    o += i + 1 < n ? B64[v >> 6 & 63] : '=';
    o += i + 2 < n ? B64[v & 63] : '=';
  }
  return o;
}

struct BadRequest : std::runtime_error {
  explicit BadRequest(const std::string& field) : std::runtime_error("Invalid request: " + field) {}
};

// Strict RFC 4648: length a multiple of 4, padding only at the end, unused bits zero. Throws (after
// wiping what it decoded) on anything else.
std::string b64dec(const char* s, size_t n, const char* field) {
  static int T[256];
  static std::once_flag once;
  std::call_once(once, [] {
    for (int& t : T) t = -1;
    for (int i = 0; i < 64; i++) T[(unsigned char)B64[i]] = i;
  });
  if (n % 4) throw BadRequest(field);
  size_t pad = n >= 1 && s[n - 1] == '=' ? (n >= 2 && s[n - 2] == '=' ? 2 : 1) : 0;
  std::string o;
  o.reserve(n / 4 * 3);
  uint32_t v = 0;
  int bits = 0;
  for (size_t i = 0; i < n - pad; i++) {
    int t = T[(unsigned char)s[i]];
    if (t < 0) { wipe(o); throw BadRequest(field); }
    v = v << 6 | (uint32_t)t;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      o += char(v >> bits & 0xff);
    }
  }
  if (v & ((1u << bits) - 1)) { wipe(o); throw BadRequest(field); }
  return o;
}

using Doc = rapidjson::Document;
using Val = rapidjson::Value;

struct Field {
  const char* name;
  enum Kind { Str, Int, Flag } kind;
  bool required;
  size_t max_len;
  int64_t lo, hi;
};

struct Method {
  const char* name;
  bool keys_thread;
  std::vector<Field> fields;
};

const std::vector<Method>& methods() {
  static const std::vector<Method> M = {
    {"selftest", true, {}},
    {"version", true, {}},
    {"keys", true, {{"phrase", Field::Str, false, kMaxPhrase, 0, 0}}},
    {"validate_address", true, {{"address", Field::Str, true, kMaxAddress, 0, 0}}},
    {"create", false, {{"config", Field::Str, true, kMaxConfig, 0, 0}}},
    {"open_data", false, {{"password", Field::Str, true, kMaxPassword, 0, 0},
                          {"keys", Field::Str, true, kMaxKeysB64, 0, 0},
                          {"cache", Field::Str, false, kMaxCacheB64, 0, 0}}},
    {"get_data", false, {{"password", Field::Str, true, kMaxPassword, 0, 0}}},
    {"close", false, {}},
    {"info", false, {}},
    {"set_daemon", false, {{"uri", Field::Str, true, kMaxUri, 0, 0}}},
    {"sync", false, {}},
    {"stop_syncing", false, {}},
    {"create_subaddress", false, {{"label", Field::Str, false, kMaxLabel, 0, 0},
                                  {"minCount", Field::Int, false, 0, 0, kMaxSubaddresses}}},
    {"balances", false, {}},
    {"tx_history", false, {}},
    {"reserve_info", false, {}},
    {"prepare_txs", false, {{"json", Field::Str, true, kMaxTxJson, 0, 0}, {"sweep", Field::Flag, false, 0, 0, 1}}},
    {"relay_prepared", false, {}},
    {"discard_prepared", false, {}},
    {"rescan", false, {{"height", Field::Int, false, 0, 0, kMaxHeight}}},
  };
  return M;
}

const Method* find_method(const std::string& m) {
  for (const Method& x : methods())
    if (m == x.name) return &x;
  return nullptr;
}

bool has_nul(const Val& v) { return std::memchr(v.GetString(), 0, v.GetStringLength()) != nullptr; }

// Integers only: a double is accepted only as a whole number within +-2^53 (JavaScript's 5 is 5).
bool as_int(const Val& v, int64_t& out) {
  if (v.IsInt64()) { out = v.GetInt64(); return true; }
  if (v.IsUint64()) return false;
  if (v.IsDouble()) {
    double d = v.GetDouble();
    if (!(d >= -9007199254740991.0 && d <= 9007199254740991.0) || d != (double)(int64_t)d) return false;
    out = (int64_t)d;
    return true;
  }
  return false;
}

// Checks p against the method's fields; throws BadRequest naming the field (never its value).
void check_params(const Method& m, const Val& p) {
  if (!p.IsObject()) throw BadRequest("p");
  for (auto it = p.MemberBegin(); it != p.MemberEnd(); ++it) {
    const Field* f = nullptr;
    for (const Field& x : m.fields)
      if (it->name.GetStringLength() == std::strlen(x.name) && std::strcmp(it->name.GetString(), x.name) == 0) f = &x;
    if (!f) throw BadRequest("unknown field");
    const Val& v = it->value;
    int64_t n = 0;
    switch (f->kind) {
      case Field::Str:
        if (!v.IsString() || v.GetStringLength() > f->max_len || has_nul(v)) throw BadRequest(f->name);
        break;
      case Field::Int:
        if (!as_int(v, n) || n < f->lo || n > f->hi) throw BadRequest(f->name);
        break;
      case Field::Flag:
        if (!v.IsBool() && !(as_int(v, n) && (n == 0 || n == 1))) throw BadRequest(f->name);
        break;
    }
  }
  for (const Field& f : m.fields)
    if (f.required && !p.HasMember(f.name)) throw BadRequest(f.name);
}

const Val* field(const Val& p, const char* k) {
  auto it = p.FindMember(k);
  return it == p.MemberEnd() ? nullptr : &it->value;
}
// Points into the request buffer (wiped when the call ends); "" when absent.
const char* sval(const Val& p, const char* k, size_t* len = nullptr) {
  const Val* v = field(p, k);
  bool s = v && v->IsString();
  if (len) *len = s ? v->GetStringLength() : 0;
  return s ? v->GetString() : "";
}
int64_t ival(const Val& p, const char* k) {
  const Val* v = field(p, k);
  int64_t n = 0;
  if (v && v->IsBool()) return v->GetBool() ? 1 : 0;
  if (v) as_int(*v, n);
  return n;
}

// The node URI is always the shell's own loopback gateway (gateway.js localBase): http://127.0.0.1:port,
// optionally with a plain path. "" disconnects. Anything else (a remote host, credentials, a name the
// core would resolve) is refused, so the engine never connects around the gateway's TLS and allowlist.
bool loopback_uri(const char* u, size_t n) {
  if (n == 0) return true;
  static const char kPrefix[] = "http://127.0.0.1:";
  const size_t pl = sizeof kPrefix - 1;
  if (n <= pl || std::strncmp(u, kPrefix, pl) != 0) return false;
  size_t i = pl, digits = 0;
  uint32_t port = 0;
  while (i < n && u[i] >= '0' && u[i] <= '9') {
    if (++digits > 5) return false;
    port = port * 10 + (uint32_t)(u[i] - '0');
    i++;
  }
  if (digits == 0 || u[pl] == '0' || port > 65535) return false;
  if (i == n) return true;
  if (u[i] != '/') return false;
  for (; i < n; i++) {
    char c = u[i];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '/' || c == '_' ||
              c == '-' || c == '.' || c == '~';
    if (!ok) return false;
  }
  return std::strstr(u, "/..") == nullptr;
}

// Nesting depth of a JSON text (brackets outside strings). The core parses create's config with
// boost::property_tree and prepare_txs' JSON with rapidjson, both recursively, so deep nesting
// ("[[[[..." from the page) would overflow the wallet thread's stack. Nothing the shell sends nests
// deeper than a few levels.
constexpr int kMaxJsonDepth = 64;
bool json_depth_ok(const char* s, size_t n) {
  int depth = 0;
  bool in_str = false, esc = false;
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    if (in_str) {
      if (esc) esc = false;
      else if (c == '\\') esc = true;
      else if (c == '"') in_str = false;
    } else if (c == '"') {
      in_str = true;
    } else if (c == '[' || c == '{') {
      if (++depth > kMaxJsonDepth) return false;
    } else if (c == ']' || c == '}') {
      depth--;
    }
  }
  return true;
}

// create's config (zephyr-cpp monero_wallet_config JSON) may only hold what wallet.js sends. Keys such
// as path (would write wallet files), server/serverUri/proxyUri (would connect around the gateway) or
// a networkType other than mainnet are refused. Parsed in place in a private copy that is wiped.
void check_config(const char* s, size_t n) {
  if (!json_depth_ok(s, n)) throw BadRequest("config");
  std::string copy;
  copy.reserve(n + 1);
  copy.assign(s, n);
  struct Wiper { std::string& s; ~Wiper() { wipe(s); } } wiper{copy};
  Doc d;
  d.ParseInsitu<rapidjson::kParseIterativeFlag>(&copy[0]);
  if (d.HasParseError() || !d.IsObject()) throw BadRequest("config");
  static const char* kStr[] = {"password", "mnemonic", "primaryAddress", "privateViewKey", "language"};
  for (auto it = d.MemberBegin(); it != d.MemberEnd(); ++it) {
    std::string k(it->name.GetString(), it->name.GetStringLength());
    const Val& v = it->value;
    int64_t x = 0;
    if (k == "networkType") {
      if (!as_int(v, x) || x != 0) throw BadRequest("config.networkType");
    } else if (k == "restoreHeight") {
      if (!as_int(v, x) || x < 0 || x > kMaxHeight) throw BadRequest("config.restoreHeight");
    } else if (k == "accountLookahead" || k == "subaddressLookahead") {
      if (!as_int(v, x) || x < 1 || x > 1000) throw BadRequest("config." + k);
    } else if (std::find_if(std::begin(kStr), std::end(kStr), [&](const char* a) { return k == a; }) != std::end(kStr)) {
      if (!v.IsString() || v.GetStringLength() > kMaxPhrase || has_nul(v)) throw BadRequest("config." + k);
    } else {
      throw BadRequest("config field");
    }
  }
}

struct Fail : std::runtime_error {
  using std::runtime_error::runtime_error;
};

// Takes a string the engine returned (wiped and freed).
std::string take(char* p) {
  std::string s = p ? p : "";
  zios_free(p);
  return s;
}

std::string jcall(const std::function<char*(char**)>& f) {
  char* err = nullptr;
  char* r = f(&err);
  if (!r) throw Fail(err ? take(err) : "unknown native error");
  return take(r);
}

void icall(const std::function<int(char**)>& f) {
  char* err = nullptr;
  if (f(&err) != 0) throw Fail(err ? take(err) : "unknown native error");
}

zios_wallet* wallet = nullptr;          // wallet thread only (read under live_mu by stop_syncing)
std::mutex live_mu;

void emit(const std::string& data) { write_line("{\"ev\":\"wallet\",\"d\":" + data + "}"); }

void on_progress(void*, uint64_t h, uint64_t s, uint64_t e, double p) {
  char buf[200];
  if (!(p >= 0.0 && p <= 1.0)) p = p > 1.0 ? 1.0 : 0.0;   // never emit NaN/Infinity (not JSON)
  std::snprintf(buf, sizeof buf, "{\"type\":\"progress\",\"height\":%llu,\"startHeight\":%llu,\"endHeight\":%llu,\"percent\":%.6f}",
                (unsigned long long)h, (unsigned long long)s, (unsigned long long)e, p);
  emit(buf);
}
void on_balances(void*, const char* b, const char* u, const char* a) {
  emit("{\"type\":\"balancesChanged\",\"a1\":" + quote(b) + ",\"a2\":" + quote(u) + ",\"a3\":" + quote(a) + "}");
}
void on_output(void*, int spent, int64_t h, const char* txid) {
  std::string e = std::string("{\"type\":\"") + (spent ? "outputSpent" : "outputReceived") + "\"";
  if (h >= 0) e += ",\"height\":" + std::to_string(h);
  if (txid) e += ",\"txid\":" + quote(txid);
  emit(e + "}");
}

zios_wallet* need() {
  if (!wallet) throw Fail("No wallet");
  return wallet;
}

void attach(zios_wallet* w) {
  zios_listener l{nullptr, on_progress, on_balances, on_output};
  icall([&](char** e) { return zios_wallet_set_listener(w, &l, e); });
  std::lock_guard<std::mutex> g(live_mu);
  wallet = w;
}

void close_wallet() {
  zios_wallet* w;
  {
    std::lock_guard<std::mutex> g(live_mu);
    w = wallet;
    wallet = nullptr;
  }
  if (!w) return;
  zios_wallet_discard_prepared(w);
  zios_wallet_set_listener(w, nullptr, nullptr);
  zios_wallet_close(w, 0, nullptr);
}

// Each returns the JSON text of its result (wiped by the caller after it is written).

std::string m_keys(const Val& p) {
  // A throwaway wallet to derive the address and keys of a new or restored seed; never saved.
  bool restore = field(p, "phrase") != nullptr;
  size_t plen = 0;
  const char* phrase = sval(p, "phrase", &plen);
  if (restore && plen == 0) throw BadRequest("phrase");
  std::string cfg;
  cfg.reserve(160 + plen * 6);
  append(cfg, "{\"password\":\"\",\"networkType\":0,\"accountLookahead\":1,\"subaddressLookahead\":1,");
  if (restore) {
    std::string q = quote(phrase, plen);
    append(cfg, "\"mnemonic\":");
    append(cfg, q);
    wipe(q);
  } else {
    append(cfg, "\"language\":\"English\"");
  }
  append(cfg, "}");
  char* err = nullptr;
  zios_wallet* w = zios_wallet_create(cfg.c_str(), &err);
  wipe(cfg);
  if (!w) throw Fail(err ? take(err) : "could not derive keys");
  std::string info, mn;
  try {
    info = jcall([&](char** e) { return zios_wallet_info(w, e); });
    mn = jcall([&](char** e) { return zios_wallet_mnemonic(w, e); });
    Doc d;
    d.ParseInsitu<rapidjson::kParseIterativeFlag>(&info[0]);   // in place: the view key stays in `info`, which is wiped below
    if (d.HasParseError() || !d.IsObject()) throw Fail("could not derive keys");
    size_t al = 0, vl = 0;
    const char* addr = sval(d, "address", &al);
    const char* vk = sval(d, "viewKey", &vl);
    std::string qa = quote(addr, al), qv = quote(vk, vl), qm = quote(mn);
    std::string out;
    out.reserve(64 + qa.size() + qv.size() + qm.size());
    append(out, "{\"ok\":true,\"address\":");
    append(out, qa);
    append(out, ",\"viewKey\":");
    append(out, qv);
    append(out, ",\"mnemonic\":");
    append(out, qm);
    append(out, "}");
    wipe(qv);
    wipe(qm);
    wipe(mn);
    wipe(info);
    zios_wallet_close(w, 0, nullptr);
    return out;
  } catch (...) {
    wipe(mn);
    wipe(info);
    zios_wallet_close(w, 0, nullptr);
    throw;
  }
}

std::string m_create(const Val& p) {
  // p.config: zephyr-cpp monero_wallet_config JSON (password, mnemonic | primaryAddress+privateViewKey, restoreHeight, ...)
  size_t n = 0;
  const char* cfg = sval(p, "config", &n);
  check_config(cfg, n);
  close_wallet();
  char* err = nullptr;
  zios_wallet* w = zios_wallet_create(cfg, &err);
  if (!w) throw Fail(err ? take(err) : "could not create wallet");
  attach(w);
  return "{\"ok\":true}";
}

std::string m_open_data(const Val& p) {
  size_t kl = 0, cl = 0;
  const char* kb = sval(p, "keys", &kl);
  const char* cb = sval(p, "cache", &cl);
  if (kl == 0) throw BadRequest("keys");
  std::string k = b64dec(kb, kl, "keys");
  std::string c;
  try {
    c = b64dec(cb, cl, "cache");
  } catch (...) {
    wipe(k);
    throw;
  }
  close_wallet();
  char* err = nullptr;
  zios_wallet* w = zios_wallet_open_data(sval(p, "password"), 0, (const uint8_t*)k.data(), k.size(),
                                         (const uint8_t*)c.data(), c.size(), &err);
  wipe(k);
  wipe(c);
  if (!w) throw Fail(err ? take(err) : "could not open wallet");
  attach(w);
  return "{\"ok\":true}";
}

std::string m_get_data(const Val& p) {
  zios_wallet* w = need();
  uint8_t *k = nullptr, *c = nullptr;
  size_t kl = 0, cl = 0;
  char* err = nullptr;
  int rc = zios_wallet_get_data(w, sval(p, "password"), &k, &kl, &c, &cl, &err);
  if (rc != 0) throw Fail(err ? take(err) : "could not export wallet data");
  std::string ke = b64enc(k, kl), ce = b64enc(c, cl);
  zios_free_bytes(k, kl);
  zios_free_bytes(c, cl);
  std::string out;
  out.reserve(ke.size() + ce.size() + 32);
  append(out, "{\"keys\":\"");
  append(out, ke);
  append(out, "\",\"cache\":\"");
  append(out, ce);
  append(out, "\"}");
  wipe(ke);
  wipe(ce);
  return out;
}

std::string dispatch_wallet(const std::string& m, const Val& p) {
  if (m == "create") return m_create(p);
  if (m == "open_data") return m_open_data(p);
  if (m == "get_data") return m_get_data(p);
  if (m == "close") { close_wallet(); return "{\"ok\":true}"; }
  if (m == "info") return jcall([&](char** e) { return zios_wallet_info(need(), e); });
  if (m == "set_daemon") {
    size_t n = 0;
    const char* uri = sval(p, "uri", &n);
    if (!loopback_uri(uri, n)) throw BadRequest("uri");
    icall([&](char** e) { return zios_wallet_set_daemon(need(), n == 0 ? nullptr : uri, nullptr, nullptr, e); });
    return "{\"ok\":true}";
  }
  if (m == "sync") return jcall([&](char** e) { return zios_wallet_sync(need(), e); });
  if (m == "create_subaddress") {
    const char* label = sval(p, "label");
    int min_count = (int)ival(p, "minCount");
    return jcall([&](char** e) { return zios_wallet_create_subaddress(need(), label, min_count, e); });
  }
  if (m == "balances") return jcall([&](char** e) { return zios_wallet_balances(need(), e); });
  if (m == "tx_history") return jcall([&](char** e) { return zios_wallet_tx_history(need(), e); });
  if (m == "reserve_info") return jcall([&](char** e) { return zios_wallet_reserve_info(need(), e); });
  if (m == "prepare_txs") {
    size_t n = 0;
    const char* j = sval(p, "json", &n);
    if (!json_depth_ok(j, n)) throw BadRequest("json");
    {
      Doc d;   // the core re-parses it; here only "is it one JSON object" (holds no secret)
      d.Parse<rapidjson::kParseIterativeFlag>(j, n);
      if (d.HasParseError() || !d.IsObject()) throw BadRequest("json");
    }
    int sweep = ival(p, "sweep") ? 1 : 0;
    return jcall([&](char** e) { return zios_wallet_prepare_txs(need(), j, sweep, e); });
  }
  if (m == "relay_prepared") return jcall([&](char** e) { return zios_wallet_relay_prepared(need(), e); });
  if (m == "discard_prepared") { if (wallet) zios_wallet_discard_prepared(wallet); return "{\"ok\":true}"; }
  if (m == "rescan") {
    uint64_t h = (uint64_t)ival(p, "height");
    return jcall([&](char** e) { return zios_wallet_rescan(need(), h, e); });
  }
  throw Fail("Unknown method: " + m);
}

std::string dispatch_keys(const std::string& m, const Val& p) {
  if (m == "selftest") return take(zios_selftest(0));
  if (m == "version") return "{\"version\":" + quote(zios_version()) + "}";
  if (m == "keys") return m_keys(p);
  if (m == "validate_address") {
    char* reason = nullptr;
    int ok = zios_validate_address(sval(p, "address"), 0, &reason);
    std::string why = reason ? take(reason) : "invalid address";
    return ok == 1 ? "{\"valid\":true}" : "{\"valid\":false,\"reason\":" + quote(why) + "}";
  }
  throw Fail("Unknown method: " + m);
}

// A job owns its request line; the document was parsed in place, so its strings live in `buf`, which
// is wiped when the job is destroyed.
struct Job {
  int64_t id = 0;
  std::string m;
  std::unique_ptr<std::string> buf;
  std::unique_ptr<Doc> doc;
  ~Job() {
    doc.reset();
    if (buf) wipe(*buf);
  }
};

struct Queue {
  std::mutex mu;
  std::condition_variable cv;
  std::deque<std::unique_ptr<Job>> q;
  bool done = false;
  void push(std::unique_ptr<Job> j) {
    { std::lock_guard<std::mutex> g(mu); q.push_back(std::move(j)); }
    cv.notify_one();
  }
  std::unique_ptr<Job> pop() {
    std::unique_lock<std::mutex> g(mu);
    cv.wait(g, [&] { return done || !q.empty(); });
    if (q.empty()) return nullptr;
    auto j = std::move(q.front());
    q.pop_front();
    return j;
  }
  void stop() {
    { std::lock_guard<std::mutex> g(mu); done = true; }
    cv.notify_all();
  }
};

void respond_error(int64_t id, const std::string& msg) {
  write_line("{\"id\":" + std::to_string(id) + ",\"ok\":false,\"e\":" + quote(msg) + "}");
}

void respond(int64_t id, const std::function<std::string()>& f) {
  try {
    std::string r = f();
    std::string head = "{\"id\":" + std::to_string(id) + ",\"ok\":true,\"r\":";
    std::string line;
    line.reserve(head.size() + r.size() + 3);
    append(line, head);
    append(line, r.empty() ? std::string("{}") : r);
    append(line, "}");
    wipe(r);
    write_secret_line(line);
  } catch (const std::exception& e) {
    respond_error(id, e.what());
  } catch (...) {
    respond_error(id, "unknown native error");
  }
}

void worker(Queue& q, std::string (*dispatch)(const std::string&, const Val&)) {
  engine_sandbox::enter_thread();
  static const Val empty(rapidjson::kObjectType);
  while (auto j = q.pop()) {
    const Val* p = &empty;
    if (j->doc && j->doc->IsObject()) {
      auto it = j->doc->FindMember("p");
      if (it != j->doc->MemberEnd()) p = &it->value;
    }
    if (j->id < 0) { try { dispatch(j->m, *p); } catch (...) {} continue; }
    respond(j->id, [&] { return dispatch(j->m, *p); });
  }
}

// Reads one request per line from stdin, at most kMaxLine bytes. A longer line is skipped to its end
// and answered with an {"ev":"error"} event (its id is unknown). Consumed input is wiped from the read
// buffer as it is copied. Returns false at end of input.
class LineReader {
 public:
  bool next(std::string& line) {
    wipe(line);
    bool overlong = false;
    for (;;) {
      while (pos_ < len_) {
        const char* nl = static_cast<const char*>(std::memchr(buf_ + pos_, '\n', len_ - pos_));
        size_t end = nl ? (size_t)(nl - buf_) : len_;
        size_t n = end - pos_;
        if (!overlong) {
          if (line.size() + n > kMaxLine) {
            overlong = true;
            wipe(line);
          } else {
            append(line, buf_ + pos_, n);
          }
        }
        size_t used = n + (nl ? 1 : 0);
        wipe(buf_ + pos_, used);
        pos_ += used;
        if (nl) {
          if (overlong) {
            write_line("{\"ev\":\"error\",\"d\":{\"reason\":\"request too large\"}}");
            overlong = false;
            continue;
          }
          return true;
        }
      }
      if (!fill()) return !line.empty() && !overlong;
    }
  }

 private:
  bool fill() {
    pos_ = len_ = 0;
    for (;;) {
      ssize_t n = ::read(0, buf_, sizeof buf_);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) return false;
      len_ = (size_t)n;
      return true;
    }
  }
  char buf_[64 * 1024];
  size_t pos_ = 0, len_ = 0;
};

}

int main() {
  engine_sandbox::Status sandbox;
  engine_sandbox::harden_process(sandbox);

  if (const char* lp = std::getenv("AEOLUS_ENGINE_LOG")) {
    zios_configure_logging(lp, 0);
  } else {
    zios_configure_logging(nullptr, 0);
  }
  zios_set_log_level(0);

  engine_sandbox::lock_down(sandbox);

  Queue wq, kq;
  std::thread wt(worker, std::ref(wq), dispatch_wallet);
  std::thread kt(worker, std::ref(kq), dispatch_keys);
  write_line("{\"ev\":\"ready\",\"d\":{\"version\":" + quote(zios_version()) +
             ",\"sandbox\":" + engine_sandbox::to_json(sandbox) + "}}");

  static const Val empty(rapidjson::kObjectType);
  auto reader = std::make_unique<LineReader>();
  for (;;) {
    auto j = std::make_unique<Job>();
    j->buf = std::make_unique<std::string>();
    if (!reader->next(*j->buf)) break;
    if (j->buf->empty()) continue;
    j->doc = std::make_unique<Doc>();
    Doc& doc = *j->doc;
    doc.ParseInsitu<rapidjson::kParseIterativeFlag>(&(*j->buf)[0]);   // strings decode into buf; wiped with the job
    if (doc.HasParseError() || !doc.IsObject()) continue;
    auto idv = doc.FindMember("id");
    if (idv == doc.MemberEnd() || !idv->value.IsInt64()) continue;
    int64_t id = idv->value.GetInt64();
    if (id < 1 || id > kMaxId) continue;
    j->id = id;
    try {
      for (auto it = doc.MemberBegin(); it != doc.MemberEnd(); ++it) {
        std::string k(it->name.GetString(), it->name.GetStringLength());
        if (k != "id" && k != "m" && k != "p") throw BadRequest("unknown field");
      }
      auto mv = doc.FindMember("m");
      if (mv == doc.MemberEnd() || !mv->value.IsString() || mv->value.GetStringLength() > 32 || has_nul(mv->value))
        throw BadRequest("m");
      j->m.assign(mv->value.GetString(), mv->value.GetStringLength());
      const Method* method = find_method(j->m);
      if (!method) throw Fail("Unknown method: " + j->m);
      auto pv = doc.FindMember("p");
      check_params(*method, pv == doc.MemberEnd() ? empty : pv->value);
      if (j->m == "stop_syncing") {
        {
          std::lock_guard<std::mutex> g(live_mu);
          if (wallet) zios_wallet_stop_syncing(wallet);
        }
        write_line("{\"id\":" + std::to_string(id) + ",\"ok\":true,\"r\":{\"ok\":true}}");
        continue;
      }
      (method->keys_thread ? kq : wq).push(std::move(j));
    } catch (const std::exception& e) {
      respond_error(id, e.what());
    }
  }
  {
    std::lock_guard<std::mutex> g(live_mu);
    if (wallet) zios_wallet_stop_syncing(wallet);
  }
  {
    auto j = std::make_unique<Job>();
    j->id = -1;
    j->m = "close";
    wq.push(std::move(j));
  }
  wq.stop();
  kq.stop();
  wt.join();
  kt.join();
  return 0;
}
