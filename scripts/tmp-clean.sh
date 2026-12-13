#!/usr/bin/env bash
# Delete Claude Code session temp dirs (/tmp/claude-<uid>/<project>/<session>/) that
# nothing has touched for 3 days. Scratchpads and task outputs accumulate per session
# and nothing removes them (Ubuntu clears /tmp only at boot): on 2026-12-13 they were
# 11 GB of oracle's last 3 GB. Sessions pinned by a Maestro agent are kept even when
# idle, since that agent may come back to its scratchpad.
set -uo pipefail
DAYS=${DAYS:-3}
DB=/home/projects/maestro/data/maestro.db
pinned=$(sqlite3 -cmd ".timeout 5000" "$DB" "select claude_session_id from agents where claude_session_id is not null" 2>/dev/null)
freed=0
for root in /tmp/claude-"$(id -u)"; do
  [ -d "$root" ] || continue
  for d in "$root"/*/*/; do
    [ -d "$d" ] || continue
    sid=$(basename "$d")
    printf '%s\n' "$pinned" | grep -qxF "$sid" && continue
    [ -n "$(find "$d" -xdev -mtime -"$DAYS" -print -quit 2>/dev/null)" ] && continue
    kb=$(du -sk "$d" 2>/dev/null | cut -f1)
    rm -rf -- "$d" 2>/dev/null
    freed=$((freed + ${kb:-0}))
  done
done
echo "$(date -Is) tmp-clean freed $((freed / 1024)) MB"
