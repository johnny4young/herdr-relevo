import { agents, panes, terminals, exec, home, shared, setShared, readTextFile } from "herdr";
import { repoOfGitDir, totals, week, weekStart } from "./lib/ledger.js";
import { timeWithin } from "./lib/away.js";
import { GIT_READ } from "./lib/git.js";
import { accountOfApp } from "./lib/providers.js";
export { duration } from "./lib/time.js";

// One JSON line per stretch an agent worked: {start, end, jira, repo, branch, account}.
export const LEDGER = ".local/state/relevo/ledger.jsonl";
const OPEN = "relevo.ledger.open";
const TICK = "relevo.ledger.tick";
// Gaps longer than this mean ticks paused (e.g. Mac slept), so open stretches close at the last tick.
export const SLEEP_GAP_S = 120;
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
    projects.set(cwd, exec("git", [...GIT_READ, "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd })
      .then((r) => (r.code === 0 ? repoOfGitDir(r.stdout.trim()) : null), () => null));
  }
  return projects.get(cwd);
}

// Open stretches live in shared state, so a reload keeps counting.
export function ledgerTick(snap = null) {
  const run = tickChain.then(() => runLedgerTick(snap), () => runLedgerTick(snap));
  tickChain = run.catch(() => null);
  return run;
}

async function runLedgerTick(snap = null) {
  const byPane = new Map((snap?.panesList ?? panes()).map((p) => [p.pane, p]));
  const labels = snap?.labels ?? new Map((snap?.termsList ?? terminals()).map((k) => [k.address, k.labels ?? {}]));
  const working = new Map((snap?.agentsList ?? agents()).filter((a) => a.status === "working").map((a) => [a.address, a]));
  const started = shared(OPEN) ?? {};
  const cwds = [...working.values()].filter((a) => !started[a.address]).map((a) => byPane.get(a.pane)?.cwd).filter(Boolean);
  const names = new Map(await Promise.all(cwds.map(async (cwd) => [cwd, await projectOf(cwd)])));
  const prevOpen = shared(OPEN) ?? {}, open = { ...prevOpen };
  const now = Math.round(Date.now() / 1000), last = shared(TICK), slept = Number.isFinite(last) && now - last > SLEEP_GAP_S;
  const closed = [];
  if (slept) {
    for (const [address, entry] of Object.entries(open)) {
      closed.push({ ...entry, end: Math.max(entry.start, last) });
      if (working.has(address)) open[address] = { ...entry, start: now };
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
      account: l["agent.account"] || accountOfApp(a.app),
    };
  }
  const changed = closed.length > 0 || Object.keys(open).length !== Object.keys(prevOpen).length;
  if (changed || (Object.keys(open).length && !(now - last < TICK_EVERY))) setShared(TICK, now);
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
  const now = Date.now() / 1000, last = shared(TICK), cap = Number.isFinite(last) && now - last > SLEEP_GAP_S ? last : now;
  const rows = Object.values(shared(OPEN) ?? {}).map((e) => ({ ...e, end: Math.max(e.start, cap) }));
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

