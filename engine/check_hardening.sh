#!/usr/bin/env bash
# Checks a built aeolus-engine (or any ELF) for the hardening the release needs. Exit 1 if a
# required property is missing. Uses readelf only (binutils).
# Usage: engine/check_hardening.sh path/to/aeolus-engine
set -uo pipefail
B="${1:?usage: $0 binary}"
[ -f "$B" ] || { echo "no such file: $B" >&2; exit 2; }
fail=0
ok()   { printf '  ok    %s\n' "$1"; }
bad()  { printf '  FAIL  %s\n' "$1"; fail=1; }
warn() { printf '  warn  %s\n' "$1"; }
H="$(readelf -hW "$B" 2>/dev/null)" || { echo "not an ELF file: $B" >&2; exit 2; }
D="$(readelf -dW "$B")"; L="$(readelf -lW "$B")"; S="$(readelf --dyn-syms -W "$B")"
echo "$B"
grep -q 'Type:.*DYN' <<<"$H" && grep -q 'FLAGS_1.*PIE' <<<"$D" && ok "PIE" || bad "PIE (not a position-independent executable)"
grep -q 'GNU_RELRO' <<<"$L" && ok "RELRO" || bad "RELRO"
grep -qE 'BIND_NOW|FLAGS_1.*NOW' <<<"$D" && ok "full RELRO (BIND_NOW)" || bad "full RELRO (no BIND_NOW)"
grep 'GNU_STACK' <<<"$L" | grep -q 'RWE' && bad "non-executable stack" || ok "non-executable stack"
grep -q 'TEXTREL' <<<"$D" && bad "no text relocations" || ok "no text relocations"
grep -q '__stack_chk_fail' <<<"$S" && ok "stack protector" || bad "stack protector (__stack_chk_fail not used)"
n=$(grep -cE '__[a-z0-9_]+_chk' <<<"$S")
[ "$n" -gt 0 ] && ok "FORTIFY_SOURCE ($n checked functions)" || bad "FORTIFY_SOURCE (no __*_chk functions)"
rp=$(grep -E 'RPATH|RUNPATH' <<<"$D" | sed 's/.*\[\(.*\)\]/\1/')
if [ -z "$rp" ]; then ok "no RPATH/RUNPATH"
elif grep -qvE '^\$ORIGIN' <<<"$(tr ':' '\n' <<<"$rp")"; then bad "RPATH/RUNPATH outside \$ORIGIN: $rp"
else ok "RUNPATH only under \$ORIGIN ($rp)"; fi
if [ "$(uname -m)" = x86_64 ]; then
  P="$(readelf -nW "$B" 2>/dev/null)"
  grep -q 'IBT' <<<"$P" && grep -q 'SHSTK' <<<"$P" && ok "CET (IBT, SHSTK)" ||
    warn "CET not marked (a static library was built without -fcf-protection; not required)"
fi
exit $fail
