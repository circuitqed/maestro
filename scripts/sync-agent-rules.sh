#!/usr/bin/env bash
# Write fleet/AGENT-RULES.md as a managed block into every agent instruction file on every
# host: ~/.claude/CLAUDE.md and each ~/.claude-accts/*/CLAUDE.md that is its own file
# (symlinks already point at ~/.claude/CLAUDE.md). Re-running replaces the block.
#   scripts/sync-agent-rules.sh [user@host ...]     (default: the whole fleet)
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
rules="$here/fleet/AGENT-RULES.md"
targets=("$@")
[ ${#targets[@]} -eq 0 ] && targets=(local slab@slab-zlmc dave@slab-lithium labapps@slab-lithium projapps@slab-lithium fleetapps@slab-lithium labdevapps@slab-lithium dave@garage-wsl dave@davids-mac-mini slab@whistler maestro@100.72.255.33)
apply='set -u
tmp=$(mktemp); cat > "$tmp"
upd() { f="$1"; [ -L "$f" ] && return; [ -e "$f" ] || { mkdir -p "$(dirname "$f")"; : > "$f"; }
  python3 - "$f" "$tmp" <<"PY"
import sys, re
f, r = sys.argv[1], sys.argv[2]
B = "<!-- BEGIN fleet-rules: managed by maestro scripts/sync-agent-rules.sh; edit fleet/AGENT-RULES.md there -->"
E = "<!-- END fleet-rules -->"
s = open(f).read(); block = B + "\n" + open(r).read().strip() + "\n" + E
if B in s and E in s:
    s = s[:s.index(B)] + block + s[s.index(E) + len(E):]
else:
    s = (s.rstrip() + "\n\n" if s.strip() else "") + block + "\n"
open(f, "w").write(s)
PY
  printf "%s " "$f"; }
upd "$HOME/.claude/CLAUDE.md"
for d in "$HOME"/.claude-accts/*/; do [ -d "$d" ] && upd "${d}CLAUDE.md"; done
rm -f "$tmp"; echo'
for t in "${targets[@]}"; do
  printf '%-26s ' "$t"
  if [ "$t" = local ]; then bash -c "$apply" < "$rules"
  else timeout 30 ssh -o BatchMode=yes -o ConnectTimeout=10 "$t" "$apply" < "$rules" 2>/dev/null || echo "unreachable"; fi
done
