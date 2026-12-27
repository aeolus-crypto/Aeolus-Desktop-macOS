/* Free every char* with zios_free. One thread at a time. */
#ifndef ZEPHYR_IOS_H
#define ZEPHYR_IOS_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct zios_wallet zios_wallet;

char* zios_selftest(int verbose);

const char* zios_version(void);

void zios_free(char* s);

void zios_free_bytes(uint8_t* p, size_t len);

void zios_configure_logging(const char* path, int console);
void zios_set_log_level(int level);

zios_wallet* zios_wallet_create(const char* config_json, char** err);

zios_wallet* zios_wallet_open_data(const char* password, int network_type,
                                   const uint8_t* keys, size_t keys_len,
                                   const uint8_t* cache, size_t cache_len, char** err);

int zios_wallet_get_data(zios_wallet* w, const char* password,
                         uint8_t** keys, size_t* keys_len,
                         uint8_t** cache, size_t* cache_len, char** err);

char* zios_wallet_mnemonic(zios_wallet* w, char** err);

int zios_wallet_close(zios_wallet* w, int save, char** err);

typedef struct {
  void* ctx;
  void (*on_progress)(void* ctx, uint64_t height, uint64_t start_height, uint64_t end_height, double percent);
  void (*on_balances)(void* ctx, const char* balance, const char* unlocked, const char* asset);
  void (*on_output)(void* ctx, int spent, int64_t height, const char* txid);
} zios_listener;

int zios_wallet_set_listener(zios_wallet* w, const zios_listener* l, char** err);

int zios_wallet_set_daemon(zios_wallet* w, const char* uri, const char* user, const char* pass, char** err);

char* zios_wallet_sync(zios_wallet* w, char** err);

void zios_wallet_stop_syncing(zios_wallet* w);

char* zios_wallet_info(zios_wallet* w, char** err);

char* zios_wallet_create_subaddress(zios_wallet* w, const char* label, int min_count, char** err);

char* zios_wallet_balances(zios_wallet* w, char** err);

char* zios_wallet_tx_history(zios_wallet* w, char** err);

char* zios_wallet_reserve_info(zios_wallet* w, char** err);

char* zios_wallet_prepare_txs(zios_wallet* w, const char* page_json, int sweep, char** err);

char* zios_wallet_coins(zios_wallet* w, const char* asset, char** err);

char* zios_wallet_prepare_combine(zios_wallet* w, const char* asset, int max_coins, const char* below, char** err);

char* zios_wallet_relay_prepared(zios_wallet* w, char** err);
void zios_wallet_discard_prepared(zios_wallet* w);

char* zios_wallet_rescan(zios_wallet* w, uint64_t height, char** err);

int zios_validate_address(const char* address, int network_type, char** reason);

#ifdef __cplusplus
}
#endif

#endif
