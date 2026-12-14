// What an agent asks permission for, from the notes the hook leaves (hooks/relevo-labels.sh), in the shape of the
// ask the screen reader finds. A note only fills in a command or plan the screen cuts, and only when it is the one
// request noted as this wait began and all the screen still shows of it is the note's own end: a yes must never
// go to something the card didn't show.
export const ASKS_DIR = ".local/state/relevo/asks";
export const ASK_HOOK_DIR = ".local/state/relevo/ask-hook";
export const ASK_REQ_DIR = `${ASK_HOOK_DIR}/req`;
export const ASK_ANS_DIR = `${ASK_HOOK_DIR}/ans`;
export const ASK_SEEN_DIR = `${ASK_HOOK_DIR}/seen`;
export const ASK_END_DIR = `${ASK_HOOK_DIR}/end`;
export const ASK_UI_ACTIVE = `${ASK_HOOK_DIR}/ui-active`;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
// The hook runs right before the agent blocks. Two requests noted this close (in parallel, or one the hook
// missed) can't be told apart, so neither fills a card. In seconds.
const EARLY = 10;
// Less than this on screen proves too little.
const SEEN_MIN = 24;
export const ASK_HOOK_TIMEOUT_S = 600;
export const ASK_MAX_AGE_S = ASK_HOOK_TIMEOUT_S;

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function parseEpochSec(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!ISO_TS.test(trimmed)) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms / 1000 : null;
  }
  if (!Number.isFinite(value) || value <= 0) return null;
  return value >= 1e12 ? value / 1000 : value;
}

// A plan is drawn from its markdown, so only its letters and digits compare.
const letters = (s) => String(s ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
const rows = (s) => String(s ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The hook's files for one terminal, one request per line. A line that can't be read is a request all the same,
// of an unknown time: null, so nothing is filled while it is there.
export function parseNotes(raw, terminal) {
  const notes = String(raw ?? "").split("\n").filter((line) => line.trim()).map((line) => {
    try {
      const note = JSON.parse(line);
      return note && typeof note.tool === "string" && note.input && typeof note.input === "object" && Number.isFinite(note.at) && note.terminal === terminal ? note : null;
    } catch {
      return null;
    }
  });
  return notes.includes(null) ? null : notes;
}

// The screen's lines are the command's own end, spaces and all: a line break there is the command's, or where
// the terminal wrapped it.
function endsWith(text, visible) {
  const seen = rows(visible.join("\n"));
  if (seen.join("").length < SEEN_MIN) return false;
  return new RegExp(`${seen.map(escaped).join("[ \\n]?")}$`).test(rows(text).join("\n"));
}

// The ask the notes hold for this wait, or null. visible: the lines of the request the screen still shows, its
// end; since: when the agent began to wait, by the core's clock, in seconds; plan: the screen asks to approve one.
export function noteAsk(notes, visible, { since = null, plan = false } = {}) {
  if (!Number.isFinite(since) || !Array.isArray(notes) || !Array.isArray(visible)) return null;
  const near = notes.filter((n) => n.at >= since - EARLY);
  if (near.length !== 1) return null;
  const note = near[0], isPlan = note.tool === "ExitPlanMode";
  if (isPlan !== plan || (!isPlan && note.tool !== "Bash")) return null;
  const text = isPlan ? note.input.plan : note.input.command;
  if (typeof text !== "string" || !rows(text).length) return null;
  const same = isPlan ? letters(visible.join("\n")).length >= SEEN_MIN && letters(text).endsWith(letters(visible.join("\n"))) : endsWith(text, visible);
  return same ? { title: isPlan ? "Plan" : "Bash command", about: isPlan ? "" : String(note.input.description ?? ""), body: rows(text), cut: false } : null;
}

// Requires the pending req file to still exist and its responder PID to be alive; removes stale req if PID died.
export const WRITE_ASK_ANSWER_SCRIPT = 'umask 077; [ -f "$4" ] && [ ! -L "$4" ] || exit 1; '
  + 'case "$5" in ""|0|*[!0-9]*) exit 1 ;; esac; '
  + 'if ! kill -0 "$5" 2>/dev/null; then rm -f "$4" 2>/dev/null; exit 1; fi; '
  + '[ ! -L "$2" ] && [ ! -d "$2" ] || exit 1; '
  + 'mkdir -p "$1" && [ ! -L "$1" ] && chmod 700 "$1" && tmp=$(mktemp "$1/.ans.XXXXXX") || exit 1; '
  + 'printf "%s\\n" "$3" > "$tmp" && chmod 600 "$tmp" && [ ! -L "$2" ] && [ ! -d "$2" ] && mv -f "$tmp" "$2" || { rm -f "$tmp"; exit 1; }';

export const TOUCH_ASK_FILE_SCRIPT = 'umask 077; d=$(dirname -- "$1"); [ ! -L "$1" ] && [ ! -d "$1" ] && mkdir -p -- "$d" && [ ! -L "$d" ] && [ -d "$d" ] && chmod 700 -- "$d" && touch -- "$1"';

export function parsePendingAsk(raw, terminal) {
  let obj;
  try { obj = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.id !== "string" || !SAFE_ID.test(obj.id) || obj.id.includes("..")) return null;
  if (obj.terminal !== terminal || !SAFE_ID.test(terminal)) return null;
  const provider = obj.provider === "claude" ? "claude" : null;
  if (!provider || typeof obj.tool !== "string" || !obj.input || typeof obj.input !== "object" || Array.isArray(obj.input)) return null;
  if (!Number.isFinite(obj.at)) return null;
  const pidFromId = Number(obj.id.split(".").at(-1));
  const pid = Number.isInteger(obj.pid) && obj.pid > 0 ? obj.pid : Number.isInteger(pidFromId) && pidFromId > 0 ? pidFromId : null;
  if (!pid) return null;
  const expiresAt = obj.expiresAt == null ? null : parseEpochSec(obj.expiresAt);
  if (obj.expiresAt != null && expiresAt === null) return null;
  return {
    id: obj.id,
    terminal: obj.terminal,
    provider,
    pid,
    tool: obj.tool,
    input: obj.input,
    at: obj.at,
    ...(expiresAt !== null ? { expiresAt } : {}),
    cwd: String(obj.cwd ?? ""),
  };
}

export function isAskFresh(ask, nowSec = Date.now() / 1000, maxAgeSec = ASK_MAX_AGE_S) {
  if (!ask || !Number.isFinite(ask.at) || ask.at > nowSec + 60) return false;
  if (nowSec - ask.at > maxAgeSec) return false;
  if (ask.expiresAt != null) {
    const expiresSec = parseEpochSec(ask.expiresAt);
    if (expiresSec === null || nowSec > expiresSec) return false;
  }
  return true;
}

// Returns a pending ask only when there is unambiguously one fresh request for the terminal.
export function singlePendingAsk(raw, terminal, nowSec = Date.now() / 1000) {
  const valid = String(raw ?? "").split("\n").map((l) => l.trim()).filter(Boolean)
    .map((line) => parsePendingAsk(line, terminal))
    .filter((ask) => isAskFresh(ask, nowSec));
  return valid.length === 1 ? valid[0] : null;
}

// Binds a pending hook request to what is actually shown on screen so an approval never hits a different tool call.
export function askMatchesPrompt(ask, prompt) {
  if (!ask || !prompt) return false;
  if (ask.tool === "Bash") {
    const cmd = typeof ask.input.command === "string" ? ask.input.command.trim() : "";
    const body = prompt.ask?.body ?? [];
    if (!cmd || !body.length) return false;
    const normCmd = letters(cmd), normBody = letters(body.join("\n"));
    return Boolean(normCmd && (normBody === normCmd || endsWith(cmd, body)));
  }
  if (prompt.ask?.title === "Bash command") return false;
  const screenText = [prompt.ask?.title ?? "", prompt.ask?.about ?? "", ...(prompt.ask?.body ?? []), prompt.question ?? ""].join("\n");
  const target = ask.input.file_path ?? ask.input.path ?? ask.input.url ?? "";
  if (typeof target === "string" && target.trim()) {
    const cleaned = target.trim().replace(/\/+$/, "");
    const base = cleaned.split("/").at(-1) ?? "";
    if (base.length >= 3 && screenText.includes(base)) return true;
    return cleaned.length >= 3 && screenText.includes(cleaned);
  }
  return false;
}

// Maps only unambiguous single-use allow/deny labels to hook decisions; session-wide grants or multi-choice fall back.
const ALLOW_LABEL = /^(yes|allow|allow once|approve|yes, once)$/i;
const DENY_LABEL = /^(no|deny|reject|cancel|no, and tell\b.*)$/i;

export function decisionForOption(ask, optionLabel, note = "") {
  if (!ask || ask.tool === "AskUserQuestion" || ask.tool === "ExitPlanMode") return null;
  const label = String(optionLabel ?? "").trim();
  if (ALLOW_LABEL.test(label)) return { behavior: "allow" };
  if (DENY_LABEL.test(label)) {
    const clean = String(note ?? "").trim();
    return { behavior: "deny", ...(clean ? { message: clean } : {}) };
  }
  return null;
}

export function buildHookDecision({ provider = "claude", behavior, message = "", updatedInput = null }) {
  if (behavior !== "allow" && behavior !== "deny") throw Error(`Invalid hook decision behavior: ${behavior}`);
  if (provider === "codex") {
    return { decision: behavior, ...(behavior === "deny" && message ? { reason: message } : {}) };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior,
        ...(behavior === "deny" && message ? { message } : {}),
        ...(behavior === "deny" && !message ? { interrupt: true } : {}),
        ...(behavior === "allow" && updatedInput ? { updatedInput } : {}),
      },
    },
  };
}
