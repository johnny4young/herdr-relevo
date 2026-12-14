// Post-reboot session revive & agent stop-cause diagnosis. Pure.

export const RESUME_LABEL = "relevo.resume";
export const REBOOT_DROP = "relevo.reboot.dropped";

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

const CLAUDE_BOOL = new Set([
  "--allow-account-switch", "--allow-dangerously-skip-permissions", "--ax-screen-reader",
  "--background", "--bare", "--bg", "--brief", "--chrome", "--dangerously-skip-permissions",
  "--desktop", "--disable-slash-commands", "--exclude-dynamic-system-prompt-sections",
  "--forward-subagent-text", "--ide", "--include-hook-events", "--include-partial-messages",
  "--init", "--init-only", "--maintenance", "--mcp-debug", "--no-chrome",
  "--no-session-persistence", "--replay-user-messages", "--restricted", "--safe-mode",
  "--strict-mcp-config", "--tmux", "--verbose",
]);
const CLAUDE_VALUE = new Set([
  "--agent", "--agents", "--append-system-prompt", "--append-system-prompt-file",
  "--channels", "--debug-file", "--effort", "--fallback-model", "--input-format",
  "--json-schema", "--max-budget-usd", "--max-turns", "--model", "-n", "--name",
  "--output-format", "--permission-mode", "--permission-prompt-tool", "--plugin-dir",
  "--setting-sources", "--settings", "--system-prompt", "--system-prompt-file",
  "-w", "--worktree",
]);
const CLAUDE_VARIADIC = new Set([
  "--add-dir", "--allowedTools", "--allowed-tools", "--betas",
  "--disallowedTools", "--disallowed-tools", "--file", "--mcp-config", "--tools",
]);
const CODEX_BOOL = new Set([
  "--approve-for-me", "--cloud", "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust", "--ephemeral", "--full-auto", "--json",
  "--no-alt-screen", "--no-daemon", "--oss", "--search", "--skip-git-repo-check",
  "--strict-config", "--worktree", "--yolo",
]);
const CODEX_VALUE = new Set([
  "-a", "--ask-for-approval", "--add-dir", "-c", "--config", "-C", "--cd",
  "--disable", "--enable", "-i", "--image", "--local-provider", "-m", "--model",
  "-p", "--profile", "-s", "--sandbox",
]);
const AGY_BOOL = new Set([
  "--disable-slash-commands", "--new-project", "--remote-agent", "--remote-control",
  "--sandbox", "--verbose", "--yolo",
]);
const AGY_VALUE = new Set([
  "--add-dir", "--agent", "--effort", "--input-format", "--json-schema", "--log-file",
  "--mode", "--model", "--output-format", "--print-timeout", "--project", "--settings",
]);

const BOOL_FLAGS = { claude: CLAUDE_BOOL, codex: CODEX_BOOL, agy: AGY_BOOL };
const VALUE_FLAGS = { claude: CLAUDE_VALUE, codex: CODEX_VALUE, agy: AGY_VALUE };
const VARIADIC_FLAGS = { claude: CLAUDE_VARIADIC, codex: new Set(), agy: new Set() };
const TERMINAL_FLAGS = new Set(["-h", "--help", "-v", "-V", "--version"]);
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
  let rest = list.slice(at + 1);
  const bools = BOOL_FLAGS[kind];
  const values = VALUE_FLAGS[kind];
  const variadic = VARIADIC_FLAGS[kind];

  // For `codex resume/fork ... <sessionId>`, strip the trailing session token first so unlisted bools can't swallow it.
  let codexResumeSub = false;
  if (kind === "codex" && (rest[0] === "resume" || rest[0] === "fork")) {
    codexResumeSub = true;
    rest = rest.slice(1);
    if (rest.length >= 1 && !isFlag(rest[rest.length - 1]) && SESSION_ID.test(rest[rest.length - 1])) {
      const prev = rest.length >= 2 ? rest[rest.length - 2] : "";
      if (!values.has(prev)) rest = rest.slice(0, -1);
    }
  }

  const out = [kind];
  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    if (a === "--") break;
    if (TERMINAL_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (kind === "claude") {
      if (a === "--resume" || a === "-r" || a === "--session-id" || a === "--resume-session-at") {
        i += i + 1 < rest.length && !isFlag(rest[i + 1]) ? 2 : 1;
        continue;
      }
      if (/^(--(resume|session-id|resume-session-at)|-r)=/.test(a) || a === "--continue" || a === "-c" || a === "--fork-session" || a === "-p" || a === "--print") {
        i += 1;
        continue;
      }
    } else if (kind === "codex") {
      if (codexResumeSub && i === 0 && !isFlag(a)) {
        i += 1;
        continue;
      }
      if (a === "--last" || a === "--all" || a === "--include-non-interactive") {
        i += 1;
        continue;
      }
    } else if (kind === "agy") {
      if (a === "-i" || a === "-p" || a === "--prompt" || a === "--print") {
        i += i + 1 < rest.length ? 2 : 1;
        continue;
      }
      if (a === "--resume" || a === "-r") {
        i += i + 1 < rest.length && !isFlag(rest[i + 1]) ? 2 : 1;
        continue;
      }
      if (/^(--(resume|prompt|print)|-[rpi])=/.test(a)) {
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
    if (values.has(a)) {
      if (i + 1 < rest.length) {
        out.push(a, rest[i + 1]);
        i += 2;
      } else {
        out.push(a);
        i += 1;
      }
      continue;
    }
    if (variadic.has(a)) {
      out.push(a);
      i += 1;
      while (i < rest.length && !isFlag(rest[i])) {
        out.push(rest[i]);
        i += 1;
      }
      continue;
    }
    // Unlisted flag: preserve its following non-flag value so unknown value flags don't eat --resume.
    if (i + 1 < rest.length && !isFlag(rest[i + 1])) {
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

const REDACT_VALUE_FLAGS = new Set([
  "--settings", "--mcp-config", "--system-prompt", "--append-system-prompt",
]);
const SECRET_KEY_RE = /(?:key|token|secret|password|passwd|auth|bearer)/i;

function redactDisplayArgv(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const eq = a.indexOf("=");
    if (eq > 0 && REDACT_VALUE_FLAGS.has(a.slice(0, eq))) {
      out.push(`${a.slice(0, eq)}=...`);
      continue;
    }
    if (REDACT_VALUE_FLAGS.has(a) && i + 1 < argv.length) {
      out.push(a, "...");
      i += 1;
      continue;
    }
    if ((a === "-c" || a === "--config") && i + 1 < argv.length) {
      const next = String(argv[i + 1]);
      const kEq = next.indexOf("=");
      if (kEq > 0 && SECRET_KEY_RE.test(next.slice(0, kEq))) {
        out.push(a, `${next.slice(0, kEq)}=...`);
        i += 1;
        continue;
      }
    }
    out.push(a);
  }
  return out;
}

function formatShellArg(arg) {
  const s = String(arg);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// Formats the shell-readable resume command shown on the reboot card (with inline secrets redacted).
export function formatResumeCommand(entry, { bare = false } = {}) {
  const parsed = stripResumeFlags(entry?.argv);
  if (!parsed.kind || parsed.kind !== entry?.kind) return "";
  try {
    const base = bare ? [parsed.kind] : parsed.argv;
    return redactDisplayArgv(buildResumeArgv(parsed.kind, base, entry.session)).map(formatShellArg).join(" ");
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
