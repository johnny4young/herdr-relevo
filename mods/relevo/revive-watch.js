// Tracks running local agents via `relevo.resume` labels and surfaces sessions dropped by a machine reboot.
import { agents, exec, home, notify, setShared, shared, terminals } from "herdr";
import { CODEX, allAccounts, findAccount, openInFolder, shellArgv } from "./accounts.js";
import { REVIEWER_SESSION_LABEL } from "./lib/agent-wait.js";
import { PROVIDERS } from "./lib/providers.js";
import { checkReviewerSandbox, reviewerRoot } from "./reviewer-sandbox.js";
import { openAddresses, waitForAgent } from "./run-launch.js";
import {
  REBOOT_DROP,
  RESUME_LABEL,
  SESSION_ID,
  baseBin,
  buildResumeArgv,
  classifyBootDrop,
  missingAccountOf,
  normalizeAccount,
  normalizeCodexHome,
  parseBootId,
  parseEnvFromPs,
  stripResumeFlags,
} from "./lib/revive.js";

const SHELLS = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh"]);
// Shared across ticks and UI actions so an in-flight tick never resurrects a restarted or dismissed entry.
// Each address maps to the restart that claimed it, or to null once dismissed.
const handled = new Map();

function isShellForeground(k) {
  const fg = k?.foreground?.argv?.[0] ?? k?.foreground?.command ?? k?.foreground?.name ?? "";
  const bin = String(fg).split("/").pop().replace(/^-/, "");
  return !bin || SHELLS.has(bin);
}

function sessionFromTerminal(k) {
  const labels = k?.labels ?? {};
  const direct = labels["agent.session"] ?? labels["claude.session"] ?? labels["codex.session"] ?? "";
  if (direct && SESSION_ID.test(direct)) return direct;
  const transcript = String(labels["agent.transcript"] ?? "");
  const m = /([A-Za-z0-9][A-Za-z0-9._-]{5,127})\.jsonl$/.exec(transcript);
  return m ? m[1] : null;
}

// Per-PID cache of successful `ps` CODEX_HOME lookups so transient failures retry and dead PIDs don't leak.
const codexHomeByPid = new Map();
const setsCodexHome = (launcher) => /\bCODEX_HOME=/.test(launcher ?? "");

// The CODEX_HOME in a process's `ps eww` output. Its arguments come first and a prompt can mention the variable, so they're cut.
function codexHomeFromPs(stdout, argv, homeDir) {
  const words = (argv ?? []).join(" ");
  const env = words && stdout.startsWith(words) ? stdout.slice(words.length) : stdout;
  const found = parseEnvFromPs(env, "CODEX_HOME");
  if (found) return normalizeCodexHome(found, homeDir);
  // Started without it: worth saying only when the launcher would set another one on restart.
  return setsCodexHome(CODEX.launcher) && parseEnvFromPs(env, "HOME") ? `${homeDir}/.codex` : null;
}

async function codexHomeFromTerminal(k, homeDir) {
  const direct = k?.foreground?.env?.CODEX_HOME ?? k?.env?.CODEX_HOME ?? k?.labels?.["codex.home"] ?? null;
  if (typeof direct === "string" && direct.trim()) return normalizeCodexHome(direct, homeDir);
  const pid = Number.isInteger(k?.foreground?.pid) && k.foreground.pid > 0 ? k.foreground.pid : null;
  if (!pid) return null;
  if (codexHomeByPid.has(pid)) return codexHomeByPid.get(pid);
  const proc = await exec("ps", ["eww", "-o", "command=", "-p", String(pid)]).catch(() => null);
  if (proc?.code !== 0 || !proc.stdout) return null;
  const resolved = codexHomeFromPs(proc.stdout, k.foreground.argv, homeDir);
  codexHomeByPid.set(pid, resolved);
  return resolved;
}

export const missingRebootAccount = (entry) => missingAccountOf(entry, allAccounts());

function parseRecord(k) {
  const raw = k?.labels?.[RESUME_LABEL];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export class ReviveWatch {
  constructor() {
    this.bootId = null;
    this.busy = false;
  }

  async readBootId() {
    if (this.bootId) return this.bootId;
    const mac = await exec("sysctl", ["-n", "kern.boottime"]).catch(() => null);
    let id = mac?.code === 0 ? parseBootId(mac.stdout, "") : "";
    if (!id) {
      const lin = await exec("cat", ["/proc/sys/kernel/random/boot_id"]).catch(() => null);
      id = lin?.code === 0 ? parseBootId("", lin.stdout) : "";
    }
    if (id) this.bootId = id;
    return this.bootId ?? "";
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const boot = await this.readBootId();
      if (!boot) return;
      const liveAgents = new Set(agents().map((a) => a.address));
      const seenPids = new Set();
      const dropped = [];
      for (const k of terminals()) {
        if (!k?.address || k.address.includes("/") || k.state !== "live") continue;
        if (k.labels?.[REVIEWER_SESSION_LABEL]) continue;
        if (Number.isInteger(k?.foreground?.pid) && k.foreground.pid > 0) seenPids.add(k.foreground.pid);
        const running = liveAgents.has(k.address);
        const rec = parseRecord(k);
        if (running) {
          handled.delete(k.address);
          const parsed = stripResumeFlags(k.foreground?.argv ?? k.argv);
          const session = sessionFromTerminal(k);
          if (!parsed.kind || !session) continue;
          const account = normalizeAccount(k.labels?.["agent.account"]);
          const codexHome = parsed.kind === "codex" ? await codexHomeFromTerminal(k, home()) : null;
          if (handled.has(k.address)) continue;
          const next = {
            kind: parsed.kind,
            session,
            argv: parsed.argv,
            cwd: k.foreground?.cwd ?? k.cwd ?? "",
            boot,
            account,
            ...(codexHome ? { codexHome } : {}),
            stopped: false,
          };
          if (JSON.stringify(rec) !== JSON.stringify(next)) {
            await exec("hc", ["label", k.address, `${RESUME_LABEL}=${JSON.stringify(next)}`]).catch(() => null);
          }
          continue;
        }
        const status = classifyBootDrop(rec, { currentBoot: boot, agentRunning: false, foregroundIsShell: isShellForeground(k) });
        if (status === "stopped-this-boot") {
          const stopped = { ...rec, stopped: true };
          await exec("hc", ["label", k.address, `${RESUME_LABEL}=${JSON.stringify(stopped)}`]).catch(() => null);
        } else if (status === "reboot-dropped" && !handled.has(k.address)) {
          dropped.push({ address: k.address, ...rec });
        }
      }
      for (const pid of codexHomeByPid.keys()) if (!seenPids.has(pid)) codexHomeByPid.delete(pid);
      const filtered = dropped.filter((d) => !handled.has(d.address));
      if (JSON.stringify(shared(REBOOT_DROP) ?? []) !== JSON.stringify(filtered)) {
        setShared(REBOOT_DROP, filtered);
      }
    } finally {
      this.busy = false;
    }
  }
}

// The account's own launcher, so a session resumes where it ran; the rest goes as positional parameters, never into the shell text.
function launchOf({ kind, account, codexHome }, resumeCmd) {
  const rest = resumeCmd.slice(1);
  if (kind === "claude" && account) return shellArgv(`${findAccount(account).launcher} "$@"`, ...rest);
  if (kind !== "codex") return shellArgv('exec "$@"', ...resumeCmd);
  const launcher = CODEX.launcher?.trim() || "codex";
  if (!codexHome) return shellArgv(`${launcher} "$@"`, ...rest);
  return shellArgv(`export CODEX_HOME="$1"; shift; ${setsCodexHome(launcher) ? "codex" : launcher} "$@"`, codexHome, ...rest);
}

// Re-validates the untrusted label record and opens a native Herdr tab via login-shell positional argv.
export async function restartDroppedAgent(entry, { bare = false, cx = null } = {}) {
  const parsed = stripResumeFlags(entry?.argv);
  if (!parsed.kind || parsed.kind !== entry?.kind || baseBin(parsed.argv[0]) !== entry.kind) {
    throw Error("Refusing to restart unrecognized agent command");
  }
  const folder = typeof entry.cwd === "string" && entry.cwd.startsWith("/") ? entry.cwd : "";
  if (!folder) throw Error("Agent folder is missing");
  if (!SESSION_ID.test(String(entry?.session ?? ""))) throw Error("Invalid session id");

  const name = folder.replace(/\/+$/, "").split("/").pop() || parsed.kind;
  const missing = missingRebootAccount({ ...entry, kind: parsed.kind });
  if (missing) {
    return {
      status: "skipped",
      reason: "missing-account",
      account: missing,
      warning: `Account "${missing}" is no longer configured — skipped resuming ${parsed.kind} (${name}) instead of falling back to the default account.`,
    };
  }

  const account = normalizeAccount(entry.account);
  const codexHome = parsed.kind === "codex" && entry.codexHome ? normalizeCodexHome(entry.codexHome, home()) : null;
  if (parsed.kind === "codex" && entry.codexHome && !codexHome) throw Error("Invalid CODEX_HOME path");
  const launch = (cmd) => launchOf({ kind: parsed.kind, account, codexHome }, cmd);
  // A reviewer keeps its sandbox even without its options; detect synchronously so the claim precedes any await.
  const isReviewer = parsed.kind === "codex" && Boolean(PROVIDERS.codex.renewReviewer(parsed.argv, folder));

  // Claim before any await so a concurrent tick or restart cannot resurrect or relaunch this entry.
  const claim = {}, claimed = () => !entry.address || handled.get(entry.address) === claim;
  if (isReviewer && handled.has(entry.address)) return { status: "handled" };
  if (entry.address) handled.set(entry.address, claim);
  let reviewer = null, root = folder;
  if (isReviewer) {
    try {
      root = await reviewerRoot(CODEX.key, folder);
      if (!claimed()) return { status: "handled" };
      reviewer = PROVIDERS.codex.renewReviewer(parsed.argv, root);
      await checkReviewerSandbox(CODEX.key, reviewer, root, (probe) => launch([parsed.kind, ...probe]));
    } catch (error) {
      if (claimed()) handled.delete(entry.address);
      throw error;
    }
    if (!claimed()) return { status: "handled" };
  }
  const launchCmd = launch(buildResumeArgv(parsed.kind, reviewer ?? (bare ? [parsed.kind] : parsed.argv), entry.session));
  // A reviewer's tab is its own, since the wait below finds it by name: other sessions can share its folder.
  // The end of the session id: its start is the time, the same for reviewers opened together.
  const tab = `${name} · ${parsed.kind}${reviewer ? ` reviewer ${entry.session.slice(-6)}` : ""}`, known = openAddresses();
  openInFolder({ name, folder, tab, argv: launchCmd });
  // Confirms Codex's Folder access dialog when it comes up, without holding the restart; any other question waits in the tab.
  if (reviewer) cx?.spawn((cx) => waitForAgent({ folder, tab, label: "Codex", known, reviewer: { key: CODEX.key, args: reviewer, root }, follow: true, ask: () => {}, cx })
    .catch((error) => notify({ title: "A restarted reviewer needs you", body: String(error?.message ?? error), level: "warning" })));
  if (entry.address) {
    const marked = {
      kind: parsed.kind,
      session: entry.session,
      argv: parsed.argv,
      cwd: folder,
      boot: entry.boot,
      account,
      ...(codexHome ? { codexHome } : {}),
      stopped: true,
    };
    await exec("hc", ["label", entry.address, `${RESUME_LABEL}=${JSON.stringify(marked)}`]).catch(() => null);
  }
  const rest = (shared(REBOOT_DROP) ?? []).filter((x) => x.address !== entry.address);
  setShared(REBOOT_DROP, rest);
  return { status: "restarted", account };
}

// Dismisses all reboot-dropped entries by marking their resume labels stopped.
export async function dismissDroppedAgents(entries) {
  for (const entry of entries ?? []) if (entry?.address) handled.set(entry.address, null);
  setShared(REBOOT_DROP, []);
  for (const entry of entries ?? []) {
    if (!entry?.address) continue;
    const safeCodexHome = normalizeCodexHome(entry.codexHome, home());
    const marked = {
      kind: entry.kind,
      session: entry.session,
      argv: entry.argv,
      cwd: entry.cwd,
      boot: entry.boot,
      account: normalizeAccount(entry.account),
      ...(safeCodexHome ? { codexHome: safeCodexHome } : {}),
      stopped: true,
    };
    await exec("hc", ["label", entry.address, `${RESUME_LABEL}=${JSON.stringify(marked)}`]).catch(() => null);
  }
}

export function resetReviveHandled() {
  handled.clear();
  codexHomeByPid.clear();
}
