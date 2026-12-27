#include <algorithm>
#include <atomic>
#include <cerrno>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <unistd.h>

#include "rapidjson/document.h"

#include "engine_sandbox.h"
#include "zephyr_wallet_ffi.h"

namespace {

constexpr size_t kMaxLine = 64u << 20;
constexpr size_t kMaxPassword = 1024;
constexpr size_t kMaxPhrase = 1024;
constexpr size_t kMaxAddress = 256;
constexpr size_t kMaxLabel = 256;
constexpr size_t kMaxPath = 4096;
constexpr size_t kMaxTxJson = 256u << 10;
constexpr size_t kMaxUri = 256;
constexpr int64_t kMaxId = (int64_t(1) << 53) - 1;
constexpr int64_t kMaxHeight = int64_t(1) << 53;
constexpr int64_t kMaxSubaddresses = 5000;

void wipe(void* p, size_t n) {
  if (!p || !n) return;
  volatile unsigned char* v = static_cast<volatile unsigned char*>(p);
  while (n--) *v++ = 0;
}

void wipe(std::string& s) {
  wipe(s.empty() ? nullptr : &s[0], s.size());
  s.clear();
}

// wipes the old buffer
void append(std::string& dst, const char* p, size_t n) {
  if (dst.size() + n > dst.capacity()) {
    std::string bigger;
    bigger.reserve(std::max(dst.capacity() * 2, dst.size() + n + 64));
    bigger.append(dst);
    wipe(dst);
    dst.swap(bigger);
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

void write_secret_line(std::string& s) {
  write_line(s);
  wipe(s);
}

// sized up front: no copies of secrets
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

struct BadRequest : std::runtime_error {
  explicit BadRequest(const std::string& field) : std::runtime_error("Invalid request: " + field) {}
};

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
    {"keys", true, {{"file", Field::Str, true, kMaxPath, 0, 0},
                    {"password", Field::Str, true, kMaxPassword, 0, 0},
                    {"phrase", Field::Str, false, kMaxPhrase, 0, 0}}},
    {"validate_address", true, {{"address", Field::Str, true, kMaxAddress, 0, 0}}},
    {"create", false, {{"file", Field::Str, true, kMaxPath, 0, 0},
                       {"password", Field::Str, true, kMaxPassword, 0, 0},
                       {"mnemonic", Field::Str, true, kMaxPhrase, 0, 0},
                       {"restoreHeight", Field::Int, true, 0, 0, kMaxHeight}}},
    {"open", false, {{"file", Field::Str, true, kMaxPath, 0, 0},
                     {"password", Field::Str, true, kMaxPassword, 0, 0}}},
    {"close", false, {}},
    {"info", false, {}},
    {"set_daemon", false, {{"uri", Field::Str, true, kMaxUri, 0, 0}, {"timeout", Field::Int, true, 0, 1, 3600}}},
    {"node", false, {}},
    {"sync", false, {{"max", Field::Int, true, 0, 1, 100000}}},
    {"stop_syncing", false, {}},
    {"create_subaddress", false, {{"label", Field::Str, false, kMaxLabel, 0, 0},
                                  {"minCount", Field::Int, false, 0, 0, kMaxSubaddresses}}},
    {"balances", false, {}},
    {"tx_history", false, {{"minHeight", Field::Int, false, 0, 0, kMaxHeight}}},
    {"reserve_info", false, {}},
    {"prepare_txs", false, {{"json", Field::Str, true, kMaxTxJson, 0, 0}, {"sweep", Field::Flag, false, 0, 0, 1}}},
    {"coins", false, {{"asset", Field::Str, true, 8, 0, 0}}},
    {"prepare_combine", false, {{"asset", Field::Str, true, 8, 0, 0},
                                {"max", Field::Int, true, 0, 2, 144},
                                {"below", Field::Str, false, 20, 0, 0}}},
    {"relay_prepared", false, {}},
    {"discard_prepared", false, {}},
    {"abandon", false, {{"txid", Field::Str, true, 64, 0, 0}}},
    {"rescan", false, {{"height", Field::Int, true, 0, 0, kMaxHeight}}},
  };
  return M;
}

const Method* find_method(const std::string& m) {
  for (const Method& x : methods())
    if (m == x.name) return &x;
  return nullptr;
}

bool has_nul(const Val& v) { return std::memchr(v.GetString(), 0, v.GetStringLength()) != nullptr; }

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

// loopback only: the gateway does TLS
bool loopback_uri(const char* u, size_t n) {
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

#ifdef AEOLUS_TEST_STAGENET
// private test chain, never in a release build
constexpr const char* kNetwork = "stagenet";
#else
constexpr const char* kNetwork = "mainnet";
#endif
constexpr const char* kNowhere = "http://127.0.0.1:9";   // until the app names its gateway

enum Code { kWrongPassword = 9, kDaemon = 11, kNoFunds = 13, kUncertain = 16, kPartly = 20, kBroken = 99 };

struct Fail : std::runtime_error {
  int code;
  explicit Fail(const std::string& m, int c = 0) : std::runtime_error(m), code(c) {}
};

std::string version() { return std::string("zephyr-wallet-ffi ") + zephyr_wallet_version(); }

// JSON object for the library; the old buffers are wiped
class Params {
 public:
  Params() { append(s_, "{"); }
  ~Params() { wipe(s_); }
  Params(const Params&) = delete;
  Params& raw(const char* k, const std::string& v) {
    if (s_.size() > 1) append(s_, ",");
    append(s_, quote(k));
    append(s_, ":");
    append(s_, v);
    return *this;
  }
  Params& str(const char* k, const char* v, size_t n) {
    std::string q = quote(v, n);
    raw(k, q);
    wipe(q);
    return *this;
  }
  Params& str(const char* k, const std::string& v) { return str(k, v.data(), v.size()); }
  Params& field(const char* k, const Val& p, const char* from) {
    size_t n = 0;
    const char* v = sval(p, from, &n);
    return str(k, v, n);
  }
  Params& num(const char* k, int64_t v) { return raw(k, std::to_string(v)); }
  std::string& done() {
    append(s_, "}");
    return s_;
  }

 private:
  std::string s_;
};

[[noreturn]] void odd_answer() { throw Fail("Unexpected answer from the wallet engine", kBroken); }

struct Reply {
  std::string buf;
  Doc doc;
  Reply() = default;
  Reply(const Reply&) = delete;
  ~Reply() { wipe(buf); }
  const Val& result() const {
    auto it = doc.FindMember("result");
    if (it == doc.MemberEnd()) odd_answer();
    return it->value;
  }
};

const Val& need(const Val& o, const char* k) {
  if (!o.IsObject()) odd_answer();
  auto it = o.FindMember(k);
  if (it == o.MemberEnd()) odd_answer();
  return it->value;
}
std::string text(const Val& o, const char* k) {
  const Val& v = need(o, k);
  if (!v.IsString()) odd_answer();
  return std::string(v.GetString(), v.GetStringLength());
}
std::string text_or(const Val& o, const char* k, const char* other) {
  auto it = o.FindMember(k);
  return it != o.MemberEnd() && it->value.IsString() ? std::string(it->value.GetString(), it->value.GetStringLength()) : other;
}
const Val& list(const Val& v) {
  if (!v.IsArray()) odd_answer();
  return v;
}
uint64_t number(const Val& o, const char* k) {
  auto it = o.FindMember(k);
  return it != o.MemberEnd() && it->value.IsUint64() ? it->value.GetUint64() : 0;
}
bool flag(const Val& o, const char* k) {
  auto it = o.FindMember(k);
  return it != o.MemberEnd() && it->value.IsBool() && it->value.GetBool();
}
uint64_t atoms(const std::string& s, const char* what = "Bad amount") {
  if (s.empty() || s.size() > 20) throw Fail(what);
  uint64_t n = 0;
  for (char c : s) {
    if (c < '0' || c > '9') throw Fail(what);
    uint64_t d = (uint64_t)(c - '0');
    if (n > (UINT64_MAX - d) / 10) throw Fail(what);
    n = n * 10 + d;
  }
  return n;
}
uint64_t atoms(const Val& o, const char* k) { return atoms(text(o, k), "Unexpected amount from the wallet engine"); }
uint64_t add(uint64_t a, uint64_t b) {
  if (a > UINT64_MAX - b) throw Fail("Amount too large");
  return a + b;
}
std::string bool_text(bool b) { return b ? "true" : "false"; }

// One wallet of the library. Only cancel() may come from another thread.
class Handle {
 public:
  Handle() : id_(zephyr_wallet_new()) {
    if (id_ == 0) throw Fail("The wallet engine did not start");
  }
  ~Handle() { zephyr_wallet_destroy(id_); }
  Handle(const Handle&) = delete;

  void call(Reply& r, const char* method, Params& params) const {
    const std::string& p = params.done();
    ZephyrWalletBuf b = zephyr_wallet_dispatch(id_, reinterpret_cast<const uint8_t*>(method), std::strlen(method),
                                               reinterpret_cast<const uint8_t*>(p.data()), p.size());
    if (b.ptr) r.buf.assign(reinterpret_cast<const char*>(b.ptr), b.len);
    zephyr_wallet_buf_free(b);
    if (r.buf.empty()) odd_answer();
    r.doc.ParseInsitu<rapidjson::kParseIterativeFlag>(&r.buf[0]);
    if (r.doc.HasParseError() || !r.doc.IsObject() || number(r.doc, "schema_version") != 1) odd_answer();
    if (flag(r.doc, "ok")) return;
    auto e = r.doc.FindMember("error");
    if (e == r.doc.MemberEnd() || !e->value.IsObject()) odd_answer();
    throw Fail(text_or(e->value, "message", "Unknown wallet engine error"), (int)number(e->value, "code"));
  }
  void run(const char* method, Params& params) const {
    Reply r;
    call(r, method, params);
  }
  void cancel() const { zephyr_wallet_cancel(id_); }

 private:
  uint64_t id_;
};

void add_config(Params& p, const char* file, size_t n) {
  Params c;
  c.str("network", kNetwork, std::strlen(kNetwork)).str("wallet_path", file, n).str("daemon_url", kNowhere, std::strlen(kNowhere));
#ifdef AEOLUS_TEST_STAGENET
  if (const char* key = std::getenv("AEOLUS_TEST_ORACLE_PUB")) c.str("oracle_pub_override", key, std::strlen(key));
#endif
  p.raw("config", c.done());
}

std::unique_ptr<Handle> wallet;   // changed on the wallet thread only, under live_mu
std::mutex live_mu;
std::string own;                  // primary address
std::string prepared;             // id, empty when none
bool thaw_needed = false;
std::map<std::string, bool> own_cache;

Handle& need_wallet() {
  if (!wallet) throw Fail("No wallet");
  return *wallet;
}

void cancel_scan() {
  std::lock_guard<std::mutex> g(live_mu);
  if (wallet) wallet->cancel();
}

void discard() {
  if (prepared.empty()) return;
  std::string id;
  id.swap(prepared);
  if (!wallet) return;
  try {
    Params p;
    wallet->run("discard_prepared", p.str("prepared_id", id));
  } catch (const Fail&) {}
}

void close_wallet() {
  discard();
  std::unique_ptr<Handle> w;
  {
    std::lock_guard<std::mutex> g(live_mu);
    w.swap(wallet);
  }
  own.clear();
  own_cache.clear();
  thaw_needed = false;
  if (!w) return;
  Params p;
  w->run("close", p);   // writes what the last sync left
}

void attach(std::unique_ptr<Handle> w, const Reply& r) {
  own = text(r.result(), "primary_address");
  thaw_needed = true;   // a crash may have left coins frozen
  std::lock_guard<std::mutex> g(live_mu);
  wallet = std::move(w);
}

bool is_own(const std::string& address) {
  if (address == own) return true;
  auto it = own_cache.find(address);
  if (it != own_cache.end()) return it->second;
  bool mine = false;
  try {
    Params p;
    need_wallet().run("get_address_index", p.str("address", address));
    mine = true;
  } catch (const Fail& e) {
    if (e.code != 2) throw;
  }
  if (own_cache.size() > 10000) own_cache.clear();
  own_cache[address] = mine;
  return mine;
}

// all of a transaction's recipients are this wallet
bool pays_self(const Val& entry) {
  const Val& to = list(need(entry, "recipients"));
  for (const Val& t : to.GetArray())
    if (!is_own(text(t, "address"))) return false;
  return !to.Empty();
}

void freeze(const std::string& key_image, bool on) {
  Params p;
  need_wallet().run(on ? "freeze" : "thaw", p.str("key_image", key_image));
}

// The app freezes coins only while it builds a combine.
void thaw_leftovers() {
  if (!thaw_needed) return;
  Reply r;
  Params p;
  need_wallet().call(r, "incoming_transfers", p);
  for (const Val& c : list(need(r.result(), "transfers")).GetArray())
    if (flag(c, "frozen")) freeze(text(c, "key_image"), false);
  thaw_needed = false;
}

std::string m_keys(const Val& p) {
  size_t phrase = 0;
  bool restore = field(p, "phrase") != nullptr;
  sval(p, "phrase", &phrase);
  if (restore && phrase == 0) throw BadRequest("phrase");
  size_t fl = 0;
  const char* file = sval(p, "file", &fl);
  Handle w;
  Params q;
  add_config(q, file, fl);
  q.field("password", p, "password").num("restore_height", 0);
  if (restore) q.field("mnemonic", p, "phrase");
  Reply made, keys, seed;
  w.call(made, restore ? "restore" : "create", q);
  Params none, none2, none3;
  w.call(keys, "export_keys", none);
  w.call(seed, "export_seed", none2);
  Params out;
  out.raw("ok", "true")
      .str("address", text(made.result(), "primary_address"))
      .field("viewKey", keys.result(), "private_view_key")
      .field("mnemonic", seed.result(), "mnemonic");
  w.run("close", none3);
  return out.done();
}

std::string m_open(const Val& p, bool create) {
  try { close_wallet(); } catch (const Fail&) {}
  size_t fl = 0;
  const char* file = sval(p, "file", &fl);
  auto w = std::make_unique<Handle>();
  Params q;
  add_config(q, file, fl);
  q.field("password", p, "password");
  if (create) q.field("mnemonic", p, "mnemonic").num("restore_height", ival(p, "restoreHeight"));
  Reply r;
  w->call(r, create ? "restore" : "open", q);
  attach(std::move(w), r);
  return "{\"ok\":true}";
}

std::string m_info() {
  Reply keys;
  Params p;
  need_wallet().call(keys, "export_keys", p);
  Params out;
  const Val& spend = need(keys.result(), "private_spend_key");
  out.str("address", own).field("viewKey", keys.result(), "private_view_key").raw("viewOnly", bool_text(!spend.IsString()));
  return out.done();
}

std::string m_node() {
  Reply r;
  Params p, out;
  need_wallet().call(r, "status", p);
  const Val& s = r.result();
  out.num("height", (int64_t)number(s, "synced_height")).num("daemonHeight", (int64_t)number(s, "daemon_height"))
      .num("restoreHeight", (int64_t)number(s, "restore_height")).str("error", text_or(s, "daemon_error", ""));
  return out.done();
}

std::string scan_result(const Val& s) {
  Params out;
  return out.num("height", (int64_t)number(s, "synced_height")).num("daemonHeight", (int64_t)number(s, "daemon_height"))
      .num("fetched", (int64_t)number(s, "blocks_scanned")).num("rolledBack", (int64_t)number(s, "blocks_rolled_back"))
      .num("found", (int64_t)number(s, "outputs_found"))
      .raw("cancelled", bool_text(flag(s, "cancelled"))).raw("done", bool_text(flag(s, "done"))).done();
}

std::string m_create_subaddress(const Val& p) {
  Handle& w = need_wallet();
  int64_t want = ival(p, "minCount");
  int64_t have = 0;
  {
    Reply r;
    Params q;
    w.call(r, "list_subaddresses", q.num("major", 0));
    have = (int64_t)list(r.result()).Size();
  }
  for (; have < want; have++) {
    Params q;
    w.run("create_subaddress", q.num("major", 0).raw("label", "\"\""));
  }
  if (field(p, "label") == nullptr) return "{\"ok\":true}";   // only made sure of the count
  Reply r;
  Params q, out;
  w.call(r, "create_subaddress", q.num("major", 0).field("label", p, "label"));
  return out.num("index", (int64_t)number(r.result(), "minor")).str("address", text(r.result(), "address")).done();
}

const char* const kAssets[] = {"ZPH", "ZSD", "ZRS", "ZYS"};
void check_asset(const std::string& a) {
  for (const char* x : kAssets)
    if (a == x) return;
  throw Fail("Bad asset");
}

std::string m_balances() {
  Handle& w = need_wallet();
  std::map<std::string, uint64_t> coming;
  {
    // the library leaves coins sent to oneself out of the total until they are in a block
    Reply h;
    Params q;
    w.call(h, "history", q.raw("kinds", "[\"pending\"]"));
    for (const Val& e : list(h.result()).GetArray()) {
      if (need(e, "conversion").IsObject()) continue;
      for (const Val& t : list(need(e, "recipients")).GetArray())
        if (is_own(text(t, "address"))) coming[text(e, "asset")] = add(coming[text(e, "asset")], atoms(t, "amount"));
    }
  }
  Reply r;
  Params q, total, unlocked, out;
  w.call(r, "balances", q);
  for (const char* a : kAssets) {
    const Val& b = need(r.result(), a);
    total.str(a, std::to_string(add(atoms(b, "total"), coming[a])));
    unlocked.str(a, std::to_string(atoms(b, "unlocked")));
  }
  return out.raw("total", total.done()).raw("unlocked", unlocked.done()).done();
}

std::string leg(const std::string& asset, const std::string& amount) {
  Params p;
  return p.str("asset", asset).str("amount", amount).done();
}

std::string history_entry(const Val& h) {
  const std::string kind = text(h, "kind"), asset = text(h, "asset"), amount = text(h, "amount"), fee = text_or(h, "fee", "0");
  const Val& conversion = need(h, "conversion");
  const Val& to = list(need(h, "recipients"));
  const bool failed = kind == "failed", mined = need(h, "height").IsUint64();
  const bool out = kind == "outgoing" || kind == "conversion" ||
                   ((kind == "pending" || failed) && (conversion.IsObject() || !to.Empty() || fee != "0"));
  Params e;
  e.str("hash", text(h, "txid")).raw("height", mined ? std::to_string(number(h, "height")) : "null").str("fee", fee)
      .num("timestamp", (int64_t)number(h, "timestamp")).num("confirmations", (int64_t)number(h, "confirmations"))
      .raw("confirmed", bool_text(mined && !failed)).raw("inPool", bool_text(!mined && !failed))
      .raw("failed", bool_text(failed)).raw("locked", bool_text(flag(h, "locked")));
  if (!out) return e.raw("in", "[" + leg(asset, amount) + "]").done();
  // recipients are only known to the wallet file that sent it
  if (!conversion.IsObject() && (to.Empty() ? amount == "0" : pays_self(h)))
    return e.raw("out", "{\"asset\":" + quote(asset) + ",\"amount\":\"0\",\"self\":true}").raw("in", "[]").done();
  e.raw("out", leg(asset, amount));
  if (conversion.IsObject() && !flag(conversion, "external"))
    return e.raw("in", "[" + leg(text(conversion, "to_asset"), text(conversion, "amount_out")) + "]").done();
  return e.raw("in", "[]").done();
}

std::string m_history(const Val& p) {
  Reply r;
  Params q;
  if (field(p, "minHeight")) q.num("min_height", ival(p, "minHeight"));
  need_wallet().call(r, "history", q);
  std::string out;
  append(out, "{\"txs\":[");
  bool first = true;
  for (const Val& h : list(r.result()).GetArray()) {
    if (!first) append(out, ",");
    first = false;
    append(out, history_entry(h));
  }
  append(out, "],\"viewOnly\":false}");
  return out;
}

std::string m_reserve_info() {
  Reply r;
  Params q, out;
  need_wallet().call(r, "reserve_info", q);
  const Val& s = r.result();
  return out.str("reserveRatio", text_or(s, "reserve_ratio", "")).str("reserveRatioMa", text_or(s, "reserve_ratio_ma", ""))
      .str("numStables", text_or(s, "num_stables", "0")).str("numReserves", text_or(s, "num_reserves", "0"))
      .num("hfVersion", (int64_t)number(s, "hf_version")).done();
}

struct Built {
  uint64_t amount = 0, fee = 0, minted = 0;
  size_t count = 1;
  uint64_t inputs = 0;
  std::string hash;
};

void require(bool ok, const char* message) {
  if (!ok) throw Fail(message);
}

// Builds and keeps a transaction; `check` compares it with what was asked for. Nothing is sent.
Built prepare(const char* method, Params& q, const std::function<void(Built&, const Val&)>& check) {
  discard();
  Reply r;
  need_wallet().call(r, method, q);
  prepared = text(r.result(), "prepared_id");
  Built b;
  try {
    check(b, need(r.result(), "summary"));
    require(b.amount > 0, "Nothing to send");
  } catch (...) {
    discard();
    throw;
  }
  return b;
}

using Recipients = std::vector<std::pair<std::string, uint64_t>>;

Built prepare_transfer(Params& q, const std::string& asset, const Recipients& to) {
  std::string l = "[";
  for (const auto& t : to) {
    Params one;
    if (l.size() > 1) l += ",";
    l += one.str("address", t.first).str("amount", std::to_string(t.second)).done();
  }
  q.str("asset", asset).raw("recipients", l + "]");
  return prepare("prepare_transfer", q, [&](Built& b, const Val& s) {
    require(text(s, "asset") == asset, "Built transaction uses a different asset");
    const Val& got = list(need(s, "recipients"));
    require(got.Size() == to.size(), "Built transaction pays other recipients");
    for (size_t i = 0; i < to.size(); i++) {
      const Val& g = got[(rapidjson::SizeType)i];
      require(text(g, "address") == to[i].first, "Built transaction pays a different address");
      require(atoms(g, "amount") == to[i].second, "Built transaction pays a different amount");
      b.amount = add(b.amount, to[i].second);
    }
    b.fee = atoms(s, "fee");
    b.inputs = number(s, "inputs");
    b.hash = text(s, "txid");
  });
}

Built prepare_sweep(Params& q, const std::string& asset, const std::string& address) {
  q.str("asset", asset).str("address", address);
  return prepare("prepare_sweep_all", q, [&](Built& b, const Val& s) {
    require(text(s, "asset") == asset, "Built transaction uses a different asset");
    const Val& txs = list(need(s, "transactions"));
    require(!txs.Empty(), "The wallet built no transaction");
    for (const Val& t : txs.GetArray()) {
      const Val& to = list(need(t, "recipients"));
      require(!to.Empty(), "Could not check the built transaction");
      for (const Val& r : to.GetArray()) require(text(r, "address") == address, "Built transaction pays a different address");
    }
    b.amount = atoms(s, "amount");
    b.fee = atoms(s, "fee");
    b.count = txs.Size();
    b.inputs = number(s, "inputs");
    b.hash = text(txs[0], "txid");
  });
}

Built prepare_convert(Params& q, const std::string& from, const std::string& to, uint64_t amount, const std::string& address) {
  q.str("from_asset", from).str("to_asset", to).str("amount", std::to_string(amount));
  if (address != own) q.str("destination", address);
  return prepare("prepare_convert", q, [&](Built& b, const Val& s) {
    require(text(s, "from_asset") == from && text(s, "to_asset") == to, "Built conversion uses different assets");
    b.amount = atoms(s, "amount_in");
    require(b.amount == amount, "Built conversion spends a different amount");
    // named only when it is not this wallet
    const std::string paid = text_or(s, "destination", "");
    require(paid.empty() ? is_own(address) : paid == address, "Built conversion pays a different address");
    b.minted = atoms(s, "amount_out");
    b.fee = atoms(s, "tx_fee");
    b.inputs = number(s, "inputs");
    b.hash = text(s, "tx_hash");
  });
}

std::string m_prepare_txs(const Val& p) {
  size_t n = 0;
  const char* j = sval(p, "json", &n);
  if (!json_depth_ok(j, n)) throw BadRequest("json");
  Doc d;
  d.Parse<rapidjson::kParseIterativeFlag>(j, n);
  if (d.HasParseError() || !d.IsObject()) throw BadRequest("json");
  need_wallet();
  discard();
  thaw_leftovers();

  const Val* ds = field(d, "destinations");
  if (!ds || !ds->IsArray() || ds->Empty()) throw Fail("No destination");
  const std::string src = sval(d, "sourceCurrency"), dst = sval(d, "destinationCurrency");
  check_asset(src);
  check_asset(dst);
  const bool sweep = ival(p, "sweep") != 0;
  if (sweep && src != dst) throw Fail("MAX sweep is for sends only");
  if (sweep && ds->Size() != 1) throw Fail("MAX sends to one address");
  if (src != dst && ds->Size() != 1) throw Fail("A conversion has one recipient");
  Recipients to;
  for (const Val& x : ds->GetArray()) {
    if (!x.IsObject()) throw Fail("Bad destination");
    const std::string a = sval(x, "address");
    if (a.empty()) throw Fail("Bad address");
    uint64_t amount = 0;
    if (!sweep) {
      const Val* v = field(x, "amount");
      if (v && v->IsUint64()) amount = v->GetUint64();
      else if (v && v->IsString()) amount = atoms(std::string(v->GetString(), v->GetStringLength()));
      if (amount == 0) throw Fail("Bad amount");
    }
    to.emplace_back(a, amount);
  }
  Params q;
  int64_t account = 0;
  if (const Val* a = field(d, "accountIndex"))
    if (!as_int(*a, account) || account < 0) throw Fail("Bad account index");
  q.num("account", account);
  if (const Val* subs = field(d, "subaddressIndices")) {
    if (!subs->IsArray()) throw Fail("Bad subaddress index");
    std::string l = "[";
    for (const Val& v : subs->GetArray()) {
      int64_t i = 0;
      if (!as_int(v, i) || i < 0) throw Fail("Bad subaddress index");
      l += (l.size() > 1 ? "," : "") + std::to_string(i);
    }
    if (l.size() > 1) q.raw("subaddresses", l + "]");
  }
  Built b = sweep ? prepare_sweep(q, src, to[0].first)
            : src == dst ? prepare_transfer(q, src, to)
                         : prepare_convert(q, src, dst, to[0].second, to[0].first);
  Params out;
  out.str("fee", std::to_string(b.fee)).str("amount", std::to_string(b.amount)).num("count", (int64_t)b.count).num("inputs", (int64_t)b.inputs);
  if (b.minted > 0) out.str("minted", std::to_string(b.minted));
  return out.done();
}

struct Coin {
  uint64_t amount;
  std::string key;
};

// unspent, unlocked coins of the main account, largest first
std::vector<Coin> coins(const std::string& asset) {
  check_asset(asset);
  thaw_leftovers();
  Reply r;
  Params q;
  need_wallet().call(r, "incoming_transfers", q.str("transfer_type", "available", 9).str("asset_type", asset));
  std::vector<Coin> v;
  for (const Val& c : list(need(r.result(), "transfers")).GetArray())
    if (flag(c, "unlocked")) v.push_back({atoms(c, "amount"), text(c, "key_image")});
  std::sort(v.begin(), v.end(), [](const Coin& a, const Coin& b) { return a.amount > b.amount; });
  return v;
}

std::string m_coins(const Val& p) {
  std::string out = "{\"amounts\":[";
  bool first = true;
  for (const Coin& c : coins(sval(p, "asset"))) {
    out += (first ? "\"" : ",\"") + std::to_string(c.amount) + "\"";
    first = false;
  }
  return out + "]}";
}

// Joins up to `max` coins under `below`, the largest first, at the own address. The library picks the coins itself:
// one that covers the amount, else the largest first. So the big ones are frozen while it builds.
std::string m_prepare_combine(const Val& p) {
  need_wallet();
  discard();
  const std::string asset = sval(p, "asset"), limit = sval(p, "below");
  const size_t max = (size_t)ival(p, "max");
  const uint64_t below = limit.empty() ? 0 : atoms(limit);
  std::vector<Coin> small, big;
  for (Coin& c : coins(asset)) (below && c.amount >= below ? big : small).push_back(std::move(c));
  if (small.size() < 2) throw Fail("Nothing to combine");

  struct Thaw {
    ~Thaw() { try { thaw_leftovers(); } catch (...) {} }   // tried again before the next use
  } thaw;
  if (!big.empty()) thaw_needed = true;
  for (const Coin& c : big) freeze(c.key, true);

  Params q;
  q.num("account", 0);
  Built b;
  try {
    if (small.size() <= max) {
      b = prepare_sweep(q, asset, own);
    } else {
      uint64_t sum = 0;
      for (size_t i = 0; i < max; i++) sum = add(sum, small[i].amount);
      // room for the fee, but more than the largest coin alone
      b = prepare_transfer(q, asset, {{own, sum - std::min(sum / 100, (sum - small[0].amount) / 2)}});
    }
  } catch (const Fail& e) {
    if (e.code == kNoFunds) throw Fail("Transaction cannot pay for itself", e.code);
    throw;
  }
  try {
    require(b.count == 1, "The wallet built more than one transaction");
    require(b.inputs >= 2, "Nothing to combine");
    require(b.inputs <= max, "Built transaction spends too many coins");
  } catch (...) {
    discard();
    throw;
  }
  Params out;
  return out.str("fee", std::to_string(b.fee)).str("amount", std::to_string(b.amount)).num("count", 1).num("inputs", (int64_t)b.inputs)
      .num("left", (int64_t)(small.size() - b.inputs)).str("hash", b.hash).done();
}

std::string m_relay() {
  Handle& w = need_wallet();
  if (prepared.empty()) throw Fail("This send is no longer ready \xE2\x80\x94 review it again");
  std::string id;
  id.swap(prepared);
  Reply r;
  Params q;
  std::string l;
  try {
    w.call(r, "relay_prepared", q.str("prepared_id", id));
    for (const Val& h : list(need(r.result(), "tx_hashes")).GetArray()) {
      if (!h.IsString()) odd_answer();
      l += (l.empty() ? "{\"hash\":" : ",{\"hash\":") + quote(h.GetString(), h.GetStringLength()) + "}";
    }
    if (l.empty()) odd_answer();
  } catch (const Fail& e) {
    const std::string why = e.what();
    // sent but not saved, or an answer that makes no sense, is uncertain too
    if (e.code != kUncertain && e.code != kPartly && e.code != kBroken && e.code < 1000 && why.find("was relayed") == std::string::npos) throw;
    throw Fail("Broadcast status uncertain: " + why, e.code == kPartly ? kPartly : kUncertain);
  }
  return "{\"txs\":[" + l + "]}";
}

std::string dispatch_wallet(const std::string& m, const Val& p) {
  if (m == "create") return m_open(p, true);
  if (m == "open") return m_open(p, false);
  if (m == "close") { close_wallet(); return "{\"ok\":true}"; }
  if (m == "info") return m_info();
  if (m == "node") return m_node();
  if (m == "set_daemon") {
    size_t n = 0;
    const char* uri = sval(p, "uri", &n);
    if (!loopback_uri(uri, n)) throw BadRequest("uri");
    Params q;
    need_wallet().run("set_daemon", q.str("daemon_url", uri, n).raw("socks_proxy", "null").num("daemon_timeout_secs", ival(p, "timeout")));
    return "{\"ok\":true}";
  }
  if (m == "sync" || m == "rescan") {
    Reply r;
    Params q;
    if (m == "sync") q.num("max_blocks", ival(p, "max"));
    else { discard(); q.num("height", ival(p, "height")); }
    need_wallet().call(r, m.c_str(), q);
    return scan_result(r.result());
  }
  if (m == "create_subaddress") return m_create_subaddress(p);
  if (m == "balances") return m_balances();
  if (m == "tx_history") return m_history(p);
  if (m == "reserve_info") return m_reserve_info();
  if (m == "prepare_txs") return m_prepare_txs(p);
  if (m == "coins") return m_coins(p);
  if (m == "prepare_combine") return m_prepare_combine(p);
  if (m == "relay_prepared") return m_relay();
  if (m == "discard_prepared") { discard(); return "{\"ok\":true}"; }
  if (m == "abandon") {
    Params q;
    need_wallet().run("abandon_pending_transfer", q.field("txid", p, "txid"));
    return "{\"ok\":true}";
  }
  throw Fail("Unknown method: " + m);
}

bool valid_address(const char* a, size_t n) {
  Handle w;
  Reply r;
  Params q;
  try {
    w.call(r, "validate_address", q.str("address", a, n));
  } catch (const Fail& e) {
    if (e.code == kBroken) throw;
    return false;
  }
  return flag(r.result(), "valid") && text_or(r.result(), "nettype", "") == kNetwork;
}

std::string m_selftest() {
  static const std::string known =
      "ZEPHYR3E2UhHa4tqXWs3DBHpRbQBDrX8p4eK6F3R4iozWH4zBJeG2LicLtejgizbMW3tMvemM3X6iFTnsE61mSFrFnttJDVM5uR5D";
  std::string bad = known;
  bad.back() = 'E';
#ifdef AEOLUS_TEST_STAGENET
  const bool ok = true;
#else
  const bool ok = valid_address(known.data(), known.size()) && !valid_address(bad.data(), bad.size());
#endif
  Params out;
  return out.raw("ok", bool_text(ok)).done();
}

std::string dispatch_keys(const std::string& m, const Val& p) {
  if (m == "selftest") return m_selftest();
  if (m == "version") return "{\"version\":" + quote(version()) + "}";
  if (m == "keys") return m_keys(p);
  if (m == "validate_address") {
    size_t n = 0;
    const char* a = sval(p, "address", &n);
    return valid_address(a, n) ? "{\"valid\":true}" : "{\"valid\":false,\"reason\":\"invalid address\"}";
  }
  throw Fail("Unknown method: " + m);
}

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

void respond_error(int64_t id, const std::string& msg, int code = 0) {
  write_line("{\"id\":" + std::to_string(id) + ",\"ok\":false,\"c\":" + std::to_string(code) + ",\"e\":" + quote(msg) + "}");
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
  } catch (const Fail& e) {
    respond_error(id, e.what(), e.code);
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

  engine_sandbox::lock_down(sandbox);

  Queue wq, kq;
  std::thread wt(worker, std::ref(wq), dispatch_wallet);
  std::thread kt(worker, std::ref(kq), dispatch_keys);
  write_line("{\"ev\":\"ready\",\"d\":{\"version\":" + quote(version()) + ",\"network\":" + quote(kNetwork) +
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
    doc.ParseInsitu<rapidjson::kParseIterativeFlag>(&(*j->buf)[0]);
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
        cancel_scan();
        write_line("{\"id\":" + std::to_string(id) + ",\"ok\":true,\"r\":{\"ok\":true}}");
        continue;
      }
      (method->keys_thread ? kq : wq).push(std::move(j));
    } catch (const std::exception& e) {
      respond_error(id, e.what());
    }
  }
  cancel_scan();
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
