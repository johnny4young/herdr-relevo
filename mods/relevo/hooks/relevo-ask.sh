#!/bin/bash
# shellcheck disable=SC2016 # jq programs, not shell expansions

# Official PermissionRequest responder for Claude Code inside a Herdr terminal.
# Writes req/<id>.json and waits for Reviews to write ans/<id>.json (official hook decision JSON),
# or exits silently if answered in the terminal, timed out, or interrupted.

t="${HC_TERMINAL_ID:-}"
[[ $t =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || exit 0

jq=jq
command -v jq >/dev/null || jq=/usr/bin/jq
command -v "$jq" >/dev/null || exit 0

hc=hc
command -v hc >/dev/null || hc="$HOME/.local/bin/hc"
watch=0
[ -x "$hc" ] || command -v "$hc" >/dev/null 2>&1 && watch=1

IFS= read -r -d "" raw || true
[ -n "$raw" ] || exit 0

# Codex hides its prompt until the hook exits; keep Codex out of blocking mode so it never stalls.
if "$jq" -e 'has("turn_id")' <<<"$raw" >/dev/null 2>&1; then
  exit 0
fi

base="$HOME/.local/state/relevo/ask-hook"
mkdir -p "$base/req" "$base/ans" "$base/seen" "$base/end" 2>/dev/null || exit 0
chmod 700 "$HOME/.local/state/relevo" "$base" "$base/req" "$base/ans" "$base/seen" "$base/end" 2>/dev/null || true
find "$base/end" "$base/seen" -type f -mmin +1440 -delete 2>/dev/null || true
find "$base/ans" "$base/req" -type f -mmin +15 -delete 2>/dev/null || true
# Reap dead responder req files for this terminal so a prior SIGKILL never blocks future asks.
for old in "$base/req/$t".*.json; do
  [ -f "$old" ] || continue
  old_pid="${old%.json}"
  old_pid="${old_pid##*.}"
  case "$old_pid" in
    ""|0|*[!0-9]*) rm -f "$old" 2>/dev/null || true ;;
    *) kill -0 "$old_pid" 2>/dev/null || rm -f "$old" 2>/dev/null || true ;;
  esac
done

poll="${RELEVO_ASK_POLL_S:-0.25}"
# Stay 10s inside Claude Code's 600s PermissionRequest hook timeout so cleanup runs before SIGTERM.
timeout_s="${RELEVO_ASK_TIMEOUT_S:-590}"
if [[ $timeout_s =~ ^[0-9]{1,6}$ ]]; then
  timeout_s=$((10#$timeout_s))
else
  timeout_s=0
fi
[ "$timeout_s" -gt 0 ] || timeout_s=590
[ "$timeout_s" -le 590 ] || timeout_s=590

# A call that can't prompt (claude -p) never turns the terminal blocked: stop waiting for an answer nobody is asked for.
unseen_s="${RELEVO_ASK_UNSEEN_S:-15}"
[[ $unseen_s =~ ^[0-9]{1,3}$ ]] || unseen_s=15

start_ts=$(date +%s)
expires_ts=$((start_ts + timeout_s))
id="$t.$start_ts.$$"
req="$base/req/$id.json"
ans="$base/ans/$id.json"
seen="$base/seen/$id"
end="$base/end/$id"

cleanup() {
  rm -f "$req" "$req.tmp" "$ans" "$seen" 2>/dev/null || true
}
finish() {
  printf '%s\n' "$1" >"$end.tmp" 2>/dev/null && mv -f "$end.tmp" "$end" 2>/dev/null || true
  cleanup
  exit 0
}
trap 'cleanup' EXIT
trap 'finish interrupted' TERM INT HUP PIPE

umask 077
if ! "$jq" -c --arg id "$id" --arg t "$t" --argjson pid "$$" --argjson at "$start_ts" --argjson expires "$expires_ts" '
  {
    id: $id,
    terminal: $t,
    provider: "claude",
    pid: $pid,
    cwd: (.cwd // ""),
    tool: (.tool_name // ""),
    at: $at,
    expiresAt: $expires,
    input: ((.tool_input // {}) | walk(if type == "string" and length > 20000 then .[0:20000] + "…" else . end))
  }
  | if (.input | tojson | length) > 400000 then .input = {} else . end
' <<<"$raw" >"$req.tmp" 2>/dev/null || [ ! -s "$req.tmp" ]; then
  exit 0
fi
mv -f "$req.tmp" "$req" 2>/dev/null || exit 0

armed=0

# Parse hc get JSON in pure bash (compatible with macOS bash 3.2) to avoid spawning jq on every poll.
hc_status() {
  local out compact
  out=$("$hc" get "$t" --json 2>/dev/null) || out=""
  [ -n "$out" ] || return 0
  compact="${out//[[:space:]]/}"
  case "$compact" in
    *'"state":"live"'*)
      case "$compact" in
        *'"status":{"state":"blocked"'*|*'"status":"blocked"'*) printf 'blocked\n' ;;
        *'"status":{"state":"working"'*|*'"status":"working"'*) printf 'working\n' ;;
        *'"status":{"state":"idle"'*|*'"status":"idle"'*) printf 'idle\n' ;;
        *'"status":{"state":"done"'*|*'"status":"done"'*) printf 'done\n' ;;
      esac
      ;;
    *'"kind":"not_found"'*|*'"state":"'*) printf 'gone\n' ;;
  esac
}

now_epoch() {
  if [ -n "${EPOCHSECONDS:-}" ]; then
    printf '%s\n' "$EPOCHSECONDS"
  else
    date +%s
  fi
}

# Check ans/<id>.json every poll (0 forks), but query hc/time every 4th tick (~1s at default 0.25s poll).
check_every="${RELEVO_ASK_CHECK_EVERY:-4}"
[[ $check_every =~ ^[1-9][0-9]*$ ]] || check_every=4
tick=0

while :; do
  if [ -s "$ans" ]; then
    cat "$ans" 2>/dev/null || finish broken_pipe
    cleanup
    exit 0
  fi
  if [ $((tick % check_every)) -eq 0 ]; then
    if [ "$tick" -eq 0 ]; then
      elapsed=0
    else
      now_ts=$(now_epoch)
      elapsed=$((now_ts - start_ts))
    fi
    if [ "$elapsed" -ge "$timeout_s" ]; then
      finish timeout
    fi
    if [ "$watch" = 1 ]; then
      case "$(hc_status)" in
        blocked) armed=1 ;;
        gone) finish gone ;;
        working | idle | done)
          [ "$armed" = 1 ] && finish answered_in_terminal
          [ "$elapsed" -ge "$((10#$unseen_s))" ] && finish not_prompted
          ;;
      esac
    fi
  fi
  tick=$((tick + 1))
  sleep "$poll"
done
