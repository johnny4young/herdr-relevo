// Tracks running local agents via `relevo.resume` labels and surfaces sessions dropped by a machine reboot.
import { agents, exec, home, notify, setShared, shared, terminals } from "herdr";
import { CODEX_ACCOUNTS, allAccounts, findAccount, openInFolder, resolveAccount, shellArgv } from "./accounts.js";
import { REVIEWER_SESSION_LABEL } from "./lib/agent-wait.js";
import { isExplicitCodexList, sessionCommand } from "./lib/launch.js";
import { DEFAULT_CODEX_HOME, codexAccountForHome, codexHomeDir, extractLauncherCodexHome, setsCodexHome } from "./lib/codex-home.js";
import { PROVIDERS, providerOf, providerOfApp } from "./lib/providers.js";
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

function isCodexAccountKey(key) {
  if (!key) return false;
  if (key === "codex") return true;
  const found = findAccount(key);
  return Boolean(found && providerOf(found) === PROVIDERS.codex);
}

// The CODEX_HOME in a process's `ps eww` output. Its arguments come first and a prompt can mention the variable, so they're cut.
function codexHomeFromPs(stdout, argv, homeDir) {
  const words = (argv ?? []).join(" ");
  const env = words && stdout.startsWith(words) ? stdout.slice(words.length) : stdout;
  const found = parseEnvFromPs(env, "CODEX_HOME");
  if (found) {
    const norm = normalizeCodexHome(found, homeDir);
    return { ok: true, codexHome: norm, effectiveHome: norm ?? found };
  }
  const hasHome = Boolean(parseEnvFromPs(env, "HOME"));
  if (!hasHome) return { ok: false, codexHome: null, effectiveHome: null };
  // Started without it: record default home when multiple accounts or a launcher home could pick another on restart.
  const needsDefault = CODEX_ACCOUNTS.length > 1 || CODEX_ACCOUNTS.some((a) => setsCodexHome(a.launcher) || a.home !== DEFAULT_CODEX_HOME);
  const effectiveHome = `${homeDir}/${DEFAULT_CODEX_HOME}`;
  return { ok: true, codexHome: needsDefault ? effectiveHome : null, effectiveHome };
}

async function inspectCodexHome(k, homeDir) {
  const direct = k?.foreground?.env?.CODEX_HOME ?? k?.env?.CODEX_HOME ?? k?.labels?.["codex.home"] ?? null;
  if (typeof direct === "string" && direct.trim()) {
    const norm = normalizeCodexHome(direct, homeDir);
    return { ok: true, codexHome: norm, effectiveHome: norm ?? direct.trim() };
  }
  const pid = Number.isInteger(k?.foreground?.pid) && k.foreground.pid > 0 ? k.foreground.pid : null;
  if (!pid) return { ok: false, codexHome: null, effectiveHome: null };
  if (codexHomeByPid.has(pid)) return codexHomeByPid.get(pid);
  const proc = await exec("ps", ["eww", "-o", "command=", "-p", String(pid)]).catch(() => null);
  if (proc?.code !== 0 || !proc.stdout) return { ok: false, codexHome: null, effectiveHome: null };
  const resolved = codexHomeFromPs(proc.stdout, k.foreground.argv, homeDir);
  if (resolved.ok) codexHomeByPid.set(pid, resolved);
  return resolved;
}

const codexCheckSig = (k, account = k?.labels?.["agent.account"] ?? "") => {
  const pid = Number.isInteger(k?.foreground?.pid) && k.foreground.pid > 0 ? k.foreground.pid : 0;
  return `${k.address}\0${pid}\0${account ?? ""}\0${k.labels?.["codex.home"] ?? ""}`;
};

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
    this.inspectedCodex = new Set();
  }

  // True when a live local Codex process hasn't been looked at (or a non-Codex terminal carries a stale Codex label).
  needsCodexLabelCheck(termsList = terminals(), agentsList = agents()) {
    const liveAgents = new Set(agentsList.map((a) => a.address));
    for (const k of termsList) {
      if (!k?.address || k.address.includes("/") || k.state !== "live" || k.labels?.[REVIEWER_SESSION_LABEL]) continue;
      const running = liveAgents.has(k.address);
      const label = normalizeAccount(k.labels?.["agent.account"]);
      const isCodex = running && (providerOfApp(k.agent) === PROVIDERS.codex || stripResumeFlags(k.foreground?.argv ?? k.argv).kind === "codex");
      if (isCodex) {
        // A label can be the last process's: each one is looked at once.
        if (!this.inspectedCodex.has(codexCheckSig(k))) return true;
      } else if (isCodexAccountKey(label) && !this.inspectedCodex.has(codexCheckSig(k))) {
        return true;
      }
    }
    return false;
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
      const liveAddrs = new Set();
      const dropped = [];
      const userHome = home();
      for (const k of terminals()) {
        if (!k?.address || k.address.includes("/") || k.state !== "live") continue;
        liveAddrs.add(k.address);
        if (k.labels?.[REVIEWER_SESSION_LABEL]) continue;
        if (Number.isInteger(k?.foreground?.pid) && k.foreground.pid > 0) seenPids.add(k.foreground.pid);
        const running = liveAgents.has(k.address);
        const rec = parseRecord(k);
        const currentLabel = normalizeAccount(k.labels?.["agent.account"]);
        const currentIsCodex = isCodexAccountKey(currentLabel);
        if (running) {
          handled.delete(k.address);
          const parsed = stripResumeFlags(k.foreground?.argv ?? k.argv);
          const isCodex = parsed.kind === "codex" || (!parsed.kind && providerOfApp(k.agent) === PROVIDERS.codex);
          let account = currentLabel;
          let codexHome = null;
          if (isCodex) {
            this.inspectedCodex.add(codexCheckSig(k));
            const info = await inspectCodexHome(k, userHome);
            // Kept as it is when no account has it, so a restart refuses it too.
            codexHome = info.codexHome ?? (isExplicitCodexList() && !codexAccountForHome(info.effectiveHome, CODEX_ACCOUNTS, userHome) ? info.effectiveHome : null);
            if (info.ok) {
              const matched = codexAccountForHome(info.effectiveHome, CODEX_ACCOUNTS, userHome);
              const wantLabel = matched?.key ?? null;
              if (wantLabel && currentLabel !== wantLabel) {
                await exec("hc", ["label", k.address, `agent.account=${wantLabel}`]).catch(() => null);
                account = wantLabel;
              } else if (!wantLabel && currentIsCodex) {
                await exec("hc", ["label", k.address, "agent.account="]).catch(() => null);
                account = null;
              } else if (!wantLabel && currentLabel && findAccount(currentLabel) && providerOf(findAccount(currentLabel)) !== PROVIDERS.codex) {
                await exec("hc", ["label", k.address, "agent.account="]).catch(() => null);
                account = null;
              }
              this.inspectedCodex.add(codexCheckSig(k, account ?? ""));
            }
          } else if (currentIsCodex) {
            this.inspectedCodex.add(codexCheckSig(k));
            await exec("hc", ["label", k.address, "agent.account="]).catch(() => null);
            account = null;
            this.inspectedCodex.add(codexCheckSig(k, ""));
          }
          const session = sessionFromTerminal(k);
          if (!parsed.kind || !session) continue;
          // Its folder couldn't be read, so nothing says whose it is: the next look tries again.
          if (isCodex && isExplicitCodexList() && !account && !codexHome) continue;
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
        if (currentIsCodex) {
          this.inspectedCodex.add(codexCheckSig(k));
          await exec("hc", ["label", k.address, "agent.account="]).catch(() => null);
          this.inspectedCodex.add(codexCheckSig(k, ""));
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
      for (const sig of this.inspectedCodex) if (!liveAddrs.has(sig.split("\0")[0])) this.inspectedCodex.delete(sig);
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
function launchOf({ kind, account, codexHome, codexAcct }, resumeCmd, homeDir, { session = true } = {}) {
  const rest = resumeCmd.slice(1);
  if (kind === "claude" && account) return shellArgv(`${findAccount(account).launcher} "$@"`, ...rest);
  if (kind !== "codex") return shellArgv('exec "$@"', ...resumeCmd);
  const acct = codexAcct, launcher = acct.launcher?.trim() || "codex";
  const command = (text) => (session ? sessionCommand(PROVIDERS.codex, text, rest) : text);
  const launcherHome = extractLauncherCodexHome(launcher);
  const acctHomeDir = codexHomeDir(acct, homeDir);
  if (!codexHome) {
    if (acct?.invalidHome || (acct?.home != null && !acctHomeDir)) {
      throw Error(`Invalid Codex home for ${acct?.key || "codex"}: ${acct?.invalidHome ?? acct?.home}`);
    }
    if (!setsCodexHome(launcher) && acct?.home && acct.home !== DEFAULT_CODEX_HOME) {
      return shellArgv(`export CODEX_HOME="$1"; shift; ${command(launcher)} "$@"`, acctHomeDir, ...rest);
    }
    if (!setsCodexHome(launcher) && isExplicitCodexList()) {
      return shellArgv(`unset CODEX_HOME; ${command(launcher)} "$@"`, ...rest);
    }
    return shellArgv(`${command(launcher)} "$@"`, ...rest);
  }
  if (setsCodexHome(launcher)) {
    const matchesLauncher = launcherHome && codexHome === `${homeDir.replace(/\/+$/, "")}/${launcherHome}`;
    return shellArgv(`export CODEX_HOME="$1"; shift; ${command(matchesLauncher ? launcher : "codex")} "$@"`, codexHome, ...rest);
  }
  return shellArgv(`export CODEX_HOME="$1"; shift; ${command(launcher)} "$@"`, codexHome, ...rest);
}

// The account a dropped Codex session goes on with, or null when none has its folder. A single CODEX runs any folder, as
// it always did. A record from before CODEX_ACCOUNTS names neither account nor folder: it ran on ~/.codex.
function codexAccountOf(account, codexHome, userHome) {
  if (!isExplicitCodexList()) return CODEX_ACCOUNTS[0];
  return codexHome ? codexAccountForHome(codexHome, CODEX_ACCOUNTS, userHome) : resolveAccount(account || "codex");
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
  const userHome = home();
  const codexHome = parsed.kind === "codex" && entry.codexHome ? normalizeCodexHome(entry.codexHome, userHome) : null;
  if (parsed.kind === "codex" && entry.codexHome && !codexHome) throw Error("Invalid CODEX_HOME path");
  const codexAcct = parsed.kind === "codex" ? codexAccountOf(account, codexHome, userHome) : null;
  if (parsed.kind === "codex" && !codexAcct) {
    return {
      status: "skipped",
      reason: "missing-account",
      account: account ?? codexHome,
      warning: `No Codex account uses ${codexHome ?? "~/.codex"} — skipped resuming codex (${name}) instead of using another account.`,
    };
  }
  const launch = (cmd, opts) => launchOf({ kind: parsed.kind, account, codexHome, codexAcct }, cmd, userHome, opts);
  // A reviewer keeps its sandbox even without its options; detect synchronously so the claim precedes any await.
  const isReviewer = parsed.kind === "codex" && Boolean(PROVIDERS.codex.renewReviewer(parsed.argv, folder));

  // Claim before any await so a concurrent tick or restart cannot resurrect or relaunch this entry.
  const claim = {}, claimed = () => !entry.address || handled.get(entry.address) === claim;
  if (isReviewer && handled.has(entry.address)) return { status: "handled" };
  if (entry.address) handled.set(entry.address, claim);
  let reviewer = null, root = folder;
  if (isReviewer) {
    try {
      root = await reviewerRoot(codexAcct.key, folder);
      if (!claimed()) return { status: "handled" };
      reviewer = PROVIDERS.codex.renewReviewer(parsed.argv, root);
      await checkReviewerSandbox(codexAcct.key, reviewer, root, (probe) => launch([parsed.kind, ...probe], { session: false }));
    } catch (error) {
      if (claimed()) handled.delete(entry.address);
      throw error;
    }
    if (!claimed()) return { status: "handled" };
  }
  // sessionCommand decides on --no-daemon each time, whatever the saved command had.
  const saved = (reviewer ?? (bare ? [parsed.kind] : parsed.argv)).filter((a) => parsed.kind !== "codex" || a !== "--no-daemon");
  const launchCmd = launch(buildResumeArgv(parsed.kind, saved, entry.session));
  // A reviewer's tab is its own, since the wait below finds it by name: other sessions can share its folder.
  // The end of the session id: its start is the time, the same for reviewers opened together.
  const tab = `${name} · ${parsed.kind}${reviewer ? ` reviewer ${entry.session.slice(-6)}` : ""}`, known = openAddresses();
  openInFolder({ name, folder, tab, argv: launchCmd });
  // Confirms Codex's Folder access dialog when it comes up, without holding the restart; any other question waits in the tab.
  if (reviewer) cx?.spawn((cx) => waitForAgent({ folder, tab, label: codexAcct.label, known, reviewer: { key: codexAcct.key, args: reviewer, root }, follow: true, ask: () => {}, cx })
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
