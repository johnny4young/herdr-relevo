// Post-reboot session revive & agent stop-cause diagnosis. Pure.

export const RESUME_LABEL = "relevo.resume";
export const REBOOT_DROP = "relevo.reboot.dropped";

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

const CLAUDE_BOOL = new Set([
  "--allow-account-switch", "--allow-dangerously-skip-permissions", "--ax-screen-reader",
  "--background", "--bare", "--bg", "--brief", "--chrome", "--dangerously-skip-permissions",
  "--desktop", "--disable-slash-commands", "--exclude-dynamic-system-prompt-sections",
  "--forward-subagent-text", "-h", "--help", "--ide", "--include-hook-events",
  "--include-partial-messages", "--no-chrome", "--no-session-persistence",
  "-p", "--print", "--restricted", "--safe-mode", "--strict-mcp-config",
  "--tmux", "--verbose", "-v", "--version",
]);
const CLAUDE_VARIADIC = new Set([
  "--add-dir", "--allowedTools", "--allowed-tools", "--betas",
  "--disallowedTools", "--disallowed-tools", "--file", "--mcp-config", "--tools",
]);
const CODEX_BOOL = new Set([
  "--approve-for-me", "--cloud", "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust", "--full-auto", "-h", "--help",
  "--no-alt-screen", "--no-daemon", "--oss", "--search", "--strict-config",
  "-V", "--version", "--worktree", "--yolo",
]);
const AGY_BOOL = new Set([
  "-h", "--help", "-v", "--version", "--verbose", "--yolo",
]);

const BOOL_FLAGS = { claude: CLAUDE_BOOL, codex: CODEX_BOOL, agy: AGY_BOOL };
const VARIADIC_FLAGS = { claude: CLAUDE_VARIADIC, codex: new Set(), agy: new Set() };
const isFlag = (word) => word.length > 1 && word.startsWith("-");

export const baseBin = (word) => {
  const b = String(word ?? "").split("/").pop();
  return b === "claude" || b === "codex" || b === "agy" ? b : null;
};

// Strips resume flags and initial positional prompt while preserving value-bearing, variadic, and unlisted flags.
export function stripResumeFlags(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const at = list.findIndex((a, i) => (i === 0 || !a.startsWith("-")) && baseBin(a));
  if (at < 0) return { kind: null, argv: [] };
  const kind = baseBin(list[at]);
  const rest = list.slice(at + 1);
  const bools = BOOL_FLAGS[kind];
  const variadic = VARIADIC_FLAGS[kind];
  const out = [kind];
  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    if (a === "--") break;
    if (kind === "claude") {
      if (a === "--resume" || a === "-r" || a === "--session-id" || a === "--resume-session-at") {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (/^(--(resume|session-id|resume-session-at)|-r)=/.test(a) || a === "--continue" || a === "-c" || a === "--fork-session") {
        i += 1;
        continue;
      }
    } else if (kind === "codex") {
      if (i === 0 && (a === "resume" || a === "fork")) {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (a === "--last" || a === "--all" || a === "--include-non-interactive") {
        i += 1;
        continue;
      }
    } else if (kind === "agy") {
      if (a === "-i" || a === "-p" || a === "--prompt") {
        i += i + 1 < rest.length ? 2 : 1;
        continue;
      }
      if (a === "--resume") {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (/^--(resume|prompt)=/.test(a)) {
        i += 1;
        continue;
      }
    }
    if (!isFlag(a)) {
      i += 1;
      continue;
    }
    if (a.includes("=") || bools.has(a)) {
      out.push(a);
      i += 1;
      continue;
    }
    if (variadic.has(a)) {
      out.push(a);
      i += 1;
      while (i < rest.length && !rest[i].startsWith("-")) {
        out.push(rest[i]);
        i += 1;
      }
      continue;
    }
    // Any remaining flag (known single-value or unlisted) keeps its following non-flag value.
    if (i + 1 < rest.length && !rest[i + 1].startsWith("-")) {
      out.push(a, rest[i + 1]);
      i += 2;
      continue;
    }
    out.push(a);
    i += 1;
  }
  return { kind, argv: out };
}

// Reconstructs a clean resume argv for Claude, Codex, or Antigravity CLI.
export function buildResumeArgv(kind, baseArgv, sessionId, message = null) {
  if (!Array.isArray(baseArgv) || !baseArgv.length) throw Error("Missing base command");
  if (!SESSION_ID.test(sessionId ?? "")) throw Error("Invalid session id");
  const tail = message ? [String(message)] : [];
  if (kind === "claude") return [...baseArgv, "--resume", sessionId, ...tail];
  if (kind === "codex") return [baseArgv[0], "resume", ...baseArgv.slice(1), sessionId, ...tail];
  if (kind === "agy") return [...baseArgv, "--resume", sessionId, ...tail];
  throw Error(`Unsupported provider kind: ${kind}`);
}

function formatShellArg(arg) {
  const s = String(arg);
  if (s === "") return '""';
  if (!/[\s"'\\$`!;|&<>()[\]{}*?#~]/.test(s)) return s;
  if (!/["\\$`]/.test(s)) return `"${s}"`;
  if (!s.includes("'")) return `'${s}'`;
  return JSON.stringify(s);
}

// Formats the shell-readable resume command shown on the reboot card.
export function formatResumeCommand(entry, { bare = false } = {}) {
  const parsed = stripResumeFlags(entry?.argv);
  if (!parsed.kind || parsed.kind !== entry?.kind) return "";
  try {
    const base = bare ? [parsed.kind] : parsed.argv;
    return buildResumeArgv(parsed.kind, base, entry.session).map(formatShellArg).join(" ");
  } catch {
    return "";
  }
}

// Parses macOS `sysctl -n kern.boottime` or Linux `/proc/sys/kernel/random/boot_id`.
export function parseBootId(sysctlOut = "", linuxBootId = "") {
  const linux = String(linuxBootId ?? "").trim();
  if (linux) return linux;
  const m = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(String(sysctlOut ?? ""));
  return m ? `${m[1]}.${m[2]}` : "";
}

// Classifies a terminal's resume record against the current machine boot.
// User exits/crashes during the same boot MUST stay stopped; only prior-boot active sessions qualify for reboot revive.
export function classifyBootDrop(record, { currentBoot = "", agentRunning = false, foregroundIsShell = false } = {}) {
  if (agentRunning) return "running";
  if (!record || typeof record !== "object") return "none";
  if (record.stopped) return "already-stopped";
  if (!currentBoot || !record.boot) return "none";
  if (record.boot !== currentBoot) return foregroundIsShell ? "reboot-dropped" : "none";
  return "stopped-this-boot";
}

const LIMIT_RE = /quota reached|rate limit|usage limit|hit your limit|out of (?:quota|credits|usage)|\b(?:http|status|error)\s*429\b|too many requests|resets in \d+[hms]/i;

// Classifies why an agent attempt stopped: "limit" (quota/rate limit), "you" (human stopped), or "error".
export function classifyStopCause({ screen = "", error = "", quota = null, exitCode = null, humanStopped = false } = {}) {
  if (humanStopped) return { stoppedBy: "you", stoppedWhy: "Stopped by you" };
  const errText = typeof error === "string" ? error : typeof error?.msg === "string" ? error.msg : "";
  const text = `${errText}\n${typeof screen === "string" ? screen : ""}`;
  if (quota?.full || LIMIT_RE.test(text)) {
    const match = text.split("\n").map((l) => l.trim()).find((l) => LIMIT_RE.test(l));
    return { stoppedBy: "limit", stoppedWhy: (match || "Plan or rate limit reached").slice(0, 200) };
  }
  const detail = errText.trim().split("\n")[0] || (Number.isInteger(exitCode) && exitCode !== 0 ? `Exited with code ${exitCode}` : "Agent stopped unexpectedly");
  return { stoppedBy: "error", stoppedWhy: detail.slice(0, 200) };
}
