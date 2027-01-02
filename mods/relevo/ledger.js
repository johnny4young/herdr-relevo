import { agents, panes, terminals, exec, home, shared, setShared, readTextFile } from "herdr";
import { repoOfGitDir, totals, week, weekStart } from "./lib/ledger.js";
import { timeWithin } from "./lib/away.js";
import { gitRead } from "./lib/git.js";
import { isMacOS } from "./lib/platform.js";
import { terminalAccountOf } from "./accounts.js";
export { duration } from "./lib/time.js";

// One JSON line per stretch an agent worked: {start, end, jira, repo, branch, account}.
export const LEDGER = ".local/state/relevo/ledger.jsonl";
const OPEN = "relevo.ledger.open";
const TICK = "relevo.ledger.tick";
// Seconds the Mac had slept since it started, read again after any late tick: what it slept in a gap is the difference.
export const SLEPT = "relevo.ledger.slept";
// A gap this long means the tick stopped: the Mac slept, or the view that ticks was closed.
const STOPPED_S = 120;
export const tickStopped = (last, now) => Number.isFinite(last) && now - last > STOPPED_S;
// A three-second tick this late may hide a short sleep. It cuts nothing, but the next gap must not be charged for it.
const LATE_S = 10;
let seen = null;
// Each shared write redraws every mod, so the tick is saved this often, and only while a stretch is open.
const TICK_EVERY = 30;
const JIRA = /\b([A-Z][A-Z0-9]+-\d+)\b/;

// readTextFile stops at 1 MiB, so past ROTATE_AT the older half of the lines moves to ledger.old.jsonl.
export const APPEND = 'umask 077; d=$(dirname "$1"); mkdir -p "$d" && printf "%s\\n" "$2" >> "$1" && s=$(wc -c < "$1") && [ "$s" -gt "$3" ] || exit 0; '
  + 'n=$(wc -l < "$1"); h=$((n / 2)); tmp=$(mktemp "$d/.ledger.XXXXXX") || exit 1; '
  + 'head -n "$h" "$1" >> "${1%.jsonl}.old.jsonl" && tail -n +$((h + 1)) "$1" > "$tmp" && mv -f "$tmp" "$1" || { rm -f "$tmp"; exit 1; }';
const ROTATE_AT = 786432;
let tickChain = Promise.resolve();

function append(entries) {
  if (!entries.length) return;
  const text = entries.map((e) => JSON.stringify(e)).join("\n");
  return exec("sh", ["-c", APPEND, "sh", `${home()}/${LEDGER}`, text, String(ROTATE_AT)]);
}

// Time goes to the repo, whichever worktree or subfolder the agent is in. Asked once per folder.
const projects = new Map();
function projectOf(cwd) {
  if (!projects.has(cwd)) {
    projects.set(cwd, exec(...gitRead("rev-parse", "--path-format=absolute", "--git-common-dir"), { cwd })
      .then((r) => (r.code === 0 ? repoOfGitDir(r.stdout.trim()) : null), () => null));
  }
  return projects.get(cwd);
}

// Both clocks run at the same rate and ignore changes to the time of day; only the first counts sleep.
const SLEPT_CLOCK = ["-MTime::HiRes=clock_gettime", "-e", "print clock_gettime(4) - clock_gettime(8)"];
const printed = (cmd, args) => exec(cmd, args).then((r) => (r.code === 0 ? r.stdout : ""), () => "");
let reading = null;
// macOS's last sleep, last wake and boot, and all it slept since that boot. The ledger and the receipts of one tick
// share a read; one a closing view cut off never settles, so it is asked again after a few seconds.
function sleepTimes() {
  if (reading && Math.abs(Date.now() - reading.at) < 5000) return reading.out;
  const out = Promise.all([printed("sysctl", ["-n", "kern.sleeptime", "kern.waketime", "kern.boottime"]), printed("/usr/bin/perl", SLEPT_CLOCK)])
    .finally(() => { if (reading?.out === out) reading = null; });
  reading = { at: Date.now(), out };
  return out;
}

// What paused the work since the `last` tick: `pause` is { from, to }, or null when the Mac stayed awake, and `total` is
// the `base` for the next gap. Several sleeps make one pause as long as all of them, up to the last wake; without a base
// only the last sleep is known. With no answer (another system, an error) the whole gap is the pause.
export async function pauseSince(last, base) {
  const now = Math.round(Date.now() / 1000);
  if (!isMacOS()) return { pause: { from: last, to: now }, total: null };
  const [times, clock] = await sleepTimes();
  const [slept, woke, booted] = [...times.matchAll(/\{ sec = (\d+)/g)].map((m) => Number(m[1]));
  const total = booted !== undefined && /^-?\d/.test(clock) ? Number(clock) : null;
  if (booted === undefined || booted > last) return { pause: { from: last, to: now }, total };
  if (!(woke > last && slept <= woke)) return { pause: null, total };
  const all = Number.isFinite(total) && Number.isFinite(base) ? Math.round(total - base) : 0;
  return { pause: { from: Math.max(last, Math.min(slept, woke - all)), to: Math.min(woke, now) }, total };
}

// Keeps SLEPT current without holding the tick. `seen` moves only with an answer, so a read cut off is asked again.
function noteSleep() {
  if (!isMacOS()) return;
  const now = Date.now() / 1000, base = shared(SLEPT), last = seen ?? (Number.isFinite(base) ? shared(TICK) : null);
  if (Number.isFinite(last) && Math.abs(now - last) < LATE_S) {
    seen = now;
    return;
  }
  pauseSince(now, base).then(({ total }) => {
    // An answer this late may already count the next gap's sleep.
    if (Date.now() / 1000 - now >= LATE_S) return;
    seen = Date.now() / 1000;
    // Each shared write redraws every mod, so only a real change is saved.
    const kept = shared(SLEPT) ?? null;
    if (total === null || kept === null ? total !== kept : Math.abs(total - kept) >= 1) setShared(SLEPT, total);
  });
}

// Open stretches live in shared state, so a reload keeps counting.
export function ledgerTick(snap = null) {
  const queue = (asked) => {
    const run = tickChain.then(() => runLedgerTick(snap, asked), () => runLedgerTick(snap, asked));
    tickChain = run.catch(() => null);
    return run;
  };
  const last = shared(TICK);
  if (!tickStopped(last, Date.now() / 1000) || !Object.keys(shared(OPEN) ?? {}).length) {
    noteSleep();
    return queue();
  }
  // Asked before joining the chain: a read a closing view cuts off must not hold later ticks.
  return pauseSince(last, shared(SLEPT)).then((answer) => queue({ last, ...answer }));
}

async function runLedgerTick(snap, asked) {
  const byPane = new Map((snap?.panesList ?? panes()).map((p) => [p.pane, p]));
  const labels = snap?.labels ?? new Map((snap?.termsList ?? terminals()).map((k) => [k.address, k.labels ?? {}]));
  const working = new Map((snap?.agentsList ?? agents()).filter((a) => a.status === "working").map((a) => [a.address, a]));
  const started = shared(OPEN) ?? {};
  const cwds = [...working.values()].filter((a) => !started[a.address]).map((a) => byPane.get(a.pane)?.cwd).filter(Boolean);
  const names = new Map(await Promise.all(cwds.map(async (cwd) => [cwd, await projectOf(cwd)])));
  const prevOpen = shared(OPEN) ?? {}, open = { ...prevOpen };
  const now = Math.round(Date.now() / 1000), last = shared(TICK);
  const stopped = tickStopped(last, now) && Object.keys(prevOpen).length > 0;
  // Nothing is written until this gap has its answer: a later tick asks again.
  if (stopped && asked?.last !== last) return;
  const pause = stopped ? asked.pause : null, closed = [];
  if (pause) {
    for (const [address, entry] of Object.entries(open)) {
      closed.push({ ...entry, end: Math.max(entry.start, pause.from) });
      if (working.has(address)) open[address] = { ...entry, start: pause.to };
      else delete open[address];
    }
  } else {
    for (const [address, entry] of Object.entries(open)) {
      if (working.has(address)) continue;
      closed.push({ ...entry, end: now });
      delete open[address];
    }
  }
  for (const [address, a] of working) {
    if (open[address]) continue;
    const pane = byPane.get(a.pane), l = labels.get(address) ?? {}, branch = pane?.branch ?? null;
    open[address] = {
      start: now,
      jira: l["agent.jira"] || JIRA.exec(branch ?? "")?.[1] || null,
      repo: names.get(pane?.cwd) || (pane?.cwd ?? "").split("/").pop() || a.space_name,
      branch,
      account: terminalAccountOf({ labels: l, agent: a.app }),
    };
  }
  const changed = closed.length > 0 || Object.keys(open).length !== Object.keys(prevOpen).length;
  if (changed || (Object.keys(open).length && !(now - last < TICK_EVERY))) setShared(TICK, now);
  if (stopped) {
    setShared(SLEPT, asked.total);
    seen = now;
  }
  if (changed) setShared(OPEN, open);
  return append(closed);
}

// Scan backward via lastIndexOf so large ledger files stop at the first line before `since` without splitting all lines.
function collectLinesSince(text, since, rows) {
  let end = text.length;
  while (end > 0) {
    const nl = text.lastIndexOf("\n", end - 1);
    const line = text.slice(nl + 1, end);
    end = nl;
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.end <= since) return true;
    rows.push(r);
  }
  return false;
}

// Ledger lines that ended after `since`, plus the stretches still open.
async function rowsSince(since) {
  const last = shared(TICK), stopped = tickStopped(last, Date.now() / 1000) && Object.keys(shared(OPEN) ?? {}).length > 0;
  const pause = stopped ? (await pauseSince(last, shared(SLEPT))).pause : null;
  // Read after asking: a tick may have split the stretches meanwhile.
  const now = Date.now() / 1000, rows = Object.values(shared(OPEN) ?? {})
    .map((e) => ({ ...e, end: pause && e.start <= pause.from ? pause.from : now }));
  const path = `${home()}/${LEDGER}`;
  const text = (await readTextFile(path).catch(() => null)) ?? "";
  // Lines are appended in end order, so stop at the first one from before `since`; read rotated tail if needed.
  if (text && !collectLinesSince(text, since, rows)) {
    const old = (await readTextFile(path.replace(/\.jsonl$/, ".old.jsonl")).catch(() => null)) ?? "";
    if (old) collectLinesSince(old, since, rows);
  }
  return rows;
}

// Agent seconds between two moments, in seconds.
export async function agentTimeBetween(since, until) {
  return timeWithin(await rowsSince(since), since, until);
}

// Today's worked time per project, tickets included; only the week's table splits by ticket. Kept TODAY_FOR, or
// until a stretch opens or closes.
let todayKept = null;
const TODAY_FOR = 30000;
export async function today() {
  const since = new Date().setHours(0, 0, 0, 0) / 1000, key = `${since}|${Object.keys(shared(OPEN) ?? {}).sort().join(",")}`;
  if (todayKept?.key === key && Date.now() - todayKept.at < TODAY_FOR) return todayKept.value;
  const value = totals((await rowsSince(since)).map((r) => ({ ...r, jira: null })), since);
  todayKept = { key, at: Date.now(), value };
  return value;
}

// Seven days from Monday, `offset` weeks back or ahead of this one.
export async function weekOf(offset = 0) {
  const start = weekStart(Date.now() / 1000, offset);
  return week(await rowsSince(start), start);
}

