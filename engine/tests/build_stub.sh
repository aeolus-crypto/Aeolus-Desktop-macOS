#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ENG="$(cd "$HERE/.." && pwd)"
OUT="${1:-$ENG/build-stub}"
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
"$CXX" "${CFLAGS[@]}" -I"$ENG/third_party" -I"$ENG/third_party/rapidjson/include" -I"$ENG" \
  "$ENG/aeolus_engine_main.cpp" "$ENG/engine_sandbox.cpp" "$HERE/ffi_stub.cpp" "$HERE/sandbox_probe.cpp" \
  "${LDFLAGS[@]}" -o "$OUT/aeolus-engine-stub"
echo "$OUT/aeolus-engine-stub"
