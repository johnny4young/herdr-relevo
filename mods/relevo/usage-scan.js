// Reads token usage from Claude's and Codex's transcripts into a saved state, a range of bytes at a time, so
// the first read of months of files spreads over many short commands and later reads only take what was added.
import { agents, appHome, exec, home, panes, readTextFile, writeTextFile, setShared, terminals, shared, window } from "herdr";
import { allAccounts, providerFor } from "./accounts.js";
import { PROVIDERS, providerOf, providerOfApp } from "./lib/providers.js";
import { desktopActivity } from "./lib/desktop.js";
import { matchAgyTerminal } from "./lib/agy.js";
import { detectStall } from "./lib/pulse.js";
import { AGY_SESSIONS } from "./agy-watch.js";
import { readTerminalRows } from "./terminal-io.js";
import {
  AWK, AGY_AWK, AGY_SCAN, CLAUDE_SCAN, CODEX_SCAN, CONTEXT_SCAN, LIST, addAgy, addClaude, addCodex, contextOf, cutDay, emptyState, parseList,
  parseScan, plan, projectFromPath, prune, reportOf, runFolders, SeenIds,
} from "./lib/usage-scan.js";

const DIR = ".local/state/relevo/usage";
export const REPORT = `${DIR}/report.json`;
// { updated, done, total }: when the report was written, and how far a read in progress is.
export const USAGE = "relevo.usage";
export const USAGE_OPEN = "relevo.usage.open";
export const AGENT_CONTEXT = "relevo.agentContext";
const SAVE_EVERY = 5;
const PROGRESS_EVERY = 1000;
const STUCK_MS = 15 * 60e3;
// Herdr writes a file of at most 1 MiB: the files' read offsets go in this many parts, and each day's ids in its own file.
const PARTS = 8;
const partOf = (path) => {
  let h = 0;
  for (let i = 0; i < path.length; i += 1) h = (h * 31 + path.charCodeAt(i)) | 0;
  return Math.abs(h) % PARTS;
};

// writeTextFile only replaces what it was given, so each file remembers what it last read or wrote.
class Saved {
  constructor(path) {
    this.path = path;
    this.text = null;
  }

  // readTextFile starts no program but stops at 1 MiB; a character takes at most 3 bytes per unit of length, so a
  // text this short came whole. cat reads the rest.
  async read() {
    const fast = await readTextFile(this.path).catch(() => null);
    if (typeof fast === "string" && fast.length * 3 < 1024 * 1024) {
      this.text = fast;
      return this.text;
    }
    const r = await exec("cat", [this.path]).catch(() => null);
    this.text = r?.code === 0 ? r.stdout : null;
    return this.text;
  }

  async write(text) {
    if (text === this.text) return;
    try {
      await writeTextFile(this.path, text, this.text);
    } catch {
      await this.read();
      await writeTextFile(this.path, text, this.text);
    }
    this.text = text;
  }
}

const basename = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop() || "unknown";

export class UsageScanner {
  async load() {
    const dir = this.dir = `${home()}/${DIR}`;
    await exec("mkdir", ["-p", dir]);
    this.files = { state: new Saved(`${dir}/state.json`), report: new Saved(`${home()}/${REPORT}`) };
    this.parts = Array.from({ length: PARTS }, (_, i) => new Saved(`${dir}/files-${i}.json`));
    this.days = new Map();
    try {
      // An older save kept the offsets in state.json and every day's ids in seen.json; both still load.
      const [rawState, partTexts, names] = await Promise.all([
        this.files.state.read(),
        Promise.all(this.parts.map((part) => part.read())),
        exec("sh", ["-c", 'cd "$1" && for f in seen-*.json; do [ -f "$f" ] && printf "%s\\n" "$f"; done', "sh", dir]).catch(() => null),
      ]);
      this.state = { ...emptyState(), ...JSON.parse(rawState ?? "{}"), seen: {} };
      for (const rawPart of partTexts) Object.assign(this.state.files, JSON.parse(rawPart ?? "{}"));
      const seenNames = (names?.stdout ?? "").split("\n").filter(Boolean);
      const seenEntries = await Promise.all(seenNames.map(async (name) => {
        const saved = new Saved(`${dir}/${name}`);
        return [name.slice(5, 15), saved, await saved.read() ?? ""];
      }));
      for (const [day, saved, content] of seenEntries) {
        this.days.set(day, saved);
        this.state.seen[day] = content;
      }
      if (!this.days.size) {
        const old = await new Saved(`${dir}/seen.json`).read();
        if (old) { this.state.seen = JSON.parse(old); this.legacy = true; }
      }
    } catch {
      // A broken save starts over; the ids it held go with it.
      this.state = emptyState();
    }
    await this.files.report.read();
    this.seen = new SeenIds(this.state);
  }

  project(cwd) {
    return projectFromPath(cwd) ?? this.state.projects[cwd] ?? basename(cwd);
  }

  // A folder outside the known worktree layouts asks git once which repo it belongs to.
  async resolve(files) {
    const cwds = new Set(files.flatMap((f) => f.msgs.map((m) => m.cwd)).concat(files.map((f) => f.cwd)));
    for (const cwd of cwds) {
      if (!cwd || projectFromPath(cwd) || cwd in this.state.projects) continue;
      const r = await exec("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => null);
      const common = r?.code === 0 ? r.stdout.trim().replace(/\/+$/, "") : "";
      this.state.projects[cwd] = common.endsWith("/.git") ? basename(common.slice(0, -5)) : basename(cwd);
    }
  }

  async kindOf(path) {
    if (!path.includes("/subagents/")) return "main";
    const known = this.state.files[path]?.kind;
    if (known) return known;
    try {
      return `sub:${JSON.parse(await readTextFile(path.replace(/\.jsonl$/, ".meta.json")) ?? "{}").agentType ?? "unknown"}`;
    } catch {
      return "sub:unknown";
    }
  }

  // `complete`: false when a listing failed, so the files it missed are not taken for deleted.
  async list() {
    const listed = new Map();
    let complete = true;
    const add = async (account, dirs, filter = null) => {
      const r = await exec("sh", ["-c", LIST, "sh", ...dirs]).catch(() => null);
      if (r?.code !== 0) complete = false;
      for (const [path, size] of parseList(r?.stdout ?? "")) {
        if (!filter || filter(path)) listed.set(path, { size, account });
      }
    };
    // Antigravity's transcripts are read only once its account was found on this machine.
    const agyOnly = (p) => p.endsWith("/transcript.jsonl");
    for (const a of allAccounts()) {
      const p = providerOf(a), dirs = p.usageDirs(a, home());
      if (dirs.length) await add(a.key, dirs, p === PROVIDERS.agy ? agyOnly : null);
    }
    return { listed, complete };
  }

  async scan() {
    // A reload can strand a scan whose awaits never settle; past STUCK_MS the next one takes over.
    if (this.busy && Date.now() - this.busySince < STUCK_MS) return;
    const run = this.scanRun = (this.scanRun ?? 0) + 1;
    this.busy = true;
    this.busySince = Date.now();
    try {
      if (!this.state) await this.load();
      const cut = cutDay(), { listed, complete } = await this.list(), account = new Map();
      const changed = [];
      for (const [path, { size, account: key }] of listed) {
        const f = this.state.files[path];
        if (f?.size === size) continue;
        // A file that shrank was rewritten: read it again, and the ids keep its messages from counting twice.
        const from = f && f.size < size ? f.size : 0;
        account.set(path, key);
        const kind = key === "agy" || providerFor(key) === PROVIDERS.agy ? "agy" : providerFor(key) === PROVIDERS.codex ? "codex" : "claude";
        changed.push({ path, size, from, prev: from ? f.prev ?? "" : "", kind });
      }
      const batches = [
        ...plan(changed.filter((c) => c.kind === "claude")).map((b) => ["claude", b]),
        ...plan(changed.filter((c) => c.kind === "codex")).map((b) => ["codex", b]),
        ...plan(changed.filter((c) => c.kind === "agy")).map((b) => ["agy", b]),
      ];
      const failed = new Set();
      for (const [i, [kind, batch]] of batches.entries()) {
        if (run !== this.scanRun) return;
        const ranges = batch.filter((r) => !failed.has(r.path));
        if (!ranges.length) continue;
        const specs = ranges.map((r) => (kind === "claude" ? `${r.path}|${r.start}|${r.end}|${r.prev}` : `${r.path}|${r.start}|${r.end}`));
        const cmd = kind === "codex" ? CODEX_SCAN : kind === "agy" ? AGY_SCAN : CLAUDE_SCAN;
        const extra = kind === "codex" ? [] : kind === "agy" ? [AGY_AWK] : [AWK];
        const r = await exec("sh", ["-c", cmd, "sh", ...extra, ...specs])
          .catch(() => null);
        const files = parseScan(r?.stdout ?? "");
        // A range that didn't come back is read again next time, and so are the file's later ones.
        const back = new Set(files.map((f) => f.path));
        for (const x of ranges) if (!back.has(x.path)) failed.add(x.path);
        await this.resolve(files);
        for (const file of files) {
          if (kind === "codex") {
            addCodex(this.state, file, { project: (cwd) => this.project(cwd), cut });
            continue;
          }
          if (kind === "agy") {
            addAgy(this.state, this.seen, file, { account: account.get(file.path) ?? "agy", project: (cwd) => this.project(cwd), cut });
            continue;
          }
          const k = await this.kindOf(file.path);
          addClaude(this.state, this.seen, file, { account: account.get(file.path), kind: k, project: (cwd) => this.project(cwd), cut });
          this.state.files[file.path].kind = k;
        }
        // Publish intermediate scan progress only while UsageDialog is open to avoid app-wide redraw storms.
        if (shared(USAGE_OPEN) === true && (Date.now() - (this.progressAt ?? 0) >= PROGRESS_EVERY || i + 1 === batches.length)) {
          this.progressAt = Date.now();
          setShared(USAGE, { ...(shared(USAGE) ?? {}), done: i + 1, total: batches.length });
        }
        if ((i + 1) % SAVE_EVERY === 0) await this.save();
      }
      // Nothing read and nothing aged out: the saved report is still right, and a write would redraw every mod.
      if (run !== this.scanRun) return;
      if (prune(this.state, cut, complete ? new Set(listed.keys()) : null) || batches.length || !this.files.report.text || this.legacy) await this.save(true);
    } finally {
      if (run === this.scanRun) {
        this.seen?.forget();
        this.busy = false;
      }
    }
  }

  // Run folders still on disk or still in the run queue: the others would only weigh on the report.
  async keptRuns() {
    const folders = runFolders(this.state), keep = new Set();
    if (!folders.length) return keep;
    const there = await exec("sh", ["-c", 'for d; do [ ! -d "$d" ] || printf "%s\\n" "$d"; done', "sh", ...folders]).catch(() => null);
    for (const folder of (there?.stdout ?? "").split("\n")) if (folder) keep.add(folder);
    try {
      const queue = await exec("cat", [`${appHome()}/relevo-workflow/state.json`]);
      for (const task of JSON.parse(queue.stdout).tasks) if (task.worktree?.path) keep.add(task.worktree.path);
    } catch {
      // no queue yet
    }
    return keep;
  }

  // The offsets and ids go first and state.json last, so an older save is only dropped once its parts are written.
  // A failed save says so in Tokens instead of failing every scan in silence.
  async save(finished = false) {
    const { seen, files, ...rest } = this.state, now = Math.round(Date.now() / 1000);
    try {
      const parts = Array.from({ length: PARTS }, () => ({}));
      for (const [path, file] of Object.entries(files)) parts[partOf(path)][path] = file;
      await Promise.all(parts.map((part, i) => this.parts[i].write(JSON.stringify(part))));
      await Promise.all(Object.entries(seen).map(([day, ids]) => {
        if (!this.days.has(day)) this.days.set(day, new Saved(`${this.dir}/seen-${day}.json`));
        return this.days.get(day).write(ids);
      }));
      const gone = [...this.days.keys()].filter((day) => !(day in seen));
      if (gone.length || this.legacy) {
        await exec("rm", ["-f", ...gone.map((day) => this.days.get(day).path), ...(this.legacy ? [`${this.dir}/seen.json`] : [])]);
        for (const day of gone) this.days.delete(day);
        this.legacy = false;
      }
      await this.files.state.write(JSON.stringify(rest));
      if (finished || shared(USAGE_OPEN) === true || !this.files.report.text) {
        await this.files.report.write(JSON.stringify(reportOf(this.state, now, await this.keptRuns())));
      }
    } catch (e) {
      setShared(USAGE, { ...(shared(USAGE) ?? {}), done: 0, total: 0, error: `Token usage could not be saved: ${e?.message ?? e}` });
      return;
    }
    setShared(USAGE, finished ? { updated: now } : { ...(shared(USAGE) ?? {}), updated: now, error: null });
  }
}

export async function readReport() {
  const path = `${home()}/${REPORT}`;
  try {
    return JSON.parse((await new Saved(path).read()) || (await readTextFile(path)) || "null");
  } catch {
    return null;
  }
}

// Each live agent's model, context, live tool activity, silent stall state and cache life, for the agents list.
export class ContextWatch {
  constructor() {
    // address -> "path|turn" when last read
    this.read = new Map();
    // address -> stall tracking state from detectStall()
    this.stalls = new Map();
  }

  async tick() {
    if (this.busy || window()?.active === false) return;
    this.busy = true;
    try {
      await this.publish();
    } finally {
      this.busy = false;
    }
  }

  async publish() {
    const allTerms = terminals().filter((k) => k.state === "live");
    const live = allTerms.filter((k) => k.labels?.["agent.transcript"]);
    const agyLive = allTerms.filter((k) => !k.labels?.["agent.transcript"] && providerOfApp(k.agent)?.key === "agy");
    const agentList = agents();
    const statusByAddr = new Map(agentList.map((a) => [a.address, a.status]));
    const working = new Set(agentList.filter((a) => a.status === "working").map((a) => a.address));
    const sign = (k) => `${k.labels["agent.transcript"]}|${k.turn ?? ""}`;
    const stale = live.filter((k) => working.has(k.address) || this.read.get(k.address) !== sign(k));
    const before = shared(AGENT_CONTEXT) ?? {}, next = {};
    for (const k of live) if (before[k.address] && !stale.includes(k)) next[k.address] = before[k.address];
    if (stale.length) {
      const paths = [...new Set(stale.map((k) => k.labels["agent.transcript"]))];
      const r = await exec("sh", ["-c", CONTEXT_SCAN, "sh", AWK, ...paths]).catch(() => null);
      if (!r) return;
      const found = new Map(parseScan(r.stdout).map((f) => [f.path, contextOf(f)]));
      // Extract live tool verb for working Claude terminals from the tail of their transcript.
      const doingByPath = new Map();
      const workingPaths = [...new Set(stale.filter((k) => working.has(k.address)).map((k) => k.labels["agent.transcript"]))];
      await Promise.all(workingPaths.map(async (p) => {
        const tail = await exec("tail", ["-c", "65536", "--", p]).catch(() => null);
        if (tail?.stdout) {
          const act = desktopActivity(tail.stdout);
          if (act.doing) doingByPath.set(p, act.doing);
        }
      }));
      for (const k of stale) {
        const p = k.labels["agent.transcript"];
        const c = found.get(p);
        if (c) {
          const doing = working.has(k.address) ? (doingByPath.get(p) ?? null) : null;
          next[k.address] = { ...c, ...(doing ? { doing } : {}) };
        }
        this.read.set(k.address, sign(k));
      }
    }
    // Match live Herdr Antigravity terminals against scanned brain transcripts.
    const agySessions = shared(AGY_SESSIONS) ?? [];
    if (agyLive.length && agySessions.length) {
      const paneCwd = new Map(panes().map((p) => [p.terminal, p.cwd]));
      for (const k of agyLive) {
        const match = matchAgyTerminal(agySessions, k, paneCwd.get(k.address) ?? k.cwd);
        if (!match) continue;
        next[k.address] = {
          id: match.id, model: match.model || "antigravity", at: match.at, context: match.context,
          maxWindow: match.maxWindow, ttl: match.ttl, provider: "agy",
          ...(working.has(k.address) && match.doing ? { doing: match.doing } : {}),
          ...(match.question ? { question: match.question } : {}),
        };
      }
    }
    // Track silent stalls on working agents via terminal screen fingerprint + transcript timestamp.
    const nowMs = Date.now();
    const liveAddrs = new Set(allTerms.map((k) => k.address));
    for (const addr of this.stalls.keys()) if (!liveAddrs.has(addr)) this.stalls.delete(addr);
    for (const addr of this.read.keys()) if (!live.some((k) => k.address === addr)) this.read.delete(addr);
    await Promise.all(Object.entries(next).map(async ([addr, ctx]) => {
      const status = statusByAddr.get(addr) ?? "idle";
      if (status !== "working") {
        this.stalls.delete(addr);
        delete ctx.stalled;
        delete ctx.quietMs;
        return;
      }
      const rows = readTerminalRows(addr, 12);
      const screen = rows ? rows.join("\n") : "";
      const st = detectStall(this.stalls.get(addr), { screen, at: ctx.at, status, nowMs });
      this.stalls.set(addr, st);
      if (st.stalled) {
        ctx.stalled = true;
        ctx.quietMs = st.quietMs;
      } else {
        delete ctx.stalled;
        delete ctx.quietMs;
      }
    }));
    const value = Object.keys(next).length ? next : null;
    const prev = shared(AGENT_CONTEXT) ?? null;
    const displaySig = (map) => !map ? null : Object.fromEntries(Object.entries(map).map(([k, v]) => [
      k, [v.model, Math.round((v.context ?? 0) / 1000), v.ttl, Math.floor((v.at ?? 0) / 60), v.doing ?? null, Boolean(v.stalled), v.question ?? null],
    ]));
    if (JSON.stringify(displaySig(value)) !== JSON.stringify(displaySig(prev))) setShared(AGENT_CONTEXT, value);
  }
}
