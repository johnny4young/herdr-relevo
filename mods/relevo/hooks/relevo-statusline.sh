#!/bin/sh
# Claude Code statusLine command: saves the rate limits it gets on stdin for Relevo's Passive quota mode.
# A session's numbers count only when they differ from its own last ones: it just made a request. So a new login or a real
# drop shows at once, and an idle session redrawing its line never brings old numbers back.
set -eu
key=${1:-}
case "$key" in
  ""|*[!A-Za-z0-9_-]*)
    echo "Usage: $0 <account-key> (letters, digits, _ or -)" >&2
    exit 2
    ;;
esac
command -v jq >/dev/null 2>&1 || { echo "$0 needs jq" >&2; exit 1; }
umask 077
dir="$HOME/.cache/herdr-relevo"
out="$dir/quota-$key.json"
# A file per session, so sessions redrawing at once need no lock.
sessions="$dir/sessions-$key"
mkdir -p "$sessions"
if [ -L "$out" ] || [ -d "$out" ]; then
  echo "$out is a symlink or directory" >&2
  exit 1
fi
# Three lines: the session, what it said, and the snapshot of its windows that have not ended.
report=$(jq -r '
  def live: type == "object" and (.used_percentage | type == "number") and ((.resets_at // infinite) > now);
  (.rate_limits // {} | { five_hour, seven_day }) as $said |
  ($said | with_entries(select(.value | live))) as $limits |
  select($limits != {}) |
  (.session_id // "" | tostring | gsub("[^A-Za-z0-9_-]"; "_") | .[:64] | if . == "" then "none" else . end),
  ($said | tojson),
  ({ updated: (now | floor), rate_limits: $limits } | tojson)
' 2>/dev/null || true)
[ -n "$report" ] || exit 0
{ read -r id; read -r said; read -r next; } <<REPORT
$report
REPORT
mine="$sessions/$id"
[ "$(cat "$mine" 2>/dev/null || true)" != "$said" ] || exit 0
tmp=$(mktemp "$sessions/.tmp.XXXXXX")
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
# The snapshot goes first: cut short here, the next redraw saves it again.
printf '%s\n' "$next" > "$tmp"
mv -f "$tmp" "$out"
printf '%s\n' "$said" > "$tmp"
mv -f "$tmp" "$mine"
# By then both windows of a session have ended, so it has nothing old left to say.
find "$sessions" -type f -mtime +8 -exec rm -f {} + 2>/dev/null || true
