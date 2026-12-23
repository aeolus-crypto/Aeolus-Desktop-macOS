#!/usr/bin/env bash
# Builds one Mac app and its DMG. Run it through build-apple-silicon.sh, build-intel.sh or
# build-intel-macos12.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
export AEOLUS_BUILD="${1:-}"
case "$AEOLUS_BUILD" in
  apple-silicon) CPU=arm64;  LABEL="Apple Silicon (M1 and newer), macOS 13 or later"
                 export MACOS_MIN=13.0 BIN_NAME=arm64 ;;
  intel)         CPU=x86_64; LABEL="Intel, macOS 13 or later"
                 export MACOS_MIN=13.0 BIN_NAME=x64 ;;
  intel-macos12) CPU=x86_64; LABEL="Intel, macOS 12"
                 export MACOS_MIN=12.0 BIN_NAME=x64-macos12 ;;
  *) echo "usage: $0 apple-silicon|intel|intel-macos12" >&2; exit 2 ;;
esac

stop() { echo "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || stop "This script runs on a Mac."
case "$ROOT" in *[[:space:]]*) stop "Move this folder to a path without spaces: $ROOT" ;; esac
xcode-select -p >/dev/null 2>&1 || stop "Install Apple's command line tools first: xcode-select --install"
for T in cmake pkg-config node npm python3; do
  command -v "$T" >/dev/null || stop "Missing: $T. See step 2 of Build it in README.md."
done
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' ||
  stop "Node.js 22.12 or newer is needed (this is $(node --version))."

echo "== Aeolus Wallet for $LABEL"
"$ROOT/macos/build_tor.sh" "$CPU"
"$ROOT/macos/build_engine.sh" "$CPU"

cd "$ROOT/app"
npm ci
if arch "-$CPU" /usr/bin/true 2>/dev/null; then
  export TOR_TEST_BINARY="$ROOT/app/resources/bin-mac/$BIN_NAME/tor"
fi
npm test
npm run www
OUT="$ROOT/app/dist/$AEOLUS_BUILD"
rm -rf "$OUT"
npx --no-install electron-builder --mac --config scripts/build_config.js --publish never

APP="$(find "$OUT" -maxdepth 2 -name '*.app' -print -quit)"
codesign --verify --deep --strict "$APP"
for B in aeolus-engine tor; do
  "$ROOT/macos/check_hardening.sh" "$APP/Contents/Resources/bin/$B" "$CPU" "$MACOS_MIN"
done
echo
echo "Done: Aeolus Wallet for $LABEL"
cd "$OUT"
for DMG in *.dmg; do shasum -a 256 "$DMG" > "$DMG.sha256"; done
echo "$OUT/$DMG"
cat "$DMG.sha256"
