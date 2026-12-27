#!/usr/bin/env bash
# The app's wallet code and engine on this Mac: sends, swaps and combines on a private test chain, and the upgrade
# of a wallet made by the released 1.3.2.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
export MACOS_MIN=13.0
. "$ROOT/macos/ffi.env"
A="$(uname -m)"
W="$ROOT/macos/work/chain-test"
case "$A" in
  arm64)  BIN=arm64; OLD=apple-silicon; OLD_SHA256=72e036c6e1689ffadac5f0a27f590bc229221776b5cbd9cbef2424e4113df763 ;;
  x86_64) BIN=x64;   OLD=intel;         OLD_SHA256=b443d595961a3157e4007d72ccb60718bc8236b6c3433059642c9fd3cffc280c ;;
esac
mkdir -p "$W"

"$ROOT/macos/build_engine.sh" "$A"
cmake -S "$ROOT/engine" -B "$W/engine" -DAEOLUS_TEST_STAGENET=ON -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOS_MIN" \
  -DZEPHYR_FFI_LIB="$ROOT/macos/work/ffi/$A-$MACOS_MIN/libzephyr_wallet_ffi.a"
cmake --build "$W/engine"

fetch_node() {
  local TAG SHA NAME
  read -r NAME TAG SHA <<<"$(grep '^zephyr-rs ' <<<"$FFI_REPOS")"
  [ -d "$W/zephyr-rs/.git" ] || git init -q "$W/zephyr-rs"
  git -C "$W/zephyr-rs" fetch -q --depth 1 "$FFI_GIT/$NAME.git" "refs/tags/$TAG"
  git -C "$W/zephyr-rs" -c advice.detachedHead=false checkout -q --force "$SHA"
}
fetch_node
rustup toolchain install "$RUST_VERSION" --profile minimal
(cd "$W/zephyr-rs" && RUSTUP_TOOLCHAIN="$RUST_VERSION" CARGO_TARGET_DIR="$W/node" cargo build --release --locked -p zephyr-node)

DMG="Aeolus-Wallet-v1.3.2-$OLD.dmg"
curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$W/$DMG" \
  "https://github.com/aeolus-crypto/aeolus-desktop-macos/releases/download/v1.3.2/$DMG"
echo "$OLD_SHA256  $W/$DMG" | shasum -a 256 -c -
MNT="$(mktemp -d)"
hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$W/$DMG" >/dev/null
cp "$MNT/Aeolus Wallet.app/Contents/Resources/bin/aeolus-engine" "$W/aeolus-engine-1.3.2"
hdiutil detach -force "$MNT" >/dev/null
git -C "$ROOT" fetch -q --depth 1 origin refs/tags/v1.3.2
mkdir -p "$W/1.3.2"
git -C "$ROOT" archive FETCH_HEAD app/src | tar -x -C "$W/1.3.2"
python3 -m venv "$W/python"
"$W/python/bin/pip" install -q --only-binary :all: pynacl==1.6.2 pycryptodome

cd "$ROOT/app"
ZEPHYRD_RS_BIN="$W/node/release/zephyrd-rs" AEOLUS_TEST_ENGINE="$W/engine/aeolus-engine" \
AEOLUS_ENGINE="$ROOT/app/resources/bin-mac/$BIN/aeolus-engine" AEOLUS_132_ENGINE="$W/aeolus-engine-1.3.2" \
AEOLUS_132_SRC="$W/1.3.2/app/src" AEOLUS_TEST_PYTHON="$W/python/bin/python3" \
  node --test --test-force-exit --test-reporter=spec tests/real/*.test.js | tee "$W/result.txt"
grep -q '^ℹ skipped 0' "$W/result.txt"
