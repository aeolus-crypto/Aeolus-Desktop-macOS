#!/usr/bin/env bash
# Builds the tor client for the Mac app from the pinned sources in macos/deps.env.
#   macos/build_tor.sh [arm64|x86_64 ...]     default: both
# On a Mac this needs only the Xcode command line tools. On Linux, set ZIG to a zig binary
# (0.14 or newer) to cross-compile; ZIG="python3 -m ziglang" works too.
#   MACOS_MIN   oldest macOS to support, default 13.0
#   BIN_NAME    output folder under app/resources/bin-mac, default the architecture
# Output: app/resources/bin-mac/<arm64|x64>/tor and BUILDINFO-tor. tor is linked only against macOS system libraries.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/macos/deps.env"
export MACOSX_DEPLOYMENT_TARGET="$MACOS_MIN" LC_ALL=C TZ=UTC
SRC="$ROOT/macos/work/sources"
NP="$(getconf _NPROCESSORS_ONLN)"
mkdir -p "$SRC"
if [ "$(uname -s)" = Darwin ]; then
  xcode-select -p >/dev/null 2>&1 || { echo "install Apple's command line tools first: xcode-select --install" >&2; exit 2; }
elif [ -z "${ZIG:-}" ]; then
  echo "not on a Mac: set ZIG to cross-compile" >&2; exit 2
fi
for T in curl make perl tar; do
  command -v "$T" >/dev/null || { echo "missing tool: $T" >&2; exit 2; }
done
# Compiler and linker settings that Homebrew suggests exporting would pull its libraries into the build.
unset CPPFLAGS CFLAGS CXXFLAGS LDFLAGS LIBS CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH LIBRARY_PATH

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

fetch() {  # <file> <sha256> <urls>
  local FILE="$1" SHA="$2" URLS="$3" U
  if [ -f "$SRC/$FILE" ] && [ "$(sha256 "$SRC/$FILE")" = "$SHA" ]; then return 0; fi
  rm -f "$SRC/$FILE"
  for U in $URLS; do
    echo "fetch $U"
    curl --proto '=https' --tlsv1.2 -fL --retry 3 --connect-timeout 30 --speed-limit 1000 --speed-time 60 -o "$SRC/$FILE.part" "$U" || continue
    if [ "$(sha256 "$SRC/$FILE.part")" = "$SHA" ]; then mv "$SRC/$FILE.part" "$SRC/$FILE"; return 0; fi
    echo "sha256 MISMATCH for $U" >&2; rm -f "$SRC/$FILE.part"
  done
  echo "could not fetch $FILE with sha256 $SHA" >&2; exit 1
}

unpack() {  # <file> <dir>
  mkdir -p "$2"
  tar -xzf "$SRC/$1" -C "$2" --strip-components 1
}

fetch "$OPENSSL_FILE" "$OPENSSL_SHA256" "$OPENSSL_URLS"
fetch "$LIBEVENT_FILE" "$LIBEVENT_SHA256" "$LIBEVENT_URLS"
fetch "$ZLIB_FILE" "$ZLIB_SHA256" "$ZLIB_URLS"
fetch "$TOR_FILE" "$TOR_SHA256" "$TOR_URLS"

build() {  # <arm64|x86_64>
  local ARCH="$1" CPU SSL_TARGET P B OUT STRIP_AT_LINK= CPU_NAME
  case "$ARCH" in
    arm64) CPU=aarch64; SSL_TARGET=darwin64-arm64-cc;;
    x64|x86_64) ARCH=x64; CPU=x86_64; SSL_TARGET=darwin64-x86_64-cc;;
    *) echo "unknown architecture $ARCH (arm64 or x86_64)" >&2; exit 1;;
  esac
  CPU_NAME="$CPU"; [ "$ARCH" = arm64 ] && CPU_NAME=arm64
  # Configure scripts split paths on spaces, so everything is built in a temporary directory.
  B="$(mktemp -d "${TMPDIR:-/tmp}/aeolus-tor.XXXXXX")"; B="$(cd "$B" && pwd -P)"; P="$B/prefix"
  mkdir -p "$P" "$B/tools"
  if [ "$(uname -s)" = Darwin ]; then
    printf '#!/bin/sh\nexec "%s" -arch %s -isysroot "%s" -ffile-prefix-map=%s=. "$@"\n' "$(xcrun -f clang)" "$CPU_NAME" "$(xcrun --sdk macosx --show-sdk-path)" "$B" > "$B/tools/aeolus-cc"
    export AR="$(xcrun -f ar)" RANLIB="$(xcrun -f ranlib)"
  else
    # zig defines NDEBUG when optimising, and tor refuses to build without its assertions.
    printf '#!/bin/sh\nexec %s cc -target %s-macos.%s -ffile-prefix-map=%s=. "$@" -UNDEBUG\n' "$ZIG" "$CPU" "$MACOSX_DEPLOYMENT_TARGET" "$B" > "$B/tools/aeolus-cc"
    printf '#!/bin/sh\nexec %s ar "$@"\n' "$ZIG" > "$B/tools/ar"
    printf '#!/bin/sh\nexec %s ranlib "$@"\n' "$ZIG" > "$B/tools/ranlib"
    export AR="$B/tools/ar" RANLIB="$B/tools/ranlib"
    STRIP_AT_LINK=-s
  fi
  chmod +x "$B/tools/"*
  # OpenSSL embeds the compiler command, so it is found through PATH to keep the build path out of tor.
  export CC=aeolus-cc PATH="$B/tools:$PATH"
  # A newer SDK also declares functions that the oldest supported macOS lacks. Configure would pick
  # them and tor would crash there, so any such call stops the build.
  export CFLAGS="-O2 -fPIC -fstack-protector-strong -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=2 -Werror=unguarded-availability-new"
  export ac_cv_func_pipe2=no ac_cv_func_accept4=no
  # An explicit --build that differs from --host keeps configure from running test programs, so both
  # architectures build the same way on either kind of Mac.
  local BUILD; BUILD="$(uname -m | sed 's/arm64/aarch64/')-pc-linux-gnu"
  [ "$(uname -s)" = Darwin ] && BUILD="$(uname -m | sed 's/arm64/aarch64/')-apple-darwin$(uname -r)"
  local CROSS=(--build="$BUILD" --host="$CPU-apple-darwin")

  echo "== $ARCH: OpenSSL $OPENSSL_VERSION"
  unpack "$OPENSSL_FILE" "$B/openssl"
  (cd "$B/openssl" && ./Configure "$SSL_TARGET" no-shared no-dso no-engine no-tests no-docs no-apps \
      no-ssl3 no-weak-ssl-ciphers --prefix="$P" --libdir=lib --openssldir=/private/etc/ssl $CFLAGS &&
    make -j"$NP" build_libs ENGINESDIR=/usr/lib/engines-3 MODULESDIR=/usr/lib/ossl-modules && make install_dev) > "$B/log" 2>&1 || fail "$B/log"
  echo "== $ARCH: libevent $LIBEVENT_VERSION"
  unpack "$LIBEVENT_FILE" "$B/libevent"
  (cd "$B/libevent" && ./configure "${CROSS[@]}" --prefix="$P" --disable-shared --enable-static --with-pic \
      --disable-openssl --disable-libevent-regress --disable-samples --disable-debug-mode &&
    make -j"$NP" && make install) > "$B/log" 2>&1 || fail "$B/log"
  echo "== $ARCH: zlib $ZLIB_VERSION"
  unpack "$ZLIB_FILE" "$B/zlib"
  (cd "$B/zlib" && CHOST="$CPU-apple-darwin" ./configure --static --prefix="$P" --uname=Darwin &&
    make -j"$NP" libz.a AR="$AR" ARFLAGS=rcs RANLIB="$RANLIB" &&
    install -m 0644 libz.a "$P/lib/" && install -m 0644 zlib.h zconf.h "$P/include/") > "$B/log" 2>&1 || fail "$B/log"
  echo "== $ARCH: tor $TOR_VERSION"
  unpack "$TOR_FILE" "$B/tor"
  # --disable-system-torrc: never read /usr/local/etc/tor, which Homebrew users can write to.
  # zig's macOS headers lack readpassphrase; tor then uses its own copy.
  [ "$(uname -s)" = Darwin ] || export ac_cv_func_readpassphrase=no
  (cd "$B/tor" && ./configure "${CROSS[@]}" --prefix=/usr/local --disable-system-torrc --disable-tool-name-check \
      --disable-asciidoc --disable-manpage --disable-html-manual --disable-unittests --disable-systemd \
      --disable-lzma --disable-zstd --disable-module-relay --disable-module-dirauth --disable-dependency-tracking \
      --enable-static-openssl --with-openssl-dir="$P" --enable-static-libevent --with-libevent-dir="$P" \
      --enable-static-zlib --with-zlib-dir="$P" &&
    make -j"$NP" src/app/tor LDFLAGS="$STRIP_AT_LINK") > "$B/log" 2>&1 || fail "$B/log"

  OUT="$ROOT/app/resources/bin-mac/${BIN_NAME:-$ARCH}"
  mkdir -p "$OUT"
  if [ "$(uname -s)" = Darwin ]; then
    strip "$B/tor/src/app/tor"
    codesign --force --sign - --options runtime "$B/tor/src/app/tor"
  fi
  install -m 0755 "$B/tor/src/app/tor" "$OUT/tor"
  if [ "$(uname -s)" = Darwin ]; then
    "$ROOT/macos/check_hardening.sh" "$OUT/tor" "$CPU_NAME" "$MACOSX_DEPLOYMENT_TARGET"
  else
    python3 "$ROOT/macos/check_tor.py" "$OUT/tor" "$ARCH" "$MACOSX_DEPLOYMENT_TARGET"
  fi
  {
    echo "tor $TOR_VERSION, openssl $OPENSSL_VERSION, libevent $LIBEVENT_VERSION, zlib $ZLIB_VERSION"
    echo "arch: $CPU_NAME, macOS $MACOSX_DEPLOYMENT_TARGET+, built on $(uname -s) with $(cd "$B" && "$CC" --version | head -1)"
    echo "sha256: $(sha256 "$OUT/tor")"
  } > "$OUT/BUILDINFO-tor"
  rm -rf "$B"
}

fail() { tail -40 "$1" >&2; echo "build failed, full log: $1" >&2; exit 1; }

[ $# -gt 0 ] || set -- arm64 x86_64
for A in "$@"; do (build "$A"); done
