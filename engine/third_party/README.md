- `zephyr_wallet_ffi.h`: C interface of zephyr-wallet-ffi 0.9.5 (MIT), unchanged from the signed release.
- `rapidjson/`: the headers used here, unchanged from github.com/Tencent/rapidjson commit
  129d19ba7f496df5e33658527a7158c79b99c21c (MIT, see license.txt).

The library itself is not in this folder. `macos/build_ffi.sh` builds it from the commits pinned in `macos/ffi.env`.
