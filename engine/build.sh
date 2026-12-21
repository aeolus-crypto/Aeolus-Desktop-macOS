#!/usr/bin/env bash
# Builds aeolus-engine for this desktop host. Run zephyr-engine/scripts/setup_tree.sh (ZIOS_BACKPORTS=1)
# and zephyr-engine/scripts/build_zephyr_desktop.sh first.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ZE="$ROOT/zephyr-engine"
Z="$ZE/work/zephyr"; ZCPP="$ZE/work/zephyr-cpp"; ZB="$ZE/work/build/zephyr-desktop"
. "$ZE/pins.env"
BP="$(git -C "$Z" diff --quiet -- src/wallet/wallet2.cpp && echo off || echo on)"
SOURCES="zephyr $ZEPHYR_TAG $(git -C "$Z" rev-parse --short=12 HEAD), zephyr-cpp $(git -C "$ZCPP" rev-parse --short=12 HEAD), backports $BP, desktop $(uname -s)-$(uname -m)"
OUT="${OUT:-$ROOT/engine/build}"
cmake -S "$ROOT/engine" -B "$OUT" -DCMAKE_BUILD_TYPE=Release \
  -DZEPHYR_CPP="$ZCPP" -DZEPHYR_SRC="$Z" -DZEPHYR_BUILD="$ZB" -DZIOS_SOURCES="$SOURCES"
cmake --build "$OUT" -j"$(nproc 2>/dev/null || sysctl -n hw.ncpu)"
strip "$OUT/aeolus-engine" 2>/dev/null || true
mkdir -p "$ROOT/app/resources/bin"
cp "$OUT/aeolus-engine" "$ROOT/app/resources/bin/"
ls -l "$ROOT/app/resources/bin/aeolus-engine"
