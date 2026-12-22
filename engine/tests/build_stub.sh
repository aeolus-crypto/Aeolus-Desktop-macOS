#!/usr/bin/env bash
# Builds the real protocol layer and sandbox against a stand-in for the Zephyr core (zios_stub.cpp).
# Usage: engine/tests/build_stub.sh [out-dir]    (RAPIDJSON_INCLUDE=/path/to/rapidjson/include)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="${1:-$ROOT/engine/build-stub}"
RJ="${RAPIDJSON_INCLUDE:-}"
if [ -z "$RJ" ]; then
  for d in "$ROOT/zephyr-engine/work/zephyr/external/rapidjson/include" /usr/include /usr/local/include; do
    [ -f "$d/rapidjson/document.h" ] && RJ="$d" && break
  done
fi
[ -n "$RJ" ] && [ -f "$RJ/rapidjson/document.h" ] || { echo "rapidjson headers not found; set RAPIDJSON_INCLUDE" >&2; exit 2; }
mkdir -p "$OUT"
CXX="${CXX:-c++}"
CFLAGS=(-std=c++17 -O2 -Wall -Wextra -Wformat -Werror=format-security -fstack-protector-strong
  -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=2 -fPIE)
LDFLAGS=(-pthread)
if [ "$(uname -s)" = Linux ]; then
  CFLAGS+=(-D_GLIBCXX_ASSERTIONS -fstack-clash-protection)
  [ "$(uname -m)" != x86_64 ] || CFLAGS+=(-fcf-protection)
  LDFLAGS+=(-pie -Wl,-z,relro,-z,now -Wl,-z,noexecstack)
fi
"$CXX" "${CFLAGS[@]}" -I"$ROOT/zephyr-engine/engine" -I"$RJ" \
  "$ROOT/engine/aeolus_engine_main.cpp" "$ROOT/engine/engine_sandbox.cpp" "$HERE/zios_stub.cpp" \
  "${LDFLAGS[@]}" -o "$OUT/aeolus-engine-stub"
echo "$OUT/aeolus-engine-stub"
