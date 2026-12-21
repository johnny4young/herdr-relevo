// Post-reboot session revive & agent stop-cause diagnosis. Pure.
import { isCodexReviewerProfile } from "./providers.js";

export const RESUME_LABEL = "relevo.resume";
export const REBOOT_DROP = "relevo.reboot.dropped";

export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const hasControlChar = (s) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

const stripControlChars = (s) => [...String(s)].map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch)).join("");

// Validates an account key from terminal labels; returns null when absent or invalid.
export function normalizeAccount(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || hasControlChar(trimmed)) return null;
  return trimmed;
}

// Returns the unconfigured account label when a Claude resume record names an account missing from `accounts`, else null.
export function missingAccountOf(entry, accounts = []) {
  if (entry?.kind !== "claude") return null;
  if (entry.account == null || entry.account === "") return null;
  const acct = normalizeAccount(entry.account);
  if (!acct) return stripControlChars(entry.account).trim().slice(0, 64) || "(invalid)";
  const found = accounts.some((a) => (a?.provider ?? "claude") === "claude" && a?.key === acct);
  return found ? null : acct;
}

// Validates a custom CODEX_HOME strictly inside `homeDir`; returns null for unsafe paths.
export function normalizeCodexHome(value, homeDir) {
  if (typeof value !== "string" || typeof homeDir !== "string") return null;
  const raw = value.trim();
  const base = homeDir.trim().replace(/\/+$/, "");
  if (!raw || !base || !base.startsWith("/") || hasControlChar(raw) || hasControlChar(base)) return null;
  const expanded = raw.startsWith("~/") ? `${base}${raw.slice(1)}` : raw;
  if (!expanded.startsWith("/")) return null;
  const normalized = expanded.replace(/\/+$/, "");
  if (!normalized.startsWith(`${base}/`)) return null;
  const segments = normalized.slice(base.length + 1).split("/");
  if (!segments.length || segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return normalized;
}

// Extracts `NAME=VALUE` from `ps eww -o command=` output (last match wins so process env beats argv text).
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function parseEnvFromPs(stdout, name) {
  if (typeof stdout !== "string" || typeof name !== "string" || !ENV_KEY.test(name)) return null;
  const re = new RegExp(`(?:^|\\s)${name}=([\\s\\S]*?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|\\s*$)`, "g");
  let found = null;
  let m;
  while ((m = re.exec(stdout)) !== null) {
    found = m[1];
  }
  return found || null;
}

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
  "--debug-file", "--effort", "--fallback-model", "--input-format",
  "--json-schema", "--max-budget-usd", "--max-turns", "--model", "-n", "--name",
  "--output-format", "--permission-mode", "--permission-prompt-tool", "--plugin-dir",
  "--setting-sources", "--settings", "--system-prompt", "--system-prompt-file",
]);
const CLAUDE_VARIADIC = new Set([
  "--add-dir", "--allowedTools", "--allowed-tools", "--betas", "--channels",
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
  "--disable", "--enable", "--env", "--local-provider", "-m", "--model",
  "-p", "--profile", "--remote", "--remote-auth-token-env", "-s", "--sandbox",
]);
const AGY_BOOL = new Set([
  "--dangerously-skip-permissions", "--disable-slash-commands", "--new-project", "--remote-agent", "--remote-control",
  "--sandbox", "--verbose", "--yolo",
]);
const AGY_VALUE = new Set([
  "--add-dir", "--agent", "--effort", "--input-format", "--json-schema", "--log-file",
  "--mode", "--model", "--output-format", "--print-timeout", "--project", "--settings",
]);

const BOOL_FLAGS = { claude: CLAUDE_BOOL, codex: CODEX_BOOL, agy: AGY_BOOL };
const VALUE_FLAGS = { claude: CLAUDE_VALUE, codex: CODEX_VALUE, agy: AGY_VALUE };
const VARIADIC_FLAGS = { claude: CLAUDE_VARIADIC, codex: new Set(), agy: new Set() };
const AGY_PROMPT = new Set(["-i", "--prompt-interactive", "-p", "--prompt", "--print"]);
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
      // Images belong to the first prompt, and the flag would take the session id as one more.
      if (/^(-i|--image$|--image=)/.test(a)) {
        i += 1;
        while (i < rest.length && !isFlag(rest[i])) i += 1;
        continue;
      }
    } else if (kind === "agy") {
      if (AGY_PROMPT.has(a)) {
        i += i + 1 < rest.length ? 2 : 1;
        continue;
      }
      if (a === "--resume" || a === "-r" || a === "--conversation") {
        i += i + 1 < rest.length && !isFlag(rest[i + 1]) ? 2 : 1;
        continue;
      }
      if (a === "--continue" || a === "-c" || /^(--(resume|conversation|prompt|prompt-interactive|print)|-[rpi])=/.test(a)) {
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

// The only flags whose values the card shows; any other value can carry a key, a token or a whole prompt.
const SHOWN_VALUES = new Set([
  "--add-dir", "-a", "--ask-for-approval", "--effort", "-m", "--model", "--mode", "-n", "--name", "-p", "--permission-mode", "--profile", "-s", "--sandbox",
]);

const LEGACY_REVIEWER_CONFIG = /^(?:default_permissions\s*=\s*["']?relevo_reviewer|permissions\.relevo_reviewer\b)/;

// Detects a Codex reviewer argv (either Profile V2 `--profile relevo-reviewer-*` or legacy `-c` permission overrides).
export function isCodexReviewerArgv(argv) {
  if (!Array.isArray(argv) || baseBin(argv[0]) !== "codex") return false;
  for (let i = 1; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "--") break;
    if ((a === "-p" || a === "--profile") && i + 1 < argv.length) {
      if (isCodexReviewerProfile(String(argv[i + 1]))) return true;
      i += 1;
      continue;
    }
    if (a.startsWith("--profile=") && isCodexReviewerProfile(a.slice("--profile=".length))) return true;
    if (a.startsWith("-p") && a.length > 2 && isCodexReviewerProfile(a.slice(2))) return true;
    if ((a === "-c" || a === "--config") && i + 1 < argv.length) {
      if (LEGACY_REVIEWER_CONFIG.test(String(argv[i + 1]).trim())) return true;
      i += 1;
      continue;
    }
    if (a.startsWith("--config=") && LEGACY_REVIEWER_CONFIG.test(a.slice("--config=".length).trim())) return true;
    if (a.startsWith("-c") && a.length > 2 && LEGACY_REVIEWER_CONFIG.test(a.slice(2).trim())) return true;
    if (CODEX_VALUE.has(a) && i + 1 < argv.length) i += 1;
  }
  return false;
}

// Rewrites a Codex reviewer argv to use the current installation's verified profile, stripping stale profile/legacy -c flags.
export function rewriteCodexReviewerArgv(argv, profileName) {
  if (!Array.isArray(argv) || !argv.length || baseBin(argv[0]) !== "codex") return Array.isArray(argv) ? [...argv] : [];
  if (!isCodexReviewerProfile(profileName)) throw Error(`Invalid Codex reviewer profile: ${profileName}`);
  const out = [argv[0]];
  for (let i = 1; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (a === "-p" || a === "--profile") {
      i += i + 1 < argv.length ? 1 : 0;
      continue;
    }
    if (a.startsWith("--profile=") || (a.startsWith("-p") && a.length > 2)) continue;
    if ((a === "-c" || a === "--config") && i + 1 < argv.length) {
      if (LEGACY_REVIEWER_CONFIG.test(String(argv[i + 1]).trim())) {
        i += 1;
        continue;
      }
      out.push(a, argv[i + 1]);
      i += 1;
      continue;
    }
    if (a.startsWith("--config=") && LEGACY_REVIEWER_CONFIG.test(a.slice("--config=".length).trim())) continue;
    if (a.startsWith("-c") && a.length > 2 && LEGACY_REVIEWER_CONFIG.test(a.slice(2).trim())) continue;
    if (CODEX_VALUE.has(a) && i + 1 < argv.length) {
      out.push(a, argv[i + 1]);
      i += 1;
      continue;
    }
    out.push(a);
  }
  out.push("--profile", profileName);
  return out;
}

function redactArgv(kind, argv) {
  const out = [argv[0]];
  let shown = true;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!isFlag(a) || VALUE_FLAGS[kind].has(argv[i - 1])) {
      out.push(shown ? a : "...");
      continue;
    }
    // `-cKEY=value` and `--config=KEY=value` carry their value in the same word.
    const long = a.startsWith("--"), eq = a.indexOf("=");
    const name = !long ? a.slice(0, 2) : eq > 0 ? a.slice(0, eq) : a;
    shown = SHOWN_VALUES.has(name);
    out.push(shown || a === name ? a : `${name}${long ? "=" : ""}...`);
  }
  return out;
}

function formatShellArg(arg) {
  const s = String(arg);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// The resume command shown on the reboot card.
export function formatResumeCommand(entry) {
  const parsed = stripResumeFlags(entry?.argv);
  if (!parsed.kind || parsed.kind !== entry?.kind) return "";
  try {
    return buildResumeArgv(parsed.kind, redactArgv(parsed.kind, parsed.argv), entry.session).map(formatShellArg).join(" ");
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
