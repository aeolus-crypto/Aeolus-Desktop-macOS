#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
. "$ROOT/macos/deps.env"
. "$ROOT/macos/ffi.env"
export MACOS_MIN
A="${1:-$(uname -m)}"
case "$A" in
  arm64)  OUTA=arm64 ;;
  x86_64) OUTA=x64 ;;
  *) echo "usage: $0 <arm64|x86_64>" >&2; exit 2 ;;
esac
"$ROOT/macos/build_ffi.sh" "$A"
FFI="$ROOT/macos/work/ffi/$A-$MACOS_MIN"
cmp "$FFI/include/zephyr_wallet_ffi.h" "$ROOT/engine/third_party/zephyr_wallet_ffi.h"

unset CPPFLAGS CFLAGS CXXFLAGS LDFLAGS LIBS CPATH CPLUS_INCLUDE_PATH LIBRARY_PATH
unset CMAKE_PREFIX_PATH CMAKE_GENERATOR CMAKE_TOOLCHAIN_FILE
EB="$ROOT/macos/work/engine-build-$A-$MACOS_MIN"
# a call the oldest macOS lacks must stop the build
cmake -S "$ROOT/engine" -B "$EB" -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES="$A" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOS_MIN" -DCMAKE_OSX_SYSROOT="$(xcrun --sdk macosx --show-sdk-path)" \
  -DCMAKE_CXX_COMPILER="$(xcrun -f clang++)" -DZEPHYR_FFI_LIB="$FFI/libzephyr_wallet_ffi.a" \
  -DCMAKE_CXX_FLAGS="-Werror=unguarded-availability-new -ffile-prefix-map=$ROOT=."
cmake --build "$EB"

BIN="$ROOT/app/resources/bin-mac/${BIN_NAME:-$OUTA}"
mkdir -p "$BIN"
rm -f "$BIN/aeolus-engine" "$BIN/BUILDINFO-engine"
install -m 0755 "$EB/aeolus-engine" "$BIN/aeolus-engine"
strip "$BIN/aeolus-engine"
codesign --force --sign - "$BIN/aeolus-engine"
"$ROOT/macos/check_hardening.sh" "$BIN/aeolus-engine" "$A" "$MACOS_MIN"
{
  echo "built-from: $(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
  echo "arch: $A, macOS $MACOS_MIN+, $(xcrun clang --version | head -1), SDK $(xcrun --sdk macosx --show-sdk-version)"
  cat "$FFI/BUILDINFO-ffi"
  (cd "$BIN" && shasum -a 256 aeolus-engine)
} > "$BIN/BUILDINFO-engine"

if [ "$A" = arm64 ] && [ "$(uname -m)" != arm64 ]; then
  echo "== smoke test skipped: an arm64 engine can't run on an Intel Mac"
elif [ "$A" = x86_64 ] && [ "$(uname -m)" = arm64 ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
  echo "== smoke test skipped: Rosetta is not installed (softwareupdate --install-rosetta)"
else
  python3 -I "$ROOT/macos/smoke_engine.py" "$BIN/aeolus-engine" "$FFI_VERSION"
fi
