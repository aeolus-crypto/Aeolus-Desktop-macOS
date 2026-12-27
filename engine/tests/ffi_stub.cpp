// Stands in for libzephyr_wallet_ffi in the tests of aeolus-engine. No platform code here.
// Coins 7000, 5000, 3000 of ZPH, and 100000 (big). The label of create_subaddress sets how relay_prepared ends.
#include <cstdlib>
#include <cstring>
#include <map>
#include <mutex>
#include <string>
#include <vector>

#include "rapidjson/document.h"
#include "zephyr_wallet_ffi.h"

std::string sandbox_probe();

namespace {
using Doc = rapidjson::Document;

struct Coin { std::string key; unsigned long long amount; bool frozen; };
struct Wallet {
  std::string password, mnemonic, daemon, relay = "ok", freezes, prepared;
  std::vector<Coin> coins{{"k7", 7000, false}, {"k5", 5000, false}, {"k3", 3000, false}, {"k100", 100000, true}};   // frozen by a crash
  bool open = false;
  int subaddresses = 1, ids = 0;
};
std::mutex mu;
std::map<uint64_t, Wallet> wallets;
uint64_t next_id = 1;

const std::string kOwn = "ZEPHYR-OWN";
const std::string kTx(64, 'a');

std::string q(const std::string& s) {
  std::string o = "\"";
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { o += '\\'; o += (char)c; }
    else if (c < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); o += b; }
    else o += (char)c;
  }
  return o + "\"";
}
std::string s(const Doc& d, const char* k) { return d.HasMember(k) && d[k].IsString() ? std::string(d[k].GetString(), d[k].GetStringLength()) : ""; }

struct Err { int code; std::string message; };

#pragma GCC diagnostic ignored "-Winfinite-recursion"
__attribute__((noinline)) int recurse(int n) {
  volatile char buf[4096];
  buf[0] = (char)n;
  return recurse(n + 1) + buf[0];
}

std::string prepare(Wallet& w, const Doc& d, bool sweep) {
  unsigned long long sum = 0, want = 0;
  int inputs = 0;
  std::string to = s(d, "address");
  if (!sweep) { to = d["recipients"][0]["address"].GetString(); want = std::strtoull(d["recipients"][0]["amount"].GetString(), nullptr, 10); }
  for (Coin& c : w.coins)
    if (!c.frozen && (sweep || sum < want + 1)) { sum += c.amount; inputs++; }
  if (sum < 2) throw Err{13, "insufficient funds: No unlocked balance"};
  if (sweep) want = sum - 1;
  if (to == "ZEPHYR-TWISTED") to = "ZEPHYR-THIEF";
  w.prepared = "p" + std::to_string(++w.ids);
  std::string r = "[{\"address\":" + q(to) + ",\"amount\":\"" + std::to_string(want) + "\"}]";
  std::string sum_txt = "\"asset\":" + q(s(d, "asset")) + ",\"amount\":\"" + std::to_string(want) + "\",\"fee\":\"1\",\"inputs\":" + std::to_string(inputs);
  std::string tx = "{\"txid\":" + q(kTx) + "," + sum_txt + ",\"recipients\":" + r + "}";
  return "{\"prepared_id\":" + q(w.prepared) + ",\"summary\":" + (sweep ? "{" + sum_txt + ",\"transactions\":[" + tx + "]}" : tx) + "}";
}

std::string run(Wallet& w, const std::string& m, const Doc& d) {
  if (m == "validate_address") {
    const std::string a = s(d, "address");
    if (a == "CRASH-SEGV") { volatile int* p = nullptr; *p = 1; }
    if (a == "CRASH-ABORT") std::abort();
    if (a == "CRASH-STACK") recurse(0);
    if (a.rfind("ZEPHYR", 0) != 0 || a.back() == 'E') throw Err{2, "invalid address: stub"};
    return "{\"valid\":true,\"nettype\":" + q(a == "ZEPHYR-TESTNET" ? "testnet" : "mainnet") + "}";
  }
  if (m == "create" || m == "restore" || m == "open") {
    if (m == "open" && s(d, "password") == "wrong") throw Err{9, "wrong password, or the wallet file was modified"};
    w.open = true;
    w.password = s(d, "password");
    w.mnemonic = m == "restore" ? s(d, "mnemonic") : "abandon \"quoted\" words\\ stub";
    w.daemon = d["config"]["daemon_url"].GetString();
    return "{\"primary_address\":" + q(kOwn) + ",\"restore_height\":0,\"mnemonic\":" + q(w.mnemonic) + "}";
  }
  if (!w.open) throw Err{18, "no wallet is open"};
  if (m == "close") { w.open = false; return "{}"; }
  if (m == "export_keys") return "{\"private_view_key\":" + q(w.password) + ",\"private_spend_key\":\"x\"}";
  if (m == "export_seed") return "{\"mnemonic\":" + q(w.mnemonic) + "}";
  if (m == "status") {
    std::string e = "{\"daemon\":" + q(w.daemon) + ",\"freezes\":" + q(w.freezes) + ",\"probe\":" + sandbox_probe() + "}";
    return "{\"synced_height\":5,\"daemon_height\":9,\"restore_height\":1,\"daemon_error\":" + q(e) + "}";
  }
  if (m == "set_daemon") {
    if (!d.HasMember("socks_proxy") || !d["socks_proxy"].IsNull()) throw Err{1, "socks_proxy must be null"};
    w.daemon = s(d, "daemon_url") + " " + std::to_string(d["daemon_timeout_secs"].GetInt());
    return "{}";
  }
  if (m == "sync" || m == "rescan") {
    const long h = m == "sync" ? (long)d["max_blocks"].GetInt() : (long)d["height"].GetInt();
    return "{\"blocks_scanned\":1,\"synced_height\":" + std::to_string(h) + ",\"daemon_height\":20,\"blocks_rolled_back\":0,\"cancelled\":false,\"done\":true,\"outputs_found\":0}";
  }
  if (m == "list_subaddresses") {
    std::string l;
    for (int i = 0; i < w.subaddresses; i++) l += i ? ",{}" : "{}";
    return "[" + l + "]";
  }
  if (m == "create_subaddress") {
    const std::string label = s(d, "label");
    if (label.rfind("relay:", 0) == 0) w.relay = label.substr(6);
    return "{\"minor\":" + std::to_string(w.subaddresses++) + ",\"address\":\"ZEPHYR-SUB\"}";
  }
  if (m == "get_address_index") {
    if (s(d, "address") == "ZEPHYR-SUB") return "{\"index\":{\"major\":0,\"minor\":1}}";
    throw Err{2, "invalid address: not of this wallet"};
  }
  if (m == "balances") {
    const std::string z = "{\"total\":\"0\",\"unlocked\":\"0\",\"pending_in\":\"0\",\"pending_out\":\"0\"}";
    return "{\"ZPH\":{\"total\":\"115\",\"unlocked\":\"15\"},\"ZSD\":" + z + ",\"ZRS\":" + z + ",\"ZYS\":" + z + "}";
  }
  if (m == "history") {
    auto e = [](const std::string& kind, const std::string& h, const std::string& amount, const std::string& to, const std::string& conv) {
      return "{\"kind\":" + q(kind) + ",\"txid\":" + q(kind + amount) + ",\"height\":" + h + ",\"confirmations\":3,\"timestamp\":7,\"asset\":\"ZPH\",\"amount\":\"" + amount +
             "\",\"fee\":\"" + (kind == "incoming" ? "0" : "2") + "\",\"recipients\":" + to + ",\"conversion\":" + conv + ",\"locked\":false}";
    };
    const std::string own = "[{\"address\":\"ZEPHYR-SUB\",\"amount\":\"40\"}]", other = "[{\"address\":\"ZEPHYR-X\",\"amount\":\"30\"}]";
    const std::string p = e("pending", "null", "40", own, "null") + "," + e("pending", "null", "30", other, "null");
    if (d.HasMember("kinds")) return "[" + p + "]";
    return "[" + e("incoming", "4", "9", "[]", "null") + "," + e("outgoing", "5", "0", "[]", "null") + "," + e("outgoing", "5", "30", "[]", "null") + "," +
           e("conversion", "6", "8", "[]", "{\"to_asset\":\"ZSD\",\"amount_out\":\"16\"}") + "," + e("failed", "null", "31", other, "null") + "," + p + "]";
  }
  if (m == "incoming_transfers") {
    std::string l;
    for (const Coin& c : w.coins)
      l += (l.empty() ? "" : ",") + std::string("{\"amount\":\"") + std::to_string(c.amount) + "\",\"key_image\":" + q(c.key) + ",\"unlocked\":true,\"frozen\":" + (c.frozen ? "true}" : "false}");
    return "{\"transfers\":[" + l + "]}";
  }
  if (m == "freeze" || m == "thaw") {
    for (Coin& c : w.coins) if (c.key == s(d, "key_image")) c.frozen = m == "freeze";
    w.freezes += m[0] + s(d, "key_image") + " ";
    return "{}";
  }
  if (m == "prepare_sweep_all") return prepare(w, d, true);
  if (m == "prepare_transfer") return prepare(w, d, false);
  if (m == "discard_prepared") { w.prepared.clear(); return "{}"; }
  if (m == "relay_prepared") {
    if (s(d, "prepared_id") != w.prepared) throw Err{1, "invalid argument: unknown prepared_id"};
    w.prepared.clear();
    if (w.relay == "ok") return "{\"kind\":\"transfer\",\"tx_hashes\":[" + q(kTx) + "]}";
    if (w.relay == "odd") return "{}";
    if (w.relay == "unsaved") throw Err{10, "wallet file: " + kTx + " was relayed, but recording that failed"};
    throw Err{std::atoi(w.relay.c_str()), "the relay of " + kTx + " is uncertain (stub)"};
  }
  if (m == "abandon_pending_transfer") { w.freezes += "abandon:" + s(d, "txid"); return "{\"released_inputs\":1}"; }
  throw Err{17, "unknown method"};
}

ZephyrWalletBuf buf(const std::string& t) {
  ZephyrWalletBuf b{};
  b.len = t.size();
  b.ptr = static_cast<uint8_t*>(std::malloc(t.size()));
  std::memcpy(b.ptr, t.data(), t.size());
  return b;
}
}

extern "C" {
uint64_t zephyr_wallet_new(void) {
  std::lock_guard<std::mutex> g(mu);
  wallets[next_id];
  return next_id++;
}
ZephyrWalletBuf zephyr_wallet_dispatch(uint64_t id, const uint8_t* m, size_t ml, const uint8_t* p, size_t pl) {
  Wallet* w;
  { std::lock_guard<std::mutex> g(mu); w = &wallets.at(id); }
  Doc d;
  d.Parse(reinterpret_cast<const char*>(p), pl);
  try {
    if (d.HasParseError() || !d.IsObject()) throw Err{1, "invalid argument: params"};
    return buf("{\"schema_version\":1,\"ok\":true,\"result\":" + run(*w, std::string((const char*)m, ml), d) + "}");
  } catch (const Err& e) {
    return buf("{\"schema_version\":1,\"ok\":false,\"error\":{\"code\":" + std::to_string(e.code) + ",\"message\":" + q(e.message) + "}}");
  }
}
int32_t zephyr_wallet_cancel(uint64_t) { return 0; }
int32_t zephyr_wallet_destroy(uint64_t id) {
  std::lock_guard<std::mutex> g(mu);
  wallets.erase(id);
  return 0;
}
void zephyr_wallet_buf_free(ZephyrWalletBuf b) {
  if (b.ptr) std::memset(b.ptr, 0, b.len);
  std::free(b.ptr);
}
const char* zephyr_wallet_version(void) { return "stub-1"; }
}
