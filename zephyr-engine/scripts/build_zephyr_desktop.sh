#!/usr/bin/env bash
# Builds zephyr's wallet libraries natively for a desktop host (Linux now; macOS/Windows-MSYS2 later),
# against the system's (or a prefix's) Boost/OpenSSL/libsodium/unbound/zeromq.
# Usage: scripts/build_zephyr_desktop.sh [build-dir]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
Z="$ROOT/work/zephyr"
ZB="${1:-$ROOT/work/build/zephyr-desktop}"
NPROC="$(nproc 2>/dev/null || sysctl -n hw.ncpu)"
export CMAKE_POLICY_VERSION_MINIMUM=3.5
mkdir -p "$ZB"
cmake -S "$Z" -B "$ZB" -G "Unix Makefiles" \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTS=OFF -DUSE_CCACHE=ON -DUSE_DEVICE_TREZOR=OFF \
  -DBUILD_DOCUMENTATION=OFF -DUSE_READLINE=OFF -DSTATIC=OFF \
  -DARCH=x86-64 -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_C_FLAGS="-DFORCE_USE_HEAP=1"
make -C "$ZB" -j"$NPROC" wallet cryptonote_protocol
