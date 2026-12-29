#!/bin/sh
# Claude Code statusLine command: saves the rate limits it gets on stdin for Relevo's Passive quota mode.
# Writes only a newer window or a higher use, so an idle session's old numbers never look recent.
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
prev=$(jq -sc '.[0].rate_limits | if type == "object" then . else {} end' "$out" 2>/dev/null || true)
[ -n "$prev" ] || prev='{}'
next=$(printf '%s' "$input" | jq -c --argjson prev "$prev" '
  def ok: type == "object" and (.used_percentage | type == "number");
  def pick($a; $b):
    if ($b | ok) | not then $a
    elif ($a | ok) | not then $b
    elif ($b.resets_at // 0) > ($a.resets_at // 0) then $b
    elif ($b.resets_at // 0) == ($a.resets_at // 0) and $b.used_percentage > $a.used_percentage then $b
    else $a end;
  (.rate_limits // {}) as $in |
  if ((($in.five_hour | ok) | not) and (($in.seven_day | ok) | not)) then empty
  else
    ({
      five_hour: pick($prev.five_hour; $in.five_hour),
      seven_day: pick($prev.seven_day; $in.seven_day)
    } | with_entries(select(.value != null))) as $merged |
    if $merged == $prev then empty
    else { updated: (now | floor), rate_limits: $merged } end
  end
' 2>/dev/null || true)
[ -n "$next" ] || exit 0
tmp=$(mktemp "$dir/.tmp.XXXXXX")
printf '%s\n' "$next" > "$tmp"
mv -f "$tmp" "$out"
