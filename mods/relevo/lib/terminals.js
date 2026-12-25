// Every terminal that is not an agent, as rows: what runs in it, where it lives and what can be done with it.
// Pure, so tests feed it records shaped like terminals() and panes().

import { machineOf } from "./machines.js";

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "nu", "login", "tcsh", "ksh"]);
const DAY_MS = 24 * 3600e3;
export const EXITED_AGENT_GRACE_MS = 60_000;
export const base = (p) => String(p ?? "").split("/").pop().replace(/^-/, "");
const isShell = (argv) => SHELLS.has(base(argv?.[0]));
// "npm run dev", not the full paths of node and vite.js.
const command = (argv) => (argv ?? []).slice(0, 3).map((a, i) => (i === 0 ? base(a) : a.includes("/") ? base(a) : a)).join(" ");

// A tab started with a command runs it inside a login shell that stays after it: zsh -lic '"$@"; exec "$0" -li' zsh <command…>.
export function wrappedCommand(argv) {
  return isShell(argv) && /^-[li]*c$/.test(argv?.[1] ?? "") && /exec "\$0"/.test(argv?.[2] ?? "") ? argv.slice(4) : null;
}

// A command is typed again only when it is plain text: a control character could end the quoting it is typed in.
const typable = (argv) => Boolean(argv?.length) && argv.every((a) => !/[\x00-\x1f\x7f]/.test(a));

export function isAgent(k, agentAddresses = new Set()) {
  return agentAddresses.has(k.address) || Boolean(k.program?.agent) || (k.status !== null && typeof k.status === "object" && Boolean(k.status.app));
}

// Live resting shell whose Claude session exited cleanly past the grace window.
export function isExitedAgent(k, now = Date.now()) {
  const raw = k?.labels?.["agent.ended"];
  if (!raw || k.state !== "live" || !isShell(k.argv)) return false;
  const fg = k.foreground ?? null;
  if (Boolean(fg?.pid) && fg.pid !== k.pid) return false;
  const sec = Number(String(raw).split(":")[0]);
  if (!Number.isFinite(sec) || sec <= 0) return false;
  return now - sec * 1000 >= EXITED_AGENT_GRACE_MS;
}

// One terminal as a row, or null for an agent. state: running | idle | old | failed | done.
export function terminalRow(k, { agents = new Set(), panes = [], paneByTerminal = null, activeSpaceId = null, now = Date.now() } = {}) {
  if (!k?.address || isAgent(k, agents)) return null;
  const pane = paneByTerminal ? (paneByTerminal.get(k.address) ?? null) : (panes.find((p) => p.terminal === k.address) ?? null);
  const shell = isShell(k.argv), wrapped = wrappedCommand(k.argv);
  const fg = k.foreground ?? null, busy = Boolean(fg?.pid) && fg.pid !== k.pid;
  const live = k.state === "live";
  const exitedAgent = isExitedAgent(k, now);
  const inActiveSpace = Boolean(pane && activeSpaceId && k.labels?.["herdr.space"] === activeSpaceId);
  const state = !live ? (shell || k.exit_code === 0 || k.exit_code == null ? "done" : "failed")
    : busy || !shell ? "running" : !inActiveSpace && now - (k.created_ms ?? now) > DAY_MS ? "old" : "idle";
  const [space, tab] = String(k.labels?.where ?? "").split(" / ");
  const title = k.name && !/^relevo-[0-9a-f]+$/.test(k.name) ? k.name : busy ? command(fg.argv) || base(fg.name)
    : wrapped?.length ? command(wrapped) : shell ? base(k.argv[0]) : command(k.argv) || "terminal";
  return {
    id: `term-${k.address}`, address: k.address, machine: machineOf(k.address), title, state, live, shell, exitedAgent, background: live && !pane,
    pane: pane?.pane ?? null, branch: pane?.branch ?? null, cwd: fg?.cwd ?? k.cwd ?? null, space: space || base(k.cwd) || "Elsewhere", tab: tab ?? null,
    spaceId: k.labels?.["herdr.space"] ?? null, argv: k.argv ?? [], name: k.name ?? null, exit: k.exit_code ?? null,
    pids: [k.pid, fg?.pid].filter(Boolean), at: (live ? k.created_ms : k.finished_ms ?? k.created_ms) ?? now,
    // A tab's command ended when its shell is back in front; it runs again in that shell.
    rerun: live && typable(wrapped) ? wrapped : null, ended: live && Boolean(wrapped?.length) && !busy,
    // Restart re-runs the terminal's own command; a program typed into a plain shell can only be stopped.
    canRestart: (!shell && (k.argv?.length ?? 0) > 0) || (live && typable(wrapped)), canStop: live && shell && busy,
  };
}

// `lsof -nP -iTCP -sTCP:LISTEN -Fpn` → [{ pid, port }].
export function parseListening(text) {
  const out = [];
  const seen = new Set();
  let pid = null;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) {
      const port = Number(/:(\d+)$/.exec(line)?.[1]);
      const key = `${pid}:${port}`;
      if (port && !seen.has(key)) {
        seen.add(key);
        out.push({ pid, port });
      }
    }
  }
  return out;
}

// macOS `netstat -anv -p tcp` LISTEN rows → [{ pid, port }] without scanning every process's FD table.
export function parseNetstatListening(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text ?? "").split("\n")) {
    if (!line.includes("LISTEN")) continue;
    const m = /^tcp\S*\s+\d+\s+\d+\s+\S+?[.:](\d+)\s+\S+\s+LISTEN\s+\d+\s+\d+(?:\s+\d+\s+\d+)?\s+(?:.*?:)?(\d+)\s+[0-9a-f]{4,}\b/.exec(line.trim());
    if (!m) continue;
    const port = Number(m[1]), pid = Number(m[2]);
    const key = `${pid}:${port}`;
    if (port && pid && !seen.has(key)) {
      seen.add(key);
      out.push({ pid, port });
    }
  }
  return out;
}

// The ports each row listens on: a listening process that is the row's process or descends from it.
export function portsOf(rows, listening, parents) {
  const owner = new Map();
  for (const r of rows) for (const pid of r.pids) owner.set(pid, r.address);
  const out = new Map();
  for (const { pid, port } of listening) {
    let at = pid;
    for (let hops = 0; at && hops < 32 && !owner.has(at); hops++) at = parents.get(at);
    const address = owner.get(at);
    if (address) out.set(address, [...new Set([...(out.get(address) ?? []), port])].sort((a, b) => a - b));
  }
  return out;
}

const HOUR_MS = 3600e3;
// What Maintenance offers to tidy: what failed, what finished, what runs with no pane for over an hour, shells idle over a day.
// A machine Herdr can't reach can't close anything, so its terminals wait until it is back.
export function tidyRows(all, now = Date.now(), away = new Set()) {
  const rows = all.filter((r) => !away.has(r.machine));
  const failed = rows.filter((r) => r.state === "failed"), done = rows.filter((r) => r.state === "done");
  const background = rows.filter((r) => r.background && r.state === "running" && now - r.at > HOUR_MS), old = rows.filter((r) => r.state === "old");
  return { failed, done, background, old, count: failed.length + done.length + background.length + old.length };
}

// `ps -ax -o pid=,ppid=,comm=` → Map pid → { ppid, comm }.
export function parseProcs(text) {
  const out = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3].trim() });
  }
  return out;
}

// `lsof -a -d cwd -p <pids> -Fpn` → Map pid → folder.
export function parseCwds(text) {
  const out = new Map();
  let pid = null;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) out.set(pid, line.slice(1));
  }
  return out;
}

// The app a process was started from: its nearest ancestor inside an .app bundle ("Ghostty", "iTerm").
export function appOf(pid, procs) {
  for (let at = procs.get(pid)?.ppid, hops = 0; at > 1 && hops < 32; at = procs.get(at)?.ppid, hops++) {
    const app = /\/([^/]+)\.app\//.exec(procs.get(at)?.comm ?? "")?.[1];
    if (app) return app;
  }
  return null;
}

// PIDs that may be outside servers, skipping Herdr-owned trees, Claude sessions, and ephemeral ports before lsof -d cwd.
export function filterStrayPids(listening, procs, owned) {
  const ownedBy = (pid) => {
    for (let at = pid, hops = 0; at > 1 && hops < 32; at = procs.get(at)?.ppid, hops++) if (owned.has(at)) return true;
    return false;
  };
  const pids = new Set();
  for (const { pid, port } of listening) {
    if (port >= DYNAMIC_PORT || ownedBy(pid) || base(procs.get(pid)?.comm) === "claude") continue;
    pids.add(pid);
  }
  return [...pids];
}

// Listening processes no Herdr terminal owns, one per process with all its ports: a server started in another app.
// Ports from 49152 up are handed out by the system (an editor's or an agent's side channel), not a server someone started.
export const DYNAMIC_PORT = 49152;
export function outsideServers(listening, procs, owned, cwds, home) {
  const ownedBy = (pid) => {
    for (let at = pid, hops = 0; at > 1 && hops < 32; at = procs.get(at)?.ppid, hops++) if (owned.has(at)) return true;
    return false;
  };
  const byPid = new Map();
  for (const { pid, port } of listening) {
    // Claude sessions show as sessions, not as servers.
    if (port >= DYNAMIC_PORT || ownedBy(pid) || base(procs.get(pid)?.comm) === "claude") continue;
    const cwd = cwds.get(pid);
    // Only the person's own servers: system services run from / or outside home.
    if (!cwd || !(cwd === home || cwd.startsWith(`${home}/`))) continue;
    const s = byPid.get(pid) ?? { pid, ports: [], cwd, title: base(procs.get(pid)?.comm) || "server", app: appOf(pid, procs) };
    if (!s.ports.includes(port)) s.ports.push(port);
    byPid.set(pid, s);
  }
  return [...byPid.values()].map((s) => ({ ...s, ports: s.ports.sort((a, b) => a - b) })).sort((a, b) => a.ports[0] - b.ports[0]);
}
