// Post-reboot session revive & agent stop-cause diagnosis. Pure.

export const RESUME_LABEL = "relevo.resume";
export const REBOOT_DROP = "relevo.reboot.dropped";

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

const CLAUDE_VALUE = new Set([
  "--add-dir", "--mcp-config", "--append-system-prompt", "--system-prompt", "--allowedTools", "--allowed-tools",
  "--disallowedTools", "--disallowed-tools", "--agent", "--agents", "--plugin-dir", "--fallback-model",
  "--output-format", "--input-format", "--name", "--setting-sources", "--betas", "--debug-file",
  "--model", "--effort", "--settings", "--permission-mode", "--tools", "--max-turns", "--max-budget-usd",
  "--permission-prompt-tool", "--resume-session-at",
]);
const CODEX_VALUE = new Set([
  "-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval",
  "-C", "--cd", "--add-dir", "-i", "--image", "--enable", "--disable", "--local-provider",
]);
const AGY_VALUE = new Set(["--model", "--effort", "--mode", "--add-dir", "--settings", "--output-format", "--print-timeout"]);

export const baseBin = (word) => {
  const b = String(word ?? "").split("/").pop();
  return b === "claude" || b === "codex" || b === "agy" ? b : null;
};

// Strips resume flags and initial positional prompt from an agent's argv while keeping value-bearing flags intact.
export function stripResumeFlags(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const at = list.findIndex((a, i) => (i === 0 || !a.startsWith("-")) && baseBin(a));
  if (at < 0) return { kind: null, argv: [] };
  const kind = baseBin(list[at]);
  const rest = list.slice(at + 1);
  const out = [kind];
  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    if (a === "--") break;
    if (kind === "claude") {
      if (a === "--resume" || a === "-r" || a === "--session-id") {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (/^--(resume|session-id)=/.test(a) || a === "--continue" || a === "-c" || a === "--fork-session") {
        i += 1;
        continue;
      }
      if (CLAUDE_VALUE.has(a) && i + 1 < rest.length) {
        out.push(a, rest[i + 1]);
        i += 2;
        continue;
      }
    } else if (kind === "codex") {
      if (i === 0 && (a === "resume" || a === "fork")) {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (a === "--last") {
        i += 1;
        continue;
      }
      if (CODEX_VALUE.has(a) && i + 1 < rest.length) {
        out.push(a, rest[i + 1]);
        i += 2;
        continue;
      }
    } else if (kind === "agy") {
      if (a === "-i" || a === "-p") {
        i += i + 1 < rest.length ? 2 : 1;
        continue;
      }
      if (a === "--resume") {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (/^--resume=/.test(a)) {
        i += 1;
        continue;
      }
      if (AGY_VALUE.has(a) && i + 1 < rest.length) {
        out.push(a, rest[i + 1]);
        i += 2;
        continue;
      }
    }
    if (a.startsWith("-")) out.push(a);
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
