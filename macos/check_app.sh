#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
DMG="${1:?usage: $0 file.dmg}"
OUT="$ROOT/macos/work/check"
rm -rf "$OUT"; mkdir -p "$OUT"
MNT="$(mktemp -d)"
hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG" >/dev/null
trap 'hdiutil detach -force "$MNT" >/dev/null || true' EXIT
[ -L "$MNT/Applications" ] || { echo "no Applications link in the DMG" >&2; exit 1; }
ditto "$MNT/Aeolus Wallet.app" "$OUT/Aeolus Wallet.app"
APP="$OUT/Aeolus Wallet.app"
codesign --verify --deep --strict "$APP"
codesign -dv --entitlements - "$APP" 2>&1 | tee "$OUT/signature.txt"
plutil -p "$APP/Contents/Info.plist" | tee "$OUT/info.txt" | grep -E 'LSMinimumSystemVersion|CFBundleShortVersion'
. "$ROOT/macos/ffi.env"
python3 -I "$ROOT/macos/smoke_engine.py" "$APP/Contents/Resources/bin/aeolus-engine" "$FFI_VERSION"
"$APP/Contents/Resources/bin/tor" --version | head -1

"$APP/Contents/MacOS/Aeolus Wallet" >"$OUT/app.log" 2>&1 &
PID=$!
sleep 30
screencapture -x "$OUT/screen.png" || true
ps -axo pid,ppid,command | grep '[A]eolus Wallet' | tee "$OUT/processes.txt"
kill -0 "$PID" || { echo "the app stopped" >&2; cat "$OUT/app.log" >&2; exit 1; }
grep -q 'Resources/bin/aeolus-engine' "$OUT/processes.txt" || { echo "the wallet engine is not running" >&2; exit 1; }
grep -q 'type=renderer' "$OUT/processes.txt" || { echo "the window's process is not running" >&2; exit 1; }
kill "$PID"
for _ in $(seq 15); do kill -0 "$PID" 2>/dev/null || break; sleep 1; done
if kill -0 "$PID" 2>/dev/null; then echo "the app did not quit" >&2; kill -9 "$PID"; exit 1; fi
cat "$OUT/app.log"
rm -rf "$APP"
echo "Checked: $(basename "$DMG")"
