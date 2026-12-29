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
mkdir -p "$dir"
if [ -L "$out" ] || [ -d "$out" ]; then
  echo "$out is a symlink or directory" >&2
  exit 1
fi
input=$(cat)
prev=$(jq -sc '.[0] | if type == "object" then . else {} end' "$out" 2>/dev/null || true)
[ -n "$prev" ] || prev='{}'
next=$(printf '%s' "$input" | jq -c --argjson prev "$prev" '
  def live: type == "object" and (.used_percentage | type == "number") and ((.resets_at // infinite) > now);
  (.session_id // "" | tostring) as $id |
  (.rate_limits // {} | { five_hour, seven_day }) as $said |
  # After 8 days both windows of a forgotten session have ended, so it has nothing old left to say.
  ($prev.sessions | if type == "object" then with_entries(select((.value.at? // 0) > now - 691200)) else {} end) as $seen |
  ($said | with_entries(select(.value | live))) as $limits |
  if $limits == {} or $seen[$id].said? == $said then empty
  else { updated: (now | floor), rate_limits: $limits, sessions: ($seen + { ($id): { at: (now | floor), said: $said } }) } end
' 2>/dev/null || true)
[ -n "$next" ] || exit 0
tmp=$(mktemp "$dir/.tmp.XXXXXX")
printf '%s\n' "$next" > "$tmp"
mv -f "$tmp" "$out"
