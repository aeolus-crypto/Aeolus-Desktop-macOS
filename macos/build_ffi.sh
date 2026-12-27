#!/usr/bin/env bash
# Builds libzephyr_wallet_ffi from the pinned commits into macos/work/ffi/<arch>-<macOS>.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
. "$ROOT/macos/ffi.env"
A="${1:-$(uname -m)}"
MIN="${MACOS_MIN:-13.0}"
case "$A" in
  arm64)  TRIPLE=aarch64-apple-darwin ;;
  x86_64) TRIPLE=x86_64-apple-darwin ;;
  *) echo "usage: $0 <arm64|x86_64>" >&2; exit 2 ;;
esac
[ "$(uname -s)" = Darwin ] || { echo "macos/build_ffi.sh runs on macOS" >&2; exit 2; }
for T in git rustup shasum otool vtool lipo; do
  command -v "$T" >/dev/null || { echo "missing tool: $T" >&2; exit 2; }
done

WORK="$ROOT/macos/work"
SRC="$WORK/ffi-src"
OUT="$WORK/ffi/$A-$MIN"
LIBS="libzephyr_wallet_ffi.a libzephyr_wallet_ffi.dylib"
STAMP="$(cat "$ROOT/macos/ffi.env" "$0" | shasum -a 256 | cut -d' ' -f1)"

check() {
  local L N MINOS
  for L in $LIBS; do
    [ "$(lipo -archs "$OUT/$L" | tr -d ' ')" = "$A" ] || { echo "$L is not $A" >&2; return 1; }
  done
  MINOS="$(vtool -show-build "$OUT/libzephyr_wallet_ffi.dylib" | awk '/minos/{print $2; exit}')"
  [ "$MINOS" = "$MIN" ] || { echo "the library needs macOS ${MINOS:-?}, not $MIN" >&2; return 1; }
  # both load commands: LC_BUILD_VERSION (minos) and LC_VERSION_MIN_MACOSX (version)
  N="$(otool -l "$OUT/libzephyr_wallet_ffi.a" | awk '
    $1=="cmd"{c=$2}
    (c=="LC_BUILD_VERSION" && $1=="minos") || (c=="LC_VERSION_MIN_MACOSX" && $1=="version"){print $2}' |
    sort -t. -k1,1n -k2,2n | uniq -c)"
  [ -n "$N" ] || { echo "no macOS version in the static library" >&2; return 1; }
  awk -v min="$MIN" 'BEGIN{split(min,m,".")} {split($2,v,"."); if (v[1]+0>m[1]+0 || (v[1]+0==m[1]+0 && v[2]+0>m[2]+0)) bad=1} END{exit bad}' <<<"$N" ||
    { echo "objects built for a newer macOS than $MIN:" >&2; echo "$N" >&2; return 1; }
  otool -L "$OUT/libzephyr_wallet_ffi.dylib" | tail -n +3 | awk '{print $1}' | grep -vE '^(/usr/lib/|/System/Library/)' &&
    { echo "links outside the system" >&2; return 1; }
  (cd "$OUT" && shasum -a 256 -c --quiet SHA256SUMS)
  echo "== zephyr-wallet-ffi $FFI_VERSION ($A): macOS $MINOS, objects:" $N
}

if [ "$(cat "$OUT/.stamp" 2>/dev/null)" = "$STAMP" ]; then check; exit 0; fi

mkdir -p "$SRC" "$OUT"
rm -f "$OUT/.stamp"
while read -r NAME TAG SHA; do
  [ -n "$NAME" ] || continue
  D="$SRC/$NAME"
  [ -d "$D/.git" ] || git init -q "$D"
  if ! git -C "$D" cat-file -e "$SHA^{commit}" 2>/dev/null; then
    git -C "$D" fetch -q "$FFI_GIT/$NAME.git" "refs/tags/$TAG" || git -C "$D" fetch -q "$FFI_GIT/$NAME.git" "$SHA"
  fi
  git -C "$D" -c advice.detachedHead=false checkout -q --force "$SHA"
  [ "$(git -C "$D" rev-parse HEAD)" = "$SHA" ] || { echo "$NAME is not at $SHA" >&2; exit 1; }
  [ -z "$(git -C "$D" status --porcelain --ignored)" ] || { echo "$D has files that are not in the commit" >&2; exit 1; }
  echo "$NAME $TAG $SHA"
done <<<"$FFI_REPOS"

rustup toolchain install "$RUST_VERSION" --profile minimal --target "$TRIPLE"
# cargo does not notice a changed deployment target, so each one has its own folder
export MACOSX_DEPLOYMENT_TARGET="$MIN" RUSTUP_TOOLCHAIN="$RUST_VERSION" CARGO_TARGET_DIR="$WORK/ffi-build/$A-$MIN"
export CARGO_ENCODED_RUSTFLAGS="$(printf -- '--remap-path-prefix=%s=src\037--remap-path-prefix=%s=cargo' "$SRC" "${CARGO_HOME:-$HOME/.cargo}")"
unset RUSTFLAGS CFLAGS CPPFLAGS LDFLAGS CPATH LIBRARY_PATH
(cd "$SRC/zephyr-wallet-ffi" &&
  cargo build --release --locked --no-default-features -p zephyr-wallet-ffi --target "$TRIPLE")

for L in $LIBS; do cp "$CARGO_TARGET_DIR/$TRIPLE/release/$L" "$OUT/$L"; done
mkdir -p "$OUT/include"
cp "$SRC/zephyr-wallet-ffi/include/zephyr_wallet_ffi.h" "$OUT/include/"
(cd "$OUT" && shasum -a 256 $LIBS include/zephyr_wallet_ffi.h > SHA256SUMS)
{
  echo "zephyr-wallet-ffi $FFI_VERSION, $A, macOS $MIN+, $(rustc --version)"
  grep . <<<"$FFI_REPOS"
  cat "$OUT/SHA256SUMS"
} > "$OUT/BUILDINFO-ffi"
check
echo "$STAMP" > "$OUT/.stamp"
