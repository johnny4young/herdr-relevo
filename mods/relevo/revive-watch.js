// Tracks running local agents via `relevo.resume` labels and surfaces sessions dropped by a machine reboot.
import { agents, exec, setShared, shared, terminals } from "herdr";
import { openInFolder, shellArgv } from "./accounts.js";
import { REBOOT_DROP, RESUME_LABEL, baseBin, buildResumeArgv, classifyBootDrop, parseBootId, stripResumeFlags } from "./lib/revive.js";

const SHELLS = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh"]);
// Shared across ticks and UI actions so an in-flight tick never resurrects a restarted or dismissed entry.
const handled = new Set();

function isShellForeground(k) {
  const fg = k?.foreground?.argv?.[0] ?? k?.foreground?.command ?? k?.foreground?.name ?? "";
  const bin = String(fg).split("/").pop().replace(/^-/, "");
  return !bin || SHELLS.has(bin);
}

function sessionFromTerminal(k) {
  const labels = k?.labels ?? {};
  const direct = labels["agent.session"] ?? labels["claude.session"] ?? labels["codex.session"] ?? "";
  if (direct && /^[A-Za-z0-9._-]{1,128}$/.test(direct)) return direct;
  const transcript = String(labels["agent.transcript"] ?? "");
  const m = /([A-Za-z0-9][A-Za-z0-9._-]{5,127})\.jsonl$/.exec(transcript);
  return m ? m[1] : null;
}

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
      const dropped = [];
      for (const k of terminals()) {
        if (!k?.address || k.address.includes("/") || k.state !== "live") continue;
        const running = liveAgents.has(k.address);
        const rec = parseRecord(k);
        if (running) {
          handled.delete(k.address);
          const parsed = stripResumeFlags(k.foreground?.argv ?? k.argv);
          const session = sessionFromTerminal(k);
          if (!parsed.kind || !session) continue;
          const next = {
            kind: parsed.kind,
            session,
            argv: parsed.argv,
            cwd: k.foreground?.cwd ?? k.cwd ?? "",
            boot,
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
      const filtered = dropped.filter((d) => !handled.has(d.address));
      if (JSON.stringify(shared(REBOOT_DROP) ?? []) !== JSON.stringify(filtered)) {
        setShared(REBOOT_DROP, filtered);
      }
    } finally {
      this.busy = false;
    }
  }
}

// Re-validates the untrusted label record and opens a native Herdr tab via login-shell positional argv.
export async function restartDroppedAgent(entry, { bare = false } = {}) {
  const parsed = stripResumeFlags(entry?.argv);
  if (!parsed.kind || parsed.kind !== entry?.kind || baseBin(parsed.argv[0]) !== entry.kind) {
    throw Error("Refusing to restart unrecognized agent command");
  }
  const folder = typeof entry.cwd === "string" && entry.cwd.startsWith("/") ? entry.cwd : "";
  if (!folder) throw Error("Agent folder is missing");
  // Claim before any await so a concurrent tick cannot resurrect or relaunch this entry.
  if (entry.address) handled.add(entry.address);
  const baseArgv = bare ? [parsed.kind] : [parsed.kind, ...parsed.argv.slice(1)];
  const resumeCmd = buildResumeArgv(parsed.kind, baseArgv, entry.session);
  const name = folder.replace(/\/+$/, "").split("/").pop() || parsed.kind;
  openInFolder({
    name,
    folder,
    tab: `${name} · ${parsed.kind}`,
    argv: shellArgv('exec "$@"', ...resumeCmd),
  });
  if (entry.address) {
    const marked = { kind: parsed.kind, session: entry.session, argv: parsed.argv, cwd: folder, boot: entry.boot, stopped: true };
    await exec("hc", ["label", entry.address, `${RESUME_LABEL}=${JSON.stringify(marked)}`]).catch(() => null);
  }
  const rest = (shared(REBOOT_DROP) ?? []).filter((x) => x.address !== entry.address);
  setShared(REBOOT_DROP, rest);
}

// Dismisses all reboot-dropped entries by marking their resume labels stopped.
export async function dismissDroppedAgents(entries) {
  for (const entry of entries ?? []) if (entry?.address) handled.add(entry.address);
  setShared(REBOOT_DROP, []);
  for (const entry of entries ?? []) {
    if (!entry?.address) continue;
    const marked = { kind: entry.kind, session: entry.session, argv: entry.argv, cwd: entry.cwd, boot: entry.boot, stopped: true };
    await exec("hc", ["label", entry.address, `${RESUME_LABEL}=${JSON.stringify(marked)}`]).catch(() => null);
  }
}

export function resetReviveHandled() {
  handled.clear();
}
