#!/usr/bin/env bash
# Fetches the pinned upstream sources into work/ and applies the patches: patches/backports/ (security
# fixes, only with ZIOS_BACKPORTS=1), then patches/ios/ (build fixes, always).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
. ./pins.env

fetch_pinned() {  # <dir> <url> <sha>
  local DIR="$1" URL="$2" SHA="$3"
  if [ ! -d "$DIR/.git" ]; then
    git init -q "$DIR"
    git -C "$DIR" remote add origin "$URL"
  fi
  if [ "$(git -C "$DIR" rev-parse -q --verify HEAD 2>/dev/null || true)" != "$SHA" ]; then
    git -C "$DIR" fetch -q --depth 1 origin "$SHA"
  fi
  # Also drops patches from an earlier run: they overlap, so they only apply to clean sources.
  git -C "$DIR" checkout -q --force "$SHA"
  git -C "$DIR" clean -fdq
  [ "$(git -C "$DIR" rev-parse HEAD)" = "$SHA" ] || { echo "$DIR is not at $SHA" >&2; exit 1; }
}

mkdir -p work
fetch_pinned work/zephyr "$ZEPHYR_URL" "$ZEPHYR_SHA"
# Not --recursive: the nested submodules are only test data and token lists.
git -C work/zephyr submodule update -q --init --depth 1
fetch_pinned work/zephyr-cpp "$ZEPHYR_CPP_URL" "$ZEPHYR_CPP_SHA"

apply_layer() {  # <tree> <patch>...
  local TREE="$1"; shift
  for P in "$@"; do
    [ -e "$P" ] || continue
    git -C "$TREE" apply --whitespace=nowarn "$P"
    echo "$(basename "$P"): applied to $(basename "$TREE")"
  done
}

if [ "${ZIOS_BACKPORTS:-0}" = 1 ]; then
  apply_layer work/zephyr "$ROOT"/patches/backports/zephyr/*.patch
  apply_layer work/zephyr-cpp "$ROOT"/patches/backports/zephyr-cpp/*.patch
fi
apply_layer work/zephyr "$ROOT"/patches/ios/zephyr/*.patch
apply_layer work/zephyr-cpp "$ROOT"/patches/ios/zephyr-cpp/*.patch

echo "zephyr:     $(git -C work/zephyr rev-parse HEAD) ($ZEPHYR_TAG)"
echo "zephyr-cpp: $(git -C work/zephyr-cpp rev-parse HEAD)"
echo "backports layer: $([ "${ZIOS_BACKPORTS:-0}" = 1 ] && echo applied || echo off)"
