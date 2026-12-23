#!/usr/bin/env bash
# Checks a built macOS binary (aeolus-engine, tor) for the hardening the release needs. Exit 1 if a
# required property is missing. Uses Xcode's otool, nm and lipo.
# Usage: macos/check_hardening.sh <binary> <arm64|x86_64> [minimum macOS, default 13.0]
set -uo pipefail
B="${1:?usage: $0 binary arch [min-macos]}"; A="${2:?arch}"; MIN="${3:-13.0}"
[ -f "$B" ] || { echo "no such file: $B" >&2; exit 2; }
fail=0
ok()  { printf '  ok    %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; fail=1; }
echo "$B"
ARCHS="$(lipo -archs "$B" 2>/dev/null)" || { echo "not a Mach-O file: $B" >&2; exit 2; }
ARCHS="${ARCHS% }"
[ "$ARCHS" = "$A" ] && ok "architecture $A" || bad "architecture (got: $ARCHS, want: $A)"
H="$(otool -hv "$B")"
grep -q 'EXECUTE' <<<"$H" && ok "executable" || bad "not an executable"
grep -q ' PIE' <<<"$H" && ok "PIE" || bad "PIE"
grep -q 'ALLOW_STACK_EXECUTION' <<<"$H" && bad "stack is executable" || ok "non-executable stack"
L="$(otool -l "$B")"
minos="$(awk '/LC_BUILD_VERSION/{f=1} f&&/minos/{print $2; exit}' <<<"$L")"
[ "$minos" = "$MIN" ] && ok "minimum macOS $minos" || bad "minimum macOS (got: ${minos:-none}, want: $MIN)"
rp="$(awk '/LC_RPATH/{f=1} f&&/ path /{print $2; f=0}' <<<"$L")"
if [ -z "$rp" ]; then ok "no LC_RPATH"
elif grep -qv '^@loader_path' <<<"$rp"; then bad "LC_RPATH outside @loader_path: $rp"
else ok "LC_RPATH only under @loader_path ($rp)"; fi
# Every library must be macOS's own or bundled next to the binary: never Homebrew/MacPorts paths.
other="$(otool -L "$B" | tail -n +2 | awk '{print $1}' | grep -vE '^(/usr/lib/|/System/Library/|@loader_path/)')"
[ -z "$other" ] && ok "links only system libraries (or @loader_path)" || bad "links outside the system: $other"
U="$(nm -u "$B" 2>/dev/null)"
grep -q '___stack_chk_fail' <<<"$U" && ok "stack protector" || bad "stack protector (___stack_chk_fail not used)"
n=$(grep -cE '___[a-z0-9_]+_chk$' <<<"$U")
[ "$n" -gt 0 ] && ok "FORTIFY_SOURCE ($n checked functions)" || bad "FORTIFY_SOURCE (no ___*_chk functions)"
codesign --verify "$B" 2>/dev/null && ok "code signature valid" || bad "code signature missing or invalid"
exit $fail
