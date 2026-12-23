#!/usr/bin/env bash
# Builds aeolus-engine for macOS, statically linked against the pinned, hash-checked dependencies in
# macos/deps.env, so the engine needs only macOS's own libraries.
#
# Run on a Mac with Xcode or the Command Line Tools, cmake and pkg-config:
#   macos/build_engine.sh arm64      Apple Silicon
#   macos/build_engine.sh x86_64     Intel (builds on an Apple Silicon Mac too; the smoke test needs Rosetta)
# Output: app/resources/bin-mac/<arm64|x64>/aeolus-engine and BUILDINFO-engine. Tor: macos/build_tor.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/macos/deps.env"
A="${1:-$(uname -m)}"
case "$A" in
  arm64)  HOST=aarch64-apple-darwin; OSSL_TARGET=darwin64-arm64-cc;  ZARCH=armv8-a; NO_AES=ON;  B2ARCH=arm; OUTA=arm64 ;;
  x86_64) HOST=x86_64-apple-darwin;  OSSL_TARGET=darwin64-x86_64-cc; ZARCH=x86-64;  NO_AES=OFF; B2ARCH=x86; OUTA=x64 ;;
  *) echo "usage: $0 <arm64|x86_64>" >&2; exit 2 ;;
esac
[ "$(uname -s)" = Darwin ] || { echo "macos/build_engine.sh runs on macOS" >&2; exit 2; }
xcode-select -p >/dev/null 2>&1 || { echo "install Apple's command line tools first: xcode-select --install" >&2; exit 2; }
for t in cmake pkg-config xcrun shasum curl git make perl python3; do
  command -v "$t" >/dev/null || { echo "missing tool: $t" >&2; exit 2; }
done

WORK="$ROOT/macos/work"            # git-ignored
SRC="$WORK/sources"
P="$WORK/prefix-$A-$MACOS_MIN"                # static dependency prefix (kept between builds)
BLD="$WORK/deps-build-$A-$MACOS_MIN"
NP="$(sysctl -n hw.ncpu)"
SDK="$(xcrun --sdk macosx --show-sdk-path)"
for d in "$ROOT" "$SDK"; do
  case "$d" in *[[:space:]]*) echo "the build can't use a path with spaces: $d" >&2; exit 2 ;; esac
done
CLANG="$(xcrun -f clang)"; CLANGXX="$(xcrun -f clang++)"
# Compiler and linker settings that Homebrew suggests exporting would pull its libraries into the build.
unset CPPFLAGS CFLAGS CXXFLAGS LDFLAGS LIBS CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH LIBRARY_PATH
unset CMAKE_PREFIX_PATH CMAKE_GENERATOR CMAKE_TOOLCHAIN_FILE BOOST_ROOT
export MACOSX_DEPLOYMENT_TARGET="$MACOS_MIN"
export SDKROOT="$SDK"
# Only the prefix: never Homebrew's or MacPorts' copies of these libraries.
export PKG_CONFIG_LIBDIR="$P/lib/pkgconfig" PKG_CONFIG_PATH=""
MAP="-ffile-prefix-map=$ROOT=. -ffile-prefix-map=$BLD=deps"
TARGET_FLAGS="-arch $A -mmacosx-version-min=$MACOS_MIN -isysroot $SDK"
# A newer SDK also declares functions that the oldest supported macOS lacks. Any call to one stops the
# build here instead of crashing the wallet there.
GUARD="-Werror=unguarded-availability-new"
export ac_cv_func_pipe2=no ac_cv_func_accept4=no
HARD="-O2 -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2 $GUARD"
IGNORE_PREFIXES="/opt/homebrew;/usr/local;/opt/local"

mkdir -p "$SRC"
fetch() {  # <file> <sha256> <urls>
  local FILE="$1" SHA="$2" URLS="$3" U
  if [ -f "$SRC/$FILE" ] && echo "$SHA  $SRC/$FILE" | shasum -a 256 -c --quiet - 2>/dev/null; then return 0; fi
  rm -f "$SRC/$FILE"
  for U in $URLS; do
    echo "fetch $U"
    curl --proto '=https' --tlsv1.2 -fL --retry 3 --connect-timeout 30 --speed-limit 1000 --speed-time 60 -o "$SRC/$FILE.part" "$U" || continue
    if echo "$SHA  $SRC/$FILE.part" | shasum -a 256 -c --quiet - 2>/dev/null; then mv "$SRC/$FILE.part" "$SRC/$FILE"; return 0; fi
    echo "sha256 MISMATCH for $U" >&2; rm -f "$SRC/$FILE.part"
  done
  echo "could not fetch $FILE with sha256 $SHA" >&2; exit 1
}
unpack() {  # <file> -> prints the directory
  local D="$BLD/$(basename "$1" | sed -E 's/\.(orig\.)?tar\.(gz|bz2|xz)$//')"
  rm -rf "$D" && mkdir -p "$D" && tar -xf "$SRC/$1" -C "$D" --strip-components 1 && echo "$D"
}

fetch "$OPENSSL_FILE" "$OPENSSL_SHA256" "$OPENSSL_URLS"
fetch "$SODIUM_FILE" "$SODIUM_SHA256" "$SODIUM_URLS"
fetch "$EXPAT_FILE" "$EXPAT_SHA256" "$EXPAT_URLS"
fetch "$UNBOUND_FILE" "$UNBOUND_SHA256" "$UNBOUND_URLS"
fetch "$ZEROMQ_FILE" "$ZEROMQ_SHA256" "$ZEROMQ_URLS"
fetch "$BOOST_FILE" "$BOOST_SHA256" "$BOOST_URLS"
# The stamp is written last, so an interrupted setup can't leave a tree without the security patches.
Z="$ROOT/zephyr-engine"
STAMP="$(cd "$Z" && find pins.env patches -type f | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256)"
if [ "$(cat "$Z/work/.patched" 2>/dev/null)" != "$STAMP" ]; then
  rm -rf "$Z/work"
  ZIOS_BACKPORTS=1 "$Z/scripts/setup_tree.sh"
  echo "$STAMP" > "$Z/work/.patched"
fi

ZB="$Z/work/build/zephyr-macos-$A-$MACOS_MIN"
EB="$WORK/engine-build-$A-$MACOS_MIN"
# The path counts because the .pc files and the CMake caches hold it.
STAMP="$P/.complete-$( (echo "$ROOT"; cat "$ROOT/macos/deps.env" "$0") | shasum -a 256 | cut -c1-16)"
if [ ! -f "$STAMP" ]; then
  rm -rf "$P" "$BLD" "$ZB" "$EB"; mkdir -p "$P" "$BLD"
  (
    export CC="$CLANG $TARGET_FLAGS" CXX="$CLANGXX $TARGET_FLAGS"
    export CFLAGS="$HARD $MAP" CXXFLAGS="$HARD $MAP" LDFLAGS="$TARGET_FLAGS"
    # Configure adds -arch itself and rejects the two-word flags; SDKROOT and MACOSX_DEPLOYMENT_TARGET give the rest.
    D=$(unpack "$OPENSSL_FILE"); (cd "$D" && CC="$CLANG" ./Configure "$OSSL_TARGET" no-shared no-dso no-engine no-tests \
        no-docs no-ssl3 no-weak-ssl-ciphers --prefix="$P" --libdir=lib --openssldir=/etc/ssl $CFLAGS >/dev/null &&
      make -j"$NP" build_libs >/dev/null && make install_dev >/dev/null)
    D=$(unpack "$SODIUM_FILE"); (cd "$D" && ./configure -q --host="$HOST" --prefix="$P" --disable-shared --enable-static \
        --with-pic && make -j"$NP" >/dev/null && make install >/dev/null)
    D=$(unpack "$EXPAT_FILE"); cmake -S "$D/expat" -B "$D/b" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$P" \
      -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_OSX_ARCHITECTURES="$A" -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOS_MIN" \
      -DCMAKE_OSX_SYSROOT="$SDK" -DCMAKE_C_COMPILER="$CLANG" -DCMAKE_CXX_COMPILER="$CLANGXX" \
      -DEXPAT_SHARED_LIBS=OFF -DEXPAT_BUILD_TOOLS=OFF -DEXPAT_BUILD_EXAMPLES=OFF -DEXPAT_BUILD_TESTS=OFF \
      -DEXPAT_BUILD_DOCS=OFF -DEXPAT_BUILD_FUZZERS=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON >/dev/null
    cmake --build "$D/b" -j"$NP" >/dev/null
    cmake --install "$D/b" >/dev/null
    D=$(unpack "$UNBOUND_FILE"); (cd "$D" && ./configure -q --host="$HOST" --prefix="$P" --disable-shared --enable-static \
        --with-pic --with-libunbound-only --with-ssl="$P" --with-libexpat="$P" --with-libevent=no --without-pyunbound \
        --without-pythonmodule --disable-flto --with-pthreads --sysconfdir=/etc && make -j"$NP" >/dev/null && make install >/dev/null)
    # zeromq: zephyr's CMake requires it; the wallet does not use it
    D=$(unpack "$ZEROMQ_FILE"); (cd "$D" && ./configure -q --host="$HOST" --prefix="$P" --disable-shared --enable-static \
        --with-pic --without-libsodium --disable-curve --without-docs --disable-Werror && make -j"$NP" src/libzmq.la >/dev/null &&
      make install-libLTLIBRARIES install-includeHEADERS install-pkgconfigDATA >/dev/null)
    # b2 itself is built for this Mac; the libraries for the target architecture
    D=$(unpack "$BOOST_FILE"); (cd "$D" && unset CC CXX CFLAGS CXXFLAGS LDFLAGS && ./bootstrap.sh --with-toolset=clang --without-icu \
        --with-libraries=chrono,date_time,filesystem,locale,program_options,regex,serialization,system,thread >/dev/null &&
      ./b2 -j"$NP" -d0 --ignore-site-config --user-config= toolset=clang target-os=darwin architecture="$B2ARCH" address-model=64 variant=release \
        link=static runtime-link=shared threading=multi cxxstd=17 --layout=system boost.locale.icu=off boost.locale.iconv=on \
        cxxflags="$HARD $MAP $TARGET_FLAGS" cflags="$HARD $MAP $TARGET_FLAGS" linkflags="$TARGET_FLAGS" --prefix="$P" install)
  )
  rm -f "$P"/lib/*.la; rm -rf "$BLD"; touch "$STAMP"
fi
echo "== static dependencies ($A): OpenSSL $OPENSSL_VERSION, libsodium $SODIUM_VERSION, unbound $UNBOUND_VERSION, expat $EXPAT_VERSION, zeromq $ZEROMQ_VERSION, Boost $BOOST_VERSION"

export CMAKE_POLICY_VERSION_MINIMUM=3.5
COMMON=(-DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES="$A" -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOS_MIN"
  -DCMAKE_OSX_SYSROOT="$SDK" -DCMAKE_C_COMPILER="$CLANG" -DCMAKE_CXX_COMPILER="$CLANGXX"
  -DCMAKE_IGNORE_PREFIX_PATH="$IGNORE_PREFIXES" -DCMAKE_PREFIX_PATH="$P" -DOPENSSL_ROOT_DIR="$P"
  -DOPENSSL_USE_STATIC_LIBS=ON -DBOOST_ROOT="$P" -DBoost_NO_SYSTEM_PATHS=ON -DBoost_USE_STATIC_LIBS=ON
  -DBoost_NO_BOOST_CMAKE=ON)
# NO_AES on arm64: Apple clang's ARMv8 slow-hash path gave unstable results on iOS.
# No Ledger/HID support: the wallet never opens a device.
cmake -S "$ROOT/zephyr-engine/work/zephyr" -B "$ZB" "${COMMON[@]}" -DBUILD_TESTS=OFF -DUSE_CCACHE=OFF \
  -DUSE_DEVICE_TREZOR=OFF -DBUILD_DOCUMENTATION=OFF -DUSE_READLINE=OFF -DSTATIC=OFF -DARCH="$ZARCH" -DNO_AES="$NO_AES" \
  -DCMAKE_DISABLE_FIND_PACKAGE_HIDAPI=ON -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DCMAKE_C_FLAGS="-DFORCE_USE_HEAP=1 $GUARD $MAP" -DCMAKE_CXX_FLAGS="$GUARD $MAP" >/dev/null
make -C "$ZB" -j"$NP" wallet cryptonote_protocol >/dev/null

. "$ROOT/zephyr-engine/pins.env"
SOURCES="zephyr $ZEPHYR_TAG ${ZEPHYR_SHA:0:12}, zephyr-cpp ${ZEPHYR_CPP_SHA:0:12}, backports on, desktop Darwin-$A"
cmake -S "$ROOT/engine" -B "$EB" "${COMMON[@]}" -DZEPHYR_CPP="$ROOT/zephyr-engine/work/zephyr-cpp" \
  -DZEPHYR_SRC="$ROOT/zephyr-engine/work/zephyr" -DZEPHYR_BUILD="$ZB" -DZIOS_SOURCES="$SOURCES" \
  -DAEOLUS_STATIC_DEPS=ON -DCMAKE_C_FLAGS="$GUARD $MAP" -DCMAKE_CXX_FLAGS="$GUARD $MAP" >/dev/null
cmake --build "$EB" -j"$NP" >/dev/null

BIN="$ROOT/app/resources/bin-mac/${BIN_NAME:-$OUTA}"
mkdir -p "$BIN"
rm -f "$BIN/aeolus-engine" "$BIN/BUILDINFO-engine"
install -m 0755 "$EB/aeolus-engine" "$BIN/aeolus-engine"
strip "$BIN/aeolus-engine"
# Ad hoc signature so the binary runs for the checks below; packaging re-signs it with the hardened runtime.
codesign --force --sign - "$BIN/aeolus-engine"
"$ROOT/macos/check_hardening.sh" "$BIN/aeolus-engine" "$A" "$MACOS_MIN"
{
  echo "built-from: $(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
  echo "arch: $A, macOS $MACOS_MIN+, $(xcrun clang --version | head -1), SDK $(xcrun --sdk macosx --show-sdk-version)"
  echo "openssl $OPENSSL_VERSION, libsodium $SODIUM_VERSION, unbound $UNBOUND_VERSION, expat $EXPAT_VERSION, zeromq $ZEROMQ_VERSION, boost $BOOST_VERSION"
  echo "$SOURCES"
  (cd "$BIN" && shasum -a 256 aeolus-engine)
} > "$BIN/BUILDINFO-engine"

if [ "$A" = arm64 ] && [ "$(uname -m)" != arm64 ]; then
  echo "== smoke test skipped: an arm64 engine can't run on an Intel Mac"
elif [ "$A" = x86_64 ] && [ "$(uname -m)" = arm64 ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
  echo "== smoke test skipped: Rosetta is not installed (softwareupdate --install-rosetta)"
else
  python3 -I "$ROOT/macos/smoke_engine.py" "$BIN/aeolus-engine"
fi
