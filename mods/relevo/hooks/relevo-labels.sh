#!/bin/bash
# shellcheck disable=SC2016 # jq programs, not shell expansions

# Optional Claude Code hook for Relevo. It only sets terminal labels; setup is in HOOK.md.
#
# As a hook (SessionStart, Stop, SessionEnd, StopFailure, Notification, UserPromptSubmit) it reads Claude's JSON on
# stdin and sets agent.account, agent.jira, agent.transcript, agent.wait, agent.bg, agent.stop, agent.stop-at,
# agent.limit, agent.model, agent.turn-at, agent.mcp and agent.ask. On PermissionRequest it only notes what is asked,
# for the Inbox card. Outside Herdr it only notes the session in a terminal for Relevo's Elsewhere list (see note_elsewhere).
# --check, --install and --uninstall manage it in the settings of each account in config.js. Needs jq.

jq=jq
command -v jq >/dev/null || jq=/usr/bin/jq

# The real script and the mod's config.js beside its hooks folder; only what reads them pays for this.
locate() {
  local link
  script=$0
  while [ -L "$script" ]; do
    link=$(readlink "$script")
    case $link in /*) script=$link ;; *) script=$(dirname "$script")/$link ;; esac
  done
  script="$(cd "$(dirname "$script")" && pwd -P)/$(basename "$script")"
  config="${script%/hooks/*}/config.js"
}

# {claudeDir: account key} pairs from config.js, so a launcher's settings folder names its account.
ACCOUNTS='[scan("key:\\s*\"([^\"]+)\"[^{}]*?claudeDir:\\s*\"([^\"]+)\"")]'
STOP_ERR_JQ='((.error // "") | if type == "string" then ascii_downcase else "" end) | if test("^[a-z0-9][a-z0-9_-]{0,63}$") then . else "error" end'
NOTIFY_TYPE_JQ='(.notification_type // "") | if type == "string" then . else "" end'

# The question a turn ended with: its message's last line, when a sentence there ends in "?". One line, or nothing.
QUESTION_JQ='(if .hook_event_name == "Stop" then .last_assistant_message // "" else "" end)
  | if type == "string" then . else "" end | .[-4000:] | split("\n") | map(gsub("^[\\s>*_#-]+|[\\s*_`]+$"; "")) | map(select(. != "")) | last // ""
  | if test("[?？][\"\u0027”’»)*_`]*(\\s|$)") then .[-600:] else "" end'

model_family_sh() {
  local low re='(^|[-_/:])(fable|opus|sonnet|haiku)($|[-_.[:space:]]|\[)'
  low=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  [[ $low =~ $re ]] && printf '%s' "${BASH_REMATCH[2]}"
}

# Classifies StopFailure rate-limit text as throttle|model|session|weekly|unknown and extracts any named family.
classify_limit_msg() {
  local low
  low=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  local re_transient='temporarily[[:space:]]+limiting|request[[:space:]]+rejected[[:space:]]*\(429\)|temporary[[:space:]]+capacity|tokens[[:space:]]+per[[:space:]]+minute|requests[[:space:]]+per[[:space:]]+minute|overloaded'
  if [[ $low =~ $re_transient ]]; then
    printf 'throttle\t\n'
    return 0
  fi
  local re_fwd="(^|[^a-z])(fable|opus|sonnet|haiku)('s|’s)?([[:space:]]+([0-9]+\\.[0-9]+|[a-z0-9_-]+)){0,3}[[:space:]]+(limit|cap)([^a-z]|$)"
  local re_rev='(^|[^a-z])(limit|cap)([[:space:]]+(for|on|reached[[:space:]]+for))([[:space:]]+claude)?[[:space:]]+(fable|opus|sonnet|haiku)([^a-z]|$)'
  if [[ $low =~ $re_fwd ]]; then
    printf 'model\t%s\n' "${BASH_REMATCH[2]}"
    return 0
  fi
  if [[ $low =~ $re_rev ]]; then
    printf 'model\t%s\n' "${BASH_REMATCH[6]}"
    return 0
  fi
  if [[ $low =~ session[[:space:]]+limit ]]; then
    printf 'session\t\n'
    return 0
  fi
  if [[ $low =~ weekly[[:space:]]+limit ]]; then
    printf 'weekly\t\n'
    return 0
  fi
  local re_generic_429='(^|[^0-9])429([^0-9]|$)|too[[:space:]]+many[[:space:]]+requests'
  if [[ $low =~ $re_generic_429 ]]; then
    printf 'throttle\t\n'
    return 0
  fi
  printf 'unknown\t\n'
}

transcript_model() {
  LC_ALL=C tail -c 524288 -- "$1" 2>/dev/null | LC_ALL=C awk '
    {
      if (index($0, "\"type\":\"assistant\"") || index($0, "\"type\": \"assistant\"")) {
        s = substr($0, 1, 1000)
        i = index(s, "\"model\":\""); off = 9
        if (!i) { i = index(s, "\"model\": \""); off = 10 }
        if (i) {
          r = substr(s, i + off)
          e = index(r, "\"")
          if (e > 1) {
            m = substr(r, 1, e - 1)
            if (m != "<synthetic>") last = m
          }
        }
      }
    }
    END { if (last != "") print last }
  '
}

# Walks at most two parent hops (sh -c -> claude) to recover an explicit --model launch flag.
parent_claude_model() {
  local pid=$PPID hops=0 line ppid args tok next=0
  local toks=()
  while [ "$hops" -lt 2 ] && [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null; do
    line=$(ps -o ppid=,args= -p "$pid" 2>/dev/null) || break
    line=${line#"${line%%[![:space:]]*}"}
    [ -n "$line" ] || break
    ppid=${line%%[[:space:]]*}
    args=${line#"$ppid"}
    args=${args#"${args%%[![:space:]]*}"}
    if [[ $args =~ (^|[[:space:]/])claude([[:space:]]|$) ]]; then
      next=0
      toks=()
      IFS=$' \t' read -r -a toks <<<"$args"
      for tok in "${toks[@]}"; do
        if [ "$next" = 1 ]; then
          case $tok in -*) return 0 ;; esac
          printf '%s' "$tok"
          return 0
        fi
        case $tok in
          --model=*) printf '%s' "${tok#--model=}"; return 0 ;;
          --model) next=1 ;;
        esac
      done
      return 0
    fi
    pid=$ppid
    hops=$((hops + 1))
  done
  return 0
}

session_model() {
  local input=$1 transcript=$2 msg_family=$3 model="" t_model="" p_model="" t_fam="" p_fam=""
  if [ -n "$msg_family" ]; then
    model=$msg_family
  else
    model=$("$jq" -r '(.model // "") | if type == "string" then . else "" end' <<<"$input" 2>/dev/null)
    if [ -z "$model" ]; then
      [ -n "$transcript" ] && [ -f "$transcript" ] && [ ! -L "$transcript" ] && t_model=$(transcript_model "$transcript")
      p_model=$(parent_claude_model)
      if [ -n "$t_model" ] && [ -n "$p_model" ]; then
        t_fam=$(model_family_sh "$t_model")
        p_fam=$(model_family_sh "$p_model")
        if [ -n "$t_fam" ] && [ -n "$p_fam" ] && [ "$t_fam" != "$p_fam" ]; then
          printf '%s' ambiguous
          return 0
        fi
      fi
      if [ -n "$t_model" ]; then
        model=$t_model
      elif [ -n "$p_model" ]; then
        model=$p_model
      else
        model=${ANTHROPIC_MODEL:-}
      fi
    fi
  fi
  local re='^[][A-Za-z0-9._:-]{1,80}$'
  if [ -n "$model" ] && [ "$model" != "<synthetic>" ] && [[ $model =~ $re ]]; then
    printf '%s' "$model"
  fi
}

# Kept in a private file, since a label's value shows in the process list: the label only says there is one.
note_question() {
  local dir=$HOME/.local/state/relevo/questions tmp
  if [ -z "$1" ]; then
    rm -f "$dir/$HC_TERMINAL_ID" 2>/dev/null
    return 0
  fi
  mkdir -p "$dir" 2>/dev/null && chmod 700 "${dir%/*}" "$dir" || return 0
  find "$dir" -type f -mtime +7 -delete 2>/dev/null
  tmp=$(mktemp "$dir/.new-XXXXXX" 2>/dev/null) || return 0
  printf '%s\n' "$1" >"$tmp" && mv "$tmp" "$dir/$HC_TERMINAL_ID"
}

# What the agent asks permission for, kept until its turn ends. It never answers: it prints nothing,
# so Claude shows its own prompt as always. Each request gets a file of its own, so two asked at once
# never write the same one, and the Inbox sees both.
note_ask() {
  local dir=$HOME/.local/state/relevo/asks/$HC_TERMINAL_ID tmp
  mkdir -p "$dir" 2>/dev/null && chmod 700 "${dir%/*}" "$dir" || return 0
  # Older than any wait the Inbox would match them to.
  find "$dir" -type f -mmin +1 -delete 2>/dev/null
  tmp=$(mktemp "$dir/tmp-XXXXXX" 2>/dev/null) || return 0
  # A request that can't be written down still counts as one, by its time alone.
  "$jq" -c --arg t "$HC_TERMINAL_ID" 'select(.hook_event_name == "PermissionRequest")
    | {at: now, terminal: $t, cwd: (.cwd // ""), tool: (.tool_name // ""),
       input: ((.tool_input // {}) | walk(if type == "string" and length > 20000 then .[0:20000] + "…" else . end))}
    | if (.input | tojson | length) > 400000 then .input = {} else . end' <<<"$1" >"$tmp" 2>/dev/null
  [ -s "$tmp" ] || "$jq" -cn --argjson at "$(date +%s)" --arg t "$HC_TERMINAL_ID" '{at: $at, terminal: $t, tool: "", input: {}}' >"$tmp"
  mv "$tmp" "$dir/ask-${tmp##*-}.json"
}

# A Claude Code session in a terminal outside Herdr: one small file per session, gone at its end, so Relevo can
# list it. Claude Desktop and scripts set another entrypoint and are left out.
note_elsewhere() {
  [ "${CLAUDE_CODE_ENTRYPOINT:-cli}" = cli ] || return 0
  local input=$1 dir=$HOME/.local/state/relevo/elsewhere id ev cfg tmp stop_err="" ntype="" transcript="" last_msg="" limit_class="" msg_family="" model=""
  id=$("$jq" -r '.session_id // ""' <<<"$input" 2>/dev/null)
  [[ $id =~ ^[A-Za-z0-9-]+$ ]] || return 0
  ev=$("$jq" -r '.hook_event_name // ""' <<<"$input" 2>/dev/null)
  case $ev in
    SessionEnd)
      rm -f "$dir/$id.json"
      return 0
      ;;
    StopFailure)
      stop_err=$("$jq" -r "$STOP_ERR_JQ" <<<"$input" 2>/dev/null) || stop_err=error
      [ -n "$stop_err" ] || stop_err=error
      transcript=$("$jq" -r '(.transcript_path // "") | if type == "string" then . else "" end' <<<"$input" 2>/dev/null)
      if [ "$stop_err" = rate_limit ]; then
        last_msg=$("$jq" -r '(.last_assistant_message // "") | if type == "string" then . else "" end' <<<"$input" 2>/dev/null)
        IFS=$'\t' read -r limit_class msg_family < <(classify_limit_msg "$last_msg")
      fi
      model=$(session_model "$input" "$transcript" "$msg_family")
      [ "$model" = ambiguous ] && model=""
      ;;
    Notification)
      ntype=$("$jq" -r "$NOTIFY_TYPE_JQ" <<<"$input" 2>/dev/null) || return 0
      case $ntype in
        elicitation_dialog | elicitation_url_dialog | elicitation_response | elicitation_complete | quota_auto_resume_fired | quota_auto_resume_stale) ;;
        *) return 0 ;;
      esac
      ;;
    SessionStart | Stop)
      transcript=$("$jq" -r '(.transcript_path // "") | if type == "string" then . else "" end' <<<"$input" 2>/dev/null)
      model=$(session_model "$input" "$transcript" "")
      [ "$model" = ambiguous ] && model=""
      ;;
    PermissionRequest | UserPromptSubmit) ;;
    *) return 0 ;;
  esac
  cfg=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
  cfg=${cfg%/}
  mkdir -p "$dir" && chmod 700 "${dir%/*}" "$dir" && tmp=$(mktemp "$dir/.note-XXXXXX") || return 0
  if "$jq" -c --arg app "${TERM_PROGRAM:-}" --arg bundle "${__CFBundleIdentifier:-}" --arg rel "${cfg#"$HOME"/}" \
    --arg stop_err "$stop_err" --arg ntype "$ntype" --arg model "$model" --argjson at "$(date +%s)" \
    '{session: .session_id, event: .hook_event_name, cwd: (.cwd // ""),
      transcript: (.transcript_path // ""), app: $app, bundle: $bundle, dir: $rel, at: $at,
      tool: (if .hook_event_name == "PermissionRequest" then .tool_name // "" else "" end)}
     + (if $model != "" then {model: $model} else {} end)
     + (if .hook_event_name == "StopFailure" then {error: $stop_err} else {} end)
     + (if .hook_event_name == "Notification" then {notification_type: $ntype} else {} end)' <<<"$input" >"$tmp" 2>/dev/null; then
    mv "$tmp" "$dir/$id.json"
  else
    rm -f "$tmp"
  fi
}

# Signals Relevo to re-poll `claude agents --all --json` without writing a session note.
touch_bg_dirty() {
  local dir=$HOME/.local/state/relevo/elsewhere tmp
  mkdir -p "$dir" 2>/dev/null && chmod 700 "${dir%/*}" "$dir" || return 0
  tmp=$(mktemp "$dir/.bg-dirty-XXXXXX" 2>/dev/null) || return 0
  if printf '%s-%s\n' "$(date +%s)" "$$" >"$tmp" 2>/dev/null; then
    mv "$tmp" "$dir/.bg-dirty" 2>/dev/null || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
}

on_hook() {
  local input ev sid ntype job_sid
  IFS= read -r -d "" input
  ev=$("$jq" -r '.hook_event_name // ""' <<<"$input" 2>/dev/null)
  sid=$("$jq" -r '.session_id // ""' <<<"$input" 2>/dev/null)
  if [ -n "${CLAUDE_JOB_DIR:-}" ]; then
    job_sid=""
    [ -f "$CLAUDE_JOB_DIR/state.json" ] && job_sid=$("$jq" -r '.sessionId // ""' "$CLAUDE_JOB_DIR/state.json" 2>/dev/null)
    if [ -n "$job_sid" ] && [ "$job_sid" = "$sid" ]; then
      touch_bg_dirty
      return 0
    fi
  fi
  if [ "$ev" = Notification ]; then
    ntype=$("$jq" -r "$NOTIFY_TYPE_JQ" <<<"$input" 2>/dev/null) || ntype=""
    case $ntype in
      agent_needs_input | agent_completed)
        touch_bg_dirty
        return 0
        ;;
    esac
  fi
  if [ -z "${HC_TERMINAL_ID:-}" ]; then
    note_elsewhere "$input"
    return 0
  fi
  [[ $HC_TERMINAL_ID =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || return 0
  local hc
  if [ -z "$ev" ] && [[ $input =~ ^\{[[:space:]]*\"hook_event_name\"[[:space:]]*:[[:space:]]*\"PermissionRequest\" ]]; then
    ev=PermissionRequest
  fi
  if [ "$ev" = PermissionRequest ]; then
    note_ask "$input"
    locate
    local responder="${script%/*}/relevo-ask.sh" ui_flag="$HOME/.local/state/relevo/ask-hook/ui-active" active=0
    if [ -f "$responder" ]; then
      if [ "${RELEVO_HOOK_ANSWER:-0}" = 1 ]; then
        active=1
      elif [ -f "$ui_flag" ]; then
        local mtime
        mtime=$(stat -c %Y "$ui_flag" 2>/dev/null || stat -f %m "$ui_flag" 2>/dev/null || echo 0)
        [ $(( $(date +%s) - mtime )) -le 45 ] && active=1
      fi
      if [ "$active" = 1 ]; then
        exec bash "$responder" <<<"$input"
      fi
    fi
    return 0
  fi
  case $ev in
    SessionStart | Stop | StopFailure | SessionEnd)
      rm -rf "$HOME/.local/state/relevo/asks/$HC_TERMINAL_ID"
      # A background subagent can still be waiting for its answer when the main turn stops.
      local req
      for req in "$HOME/.local/state/relevo/ask-hook/req/$HC_TERMINAL_ID".*.json; do
        [ -f "$req" ] || continue
        { [ "$ev" = Stop ] || [ "$ev" = StopFailure ]; } && kill -0 "$(basename "$req" .json | sed 's/.*\.//')" 2>/dev/null && continue
        rm -f "$req" 2>/dev/null
      done
      ;;
  esac
  hc=hc
  command -v hc >/dev/null || hc=$HOME/.local/bin/hc
  case $ev in
    SessionEnd)
      note_question ""
      "$hc" label "$HC_TERMINAL_ID" agent.wait= agent.bg= agent.account= agent.jira= agent.transcript= \
        agent.stop= agent.stop-at= agent.limit= agent.model= agent.turn-at= agent.mcp= agent.ask= "agent.ended=$(date +%s)" >/dev/null 2>&1
      return 0
      ;;
    StopFailure)
      local stop_err sf_transcript="" sf_msg="" limit_class="" msg_family="" sf_model=""
      stop_err=$("$jq" -r "$STOP_ERR_JQ" <<<"$input" 2>/dev/null) || stop_err=error
      [ -n "$stop_err" ] || stop_err=error
      sf_transcript=$("$jq" -r '(.transcript_path // "") | if type == "string" then . else "" end' <<<"$input" 2>/dev/null)
      if [ "$stop_err" = rate_limit ]; then
        sf_msg=$("$jq" -r '(.last_assistant_message // "") | if type == "string" then . else "" end' <<<"$input" 2>/dev/null)
        IFS=$'\t' read -r limit_class msg_family < <(classify_limit_msg "$sf_msg")
      fi
      sf_model=$(session_model "$input" "$sf_transcript" "$msg_family")
      local sf_args=("agent.stop=$stop_err" "agent.stop-at=$(date +%s)" "agent.limit=$limit_class" agent.turn-at= agent.mcp= agent.ask=)
      [ -n "$sf_model" ] && sf_args+=("agent.model=$sf_model")
      "$hc" label "$HC_TERMINAL_ID" "${sf_args[@]}" >/dev/null 2>&1
      return 0
      ;;
    Notification)
      case $ntype in
        elicitation_dialog | elicitation_url_dialog)
          "$hc" label "$HC_TERMINAL_ID" agent.mcp=wait agent.stop= agent.stop-at= agent.limit= >/dev/null 2>&1
          ;;
        elicitation_response | elicitation_complete)
          "$hc" label "$HC_TERMINAL_ID" agent.mcp= >/dev/null 2>&1
          ;;
        quota_auto_resume_fired)
          "$hc" label "$HC_TERMINAL_ID" agent.stop= agent.stop-at= agent.limit= >/dev/null 2>&1
          ;;
        quota_auto_resume_stale)
          "$hc" label "$HC_TERMINAL_ID" agent.stop=rate_limit >/dev/null 2>&1
          ;;
      esac
      return 0
      ;;
    UserPromptSubmit)
      note_question ""
      "$hc" label "$HC_TERMINAL_ID" agent.stop= agent.stop-at= agent.limit= agent.mcp= agent.ask= agent.ended= >/dev/null 2>&1
      return 0
      ;;
    SessionStart | Stop) ;;
    *) return 0 ;;
  esac
  locate
  local dir=${CLAUDE_CONFIG_DIR:-$HOME/.claude} out wait bg account cwd transcript question branch jira="" ask=""
  dir=${dir%/}
  # Counts background tasks by type, most first, ties in the order they came.
  out=$("$jq" -r --arg rel "${dir#"$HOME"/}" --rawfile cfg "$config" '
    def plural($n; $w): "\($n) \($w)\(if $n == 1 then "" else "s" end)";
    (.background_tasks // []) as $t | (.session_crons // []) as $c
    | (if ($t | length) > 0 then
        ["watch", "⧗ " + ([$t[] | if (.type // "") == "" then "task" else .type | tostring end]
          | reduce .[] as $k ([]; if any(.[]; .[1] == $k) then map(if .[1] == $k then [.[0] + 1, .[1]] else . end)
              else . + [[1, $k]] end)
          | sort_by(-.[0]) | map(plural(.[0]; .[1])) | join(" · "))]
      elif ($c | length) > 0 then ["timer", "⏰ " + plural($c | length; "wakeup")]
      else ["", ""] end)
    + [($cfg | '"$ACCOUNTS"' | map(select(.[1] == $rel)) | last | .[0] // ""), .cwd // "", .transcript_path // "", '"($QUESTION_JQ)"']
    | .[]' <<<"$input" 2>/dev/null) || return 0
  { IFS= read -r wait; IFS= read -r bg; IFS= read -r account; IFS= read -r cwd; IFS= read -r transcript; IFS= read -r question; } <<<"$out"
  note_question "$question"
  [ -n "$question" ] && ask=question
  branch=$(git -C "${cwd:-$PWD}" branch --show-current 2>/dev/null)
  local ticket='(^|[^A-Za-z0-9_])([A-Z][A-Z0-9]+-[0-9]+)([^A-Za-z0-9_]|$)'
  [[ $branch =~ $ticket ]] && jira=${BASH_REMATCH[2]}
  local s_model="" label_args=(
    "agent.wait=$wait" "agent.bg=$bg" "agent.account=$account" "agent.jira=$jira"
    "agent.transcript=$transcript" "agent.stop=" "agent.stop-at=" "agent.limit="
    "agent.mcp=" "agent.ask=$ask" "agent.ended="
  )
  [ "$ev" = Stop ] && label_args+=("agent.turn-at=$(date +%s)")
  s_model=$(session_model "$input" "$transcript" "")
  [ -n "$s_model" ] && label_args+=("agent.model=$s_model")
  "$hc" label "$HC_TERMINAL_ID" "${label_args[@]}" >/dev/null 2>&1
  return 0
}

quote() {
  if [[ $1 =~ ^[A-Za-z0-9@%+=:,./_-]+$ ]]; then printf '%s' "$1"
  else printf "'%s'" "${1//\'/\'\"\'\"\'}"; fi
}

# Exits 0 whatever happens: on Stop a hook's exit 2 stops the agent from finishing.
command_line() {
  local path
  path=$(quote "$script")
  printf '[ -f %s ] && bash %s || true' "$path" "$path"
}

# Only commands this script wrote count as ours; anything else that mentions it stays.
read -r -d '' MANAGE <<'JQ' || true
  def events: ["SessionStart", "Stop", "SessionEnd", "PermissionRequest", "StopFailure", "Notification", "UserPromptSubmit"];
  def ask_timeout: 600;
  def notify_matcher: "elicitation_dialog|elicitation_url_dialog|elicitation_response|elicitation_complete|quota_auto_resume_fired|quota_auto_resume_stale|agent_needs_input|agent_completed";
  def wanted_matcher($e): if $e == "Notification" then notify_matcher else null end;
  def tok: "('[^']*'|[^\\s'\"]+)";
  def ourfile: (if startswith("'") then .[1:-1] else . end) | split("/") | last | test("^relevo-labels\\.sh$");
  def generated: (.command // "") as $c
    | ([$c | capture("^\\s*\\[\\s+-f\\s+(?<a>" + tok + ")\\s+\\]\\s+&&\\s+bash\\s+(?<b>" + tok + ")\\s+\\|\\|\\s+true\\s*$")?
        | select(.a == .b) | .a | ourfile] | any);
  def mentions: test("relevo-labels\\.sh");
  def entries($e): [(.hooks // {})[$e] // [] | .[] as $g | ($g.hooks // [])[] | select(generated) | {hook: ., matcher: ($g.matcher // null)}];
  def entry_ok($e): .hook.command == $cmd
    and ($e != "PermissionRequest" or (((.hook.timeout | type) == "number") and .hook.timeout >= ask_timeout))
    and (wanted_matcher($e) == null or .matcher == wanted_matcher($e));
  def update_entry($e): .command = $cmd | if $e == "PermissionRequest" and (((.timeout | type) != "number") or .timeout < ask_timeout) then .timeout = ask_timeout else . end;
  def new_entry($e): {type: "command", command: $cmd} | if $e == "PermissionRequest" then .timeout = ask_timeout else . end;
  def new_group($e): (if wanted_matcher($e) != null then {matcher: wanted_matcher($e)} else {} end) + {hooks: [new_entry($e)]};
  def installed: . as $s | all(events[]; . as $e | ($s | entries($e)) as $es | ($es | length) == 1 and ($es[0] | entry_ok($e)));
  def outdated: (installed | not) and (. as $s | any(events[]; . as $e | $s | entries($e) | length > 0));
  def add_ours:
    .hooks = (.hooks // {})
    | reduce events[] as $e (.;
        wanted_matcher($e) as $want
        | (reduce (.hooks[$e] // [])[] as $g ({found: false, groups: []};
            ($want == null or ($g.matcher // null) == $want) as $match
            | (reduce ($g.hooks // [])[] as $h ({found: .found, kept: []};
                if ($h | generated) then
                  if $match and (.found | not) then .found = true | .kept += [$h | update_entry($e)] else . end
                else .kept += [$h] end)) as $r
            | .found = $r.found | if ($r.kept | length) > 0 then .groups += [$g | .hooks = $r.kept] else . end)) as $r
        | .hooks[$e] = $r.groups + (if $r.found then [] else [new_group($e)] end));
  def remove_ours:
    if .hooks == null then . else
      reduce events[] as $e (.;
        [(.hooks[$e] // [])[] | .hooks = [(.hooks // [])[] | select((.command // "") | mentions | not)]
          | select(.hooks | length > 0)] as $gs
        | if ($gs | length) > 0 then .hooks[$e] = $gs else del(.hooks[$e]) end)
      | if (.hooks | length) == 0 then del(.hooks) else . end
    end;
JQ

real_path() {
  local p=$1 link
  while [ -L "$p" ]; do
    link=$(readlink "$p")
    case $link in /*) p=$link ;; *) p=$(dirname "$p")/$link ;; esac
  done
  printf '%s' "$p"
}

# Backs up, then replaces the real file atomically, so a symlinked settings.json stays linked.
save() {
  local real tmp
  real=$(real_path "$1")
  [ -e "$real" ] && cp -p "$real" "$real.relevo-backup-$(date +%s)"
  tmp=$(mktemp "$(dirname "$real")/.relevo-settings-XXXXXX") || return 1
  [ -e "$real" ] && cp -p "$real" "$tmp"
  printf '%s\n' "$2" >"$tmp" && mv "$tmp" "$real"
}

# Runs --check, --install or --uninstall on each account. Never prints settings; returns the exit code.
manage() {
  local action=$1 code=0 cmd folder key root path settings has old state
  locate
  command -v "$jq" >/dev/null || { echo "relevo-labels: needs jq (brew install jq)" >&2; return 1; }
  cmd=$(command_line)
  while IFS=$'\t' read -r folder key; do
    root="$HOME/$folder"
    path="$root/settings.json"
    if [ ! -d "$root" ]; then
      echo "$key ($folder): no such folder, skipped"
      continue
    fi
    if [ -e "$path" ]; then
      if ! "$jq" -e 'type == "object"' "$path" >/dev/null 2>&1; then
        echo "$key ($folder): settings.json is not valid JSON, left as it is"
        code=1
        continue
      fi
      settings=$(cat "$path")
    else
      settings='{}'
    fi
    read -r has old < <("$jq" -r --arg cmd "$cmd" "$MANAGE"' "\(installed) \(outdated)"' <<<"$settings")
    if [ "$action" = --install ] && [ "$has" != true ]; then
      save "$path" "$("$jq" --arg cmd "$cmd" "$MANAGE add_ours" <<<"$settings")" || code=1
    elif [ "$action" = --uninstall ] \
      && [ "$("$jq" --arg cmd "$cmd" "$MANAGE"' any((.hooks // {})[]; tojson | mentions)' <<<"$settings")" = true ]; then
      save "$path" "$("$jq" --arg cmd "$cmd" "$MANAGE remove_ours" <<<"$settings")" || code=1
    elif [ "$action" = --check ] && [ "$has" != true ]; then
      code=1
    fi
    case $action in
      --install) state=installed ;;
      --uninstall) state=removed ;;
      *) if [ "$has" = true ]; then state=installed; elif [ "$old" = true ]; then state=outdated; else state="not installed"; fi ;;
    esac
    echo "$key ($folder): $state"
  done < <("$jq" -Rrs "$ACCOUNTS"' | map({key: .[1], value: .[0]}) | from_entries | to_entries[] | "\(.key)\t\(.value)"' "$config")
  return $code
}

case ${1:-} in
  --check | --install | --uninstall) manage "$1" ;;
  "") on_hook; exit 0 ;;
  *) exit 2 ;;
esac
