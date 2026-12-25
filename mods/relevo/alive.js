// What runs besides agents, for the Spaces list: every terminal with its ports, and servers started in other apps.
import { agents, exec, home, panes, setShared, shared, terminals, window } from "herdr";
import { outsideServers, parseCwds, parseListening, parseNetstatListening, parseProcs, portsOf, strayListeners, terminalRow } from "./lib/terminals.js";

export const ALIVE = "relevo.alive";
const KEEP = ["address", "title", "state", "live", "exitedAgent", "background", "pane", "branch", "cwd", "spaceId", "canRestart", "canStop", "ended", "at"];
const STUCK_MS = 60000;

async function readListening() {
  // macOS's netstat is much faster than lsof, which walks every process. Another netstat's format reads as nothing.
  const ns = await exec("netstat", ["-anv", "-p", "tcp"]).catch(() => null);
  const open = ns?.code === 0 ? parseNetstatListening(ns.stdout) : [];
  if (open.length) return open;
  const ls = await exec("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]).catch(() => null);
  return ls ? parseListening(ls.stdout) : null;
}

export class AliveWatch {
  async read() {
    const allTerms = terminals() ?? [];
    const agentSet = new Set(agents().map((a) => a.address));
    const paneByTerminal = new Map((panes() ?? []).map((p) => [p.terminal, p]));
    const now = Date.now();
    const rows = allTerms.map((k) => terminalRow(k, { agents: agentSet, paneByTerminal, now })).filter(Boolean);
    const [open, ps] = await Promise.all([
      readListening(),
      exec("ps", ["-ax", "-o", "pid=,ppid=,comm="]).catch(() => null),
    ]);
    if (!open || !ps) return null;
    const procs = parseProcs(ps.stdout);
    const parents = new Map([...procs].map(([pid, p]) => [pid, p.ppid]));
    const ports = portsOf(rows, open, parents);
    // Every Herdr terminal's process, agents too: a server an agent started is the agent's, not another app's.
    const owned = new Set(allTerms.filter((k) => k.state === "live").flatMap((k) => [k.pid, k.foreground?.pid]).filter(Boolean));
    const strays = [...new Set(strayListeners(open, procs, owned).map((l) => l.pid))];
    const cwds = strays.length ? parseCwds((await exec("lsof", ["-a", "-d", "cwd", "-p", strays.join(","), "-Fpn"]).catch(() => null))?.stdout) : new Map();
    // A shell with a job in the background is still in use, and another machine's jobs can't be seen from here.
    const parentPids = new Set(parents.values());
    for (const r of rows) r.exitedAgent &&= !r.machine && !r.pids.some((pid) => parentPids.has(pid));
    // Only what Spaces draws, so finished history never bloats shared state or repaints it.
    const published = rows.filter((r) => (r.live && (r.state === "running" || (ports.get(r.address)?.length ?? 0) > 0 || r.exitedAgent)) || r.state === "failed");
    return {
      terminals: published.map((r) => ({ ...Object.fromEntries(KEEP.map((k) => [k, r[k]])), ports: ports.get(r.address) ?? [] })),
      outside: outsideServers(open, procs, owned, cwds, home()),
    };
  }

  // While the window is in front; a background window keeps what it showed.
  async tick() {
    if (!window().active || (this.busy && Date.now() - this.busySince < STUCK_MS)) return;
    const gen = this.tickGen = (this.tickGen ?? 0) + 1;
    this.busy = true;
    this.busySince = Date.now();
    try {
      const now = await this.read();
      if (gen === this.tickGen && now && JSON.stringify(shared(ALIVE) ?? null) !== JSON.stringify(now)) setShared(ALIVE, now);
    } finally {
      if (gen === this.tickGen) this.busy = false;
    }
  }
}
