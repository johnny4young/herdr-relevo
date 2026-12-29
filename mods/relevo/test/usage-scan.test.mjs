// The shell's extraction runs for real on fixture transcripts, then the pure functions add it up.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import {
  AWK, AGY_AWK, AGY_SCAN, CLAUDE_SCAN, CODEX_SCAN, CONTEXT_SCAN, addAgy, addClaude, addCodex, contextOf, cutDay, emptyState, parseList, parseScan,
  plan, prune, reportOf, SeenIds, upgrade,
} from "../lib/usage-scan.js";
import { PROVIDERS } from "../lib/providers.js";

const { UsageScanner, AGENT_CONTEXT, ContextWatch } = await import("../usage-scan.js");

const sh = (script, ...args) => execFileSync("sh", ["-c", script, "sh", ...args]).toString();
const stamp = (hoursAgo = 0) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
const CUT = cutDay();

// Field order as Claude writes it: the message first, its usage at the message's end, the line's own after.
function line(n, ts, { write = 100, output = 10, entrypoint = "cli", cwd = "/w/.herdr/worktrees/app/fix", sid = "s1", text = "hi", h1 = write, m5 = 0 } = {}) {
  return `${JSON.stringify({
    parentUuid: "p", isSidechain: false,
    message: {
      model: "claude-x", id: `msg_${String(n).padStart(14, "0")}`, type: "message", role: "assistant",
      content: [{ type: "text", text }],
      usage: { input_tokens: 1, cache_creation_input_tokens: write, cache_read_input_tokens: 5, output_tokens: output,
        cache_creation: { ephemeral_1h_input_tokens: h1, ephemeral_5m_input_tokens: m5 }, iterations: [{ input_tokens: 99 }] },
    },
    requestId: `req_${n}`, type: "assistant", uuid: "u", timestamp: ts, entrypoint, cwd, sessionId: sid,
  })}\n`;
}

let dir;
beforeEach(() => {
  resetFake();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), "relevo-usage-"));
});

function read(path, start = 0, end = readFileSync(path).length, prev = "") {
  return parseScan(sh(CLAUDE_SCAN, AWK, `${path}|${start}|${end}|${prev}`));
}

function add(files, state = emptyState(), seen = new SeenIds(state), kind = "main") {
  for (const f of files) addClaude(state, seen, f, { account: "personal", kind, project: (cwd) => cwd.split("/").pop(), cut: CUT });
  return { state, seen, rows: reportOf(state, 0).rows };
}

const sum = (rows, field) => rows.reduce((n, r) => n + r[field], 0);

test("the shell reads each message's tokens, time and place", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, line(1, stamp(), { write: 300, output: 20, h1: 0, m5: 300 }));
  const [file] = read(f);
  assert.deepEqual({ ...file.msgs[0], ts: undefined }, {
    id: "msg_00000000000001", ts: undefined, model: "claude-x", entrypoint: "cli", input: 1, write: 300, read: 5, output: 20,
    h1: 0, m5: 300, sid: "s1", cwd: "/w/.herdr/worktrees/app/fix",
  });
});

test("words inside a message never pass for its fields", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, line(1, stamp(), { text: '"usage":{"input_tokens":777,"cwd":"/elsewhere","id":"msg_fake"' }));
  const m = read(f)[0].msgs[0];
  assert.deepEqual([m.input, m.cwd, m.id], [1, "/w/.herdr/worktrees/app/fix", "msg_00000000000001"]);
});

test("a message written in several lines counts once", () => {
  const f = join(dir, "a.jsonl"), ts = stamp();
  writeFileSync(f, line(1, ts) + line(1, ts) + line(2, ts));
  assert.equal(sum(add(read(f)).rows, "write"), 200);
});

test("the same message in two transcripts counts once", () => {
  const a = join(dir, "a.jsonl"), b = join(dir, "b.jsonl"), ts = stamp();
  writeFileSync(a, line(1, ts));
  writeFileSync(b, line(1, ts) + line(2, ts));
  assert.equal(sum(add([...read(a), ...read(b)]).rows, "write"), 200);
});

test("a second read takes only what was added", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, line(1, stamp()));
  const first = add(read(f));
  const size = first.state.files[f].size;
  appendFileSync(f, line(2, stamp()));
  const again = add(read(f, size, readFileSync(f).length, first.state.files[f].prev), first.state, first.seen);
  assert.equal(sum(again.rows, "write"), 200);
});

test("a line cut by a range's end is left for the next range", () => {
  const f = join(dir, "a.jsonl"), whole = line(1, stamp());
  writeFileSync(f, whole);
  assert.equal(read(f, 0, 200)[0].msgs.filter((m) => m.ts).length, 0);
});

test("big files go in overlapping ranges, and the overlap counts once", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, Array.from({ length: 40 }, (_, i) => line(i + 1, stamp())).join(""));
  const size = readFileSync(f).length;
  const batches = plan([{ path: f, from: 0, size, prev: "" }], 3000, 1000);
  assert.ok(batches.length > 3);
  const files = batches.flat().flatMap((r) => read(f, r.start, r.end, r.prev));
  assert.equal(sum(add(files).rows, "write"), 4000);
});

test("ranges batch together up to the chunk", () => {
  const batches = plan([{ path: "a", from: 0, size: 40, prev: "" }, { path: "b", from: 10, size: 30, prev: "x" }], 100, 10);
  assert.deepEqual(batches.map((b) => b.map((r) => [r.path, r.start, r.end, r.prev])), [[["a", 0, 40, ""], ["b", 10, 30, "x"]]]);
});

test("each entrypoint has its surface, and an automatic session stays out of the sessions", () => {
  const f = join(dir, "a.jsonl"), ts = stamp();
  writeFileSync(f, line(1, ts, { entrypoint: "claude-desktop" }) + line(2, ts) + line(3, ts, { entrypoint: "sdk-py", sid: "auto" }));
  const { rows, state } = add(read(f));
  assert.deepEqual(rows.map((r) => [r.surface, r.kind]).sort(), [["automatic", "automatic"], ["desktop", "main"], ["terminal", "main"]]);
  assert.deepEqual(Object.keys(state.sessions), ["s1"]);
});

test("a big write after a long pause counts as caching the conversation again", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, line(1, stamp(3), { write: 500 }) + line(2, stamp(), { write: 50000 }) + line(3, stamp(), { write: 60000 }));
  const { rows } = add(read(f));
  assert.deepEqual([sum(rows, "pause_write"), sum(rows, "pauses")], [50000, 1]);
});

test("a subagent's messages count under its type, never as a pause", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, line(1, stamp(3)) + line(2, stamp(), { write: 90000 }));
  const { rows } = add(read(f), emptyState(), new Set(), "sub:general-purpose");
  assert.deepEqual([rows[0].kind, sum(rows, "pauses")], ["sub:general-purpose", 0]);
});

test("a session takes its title", () => {
  const f = join(dir, "a.jsonl");
  writeFileSync(f, `${JSON.stringify({ type: "ai-title", aiTitle: 'Fix "login"', sessionId: "s1" })}\n${line(1, stamp())}`);
  assert.equal(add(read(f)).state.sessions.s1.title, 'Fix "login"');
});

test("days past the window, gone files and old sessions are dropped", () => {
  const state = emptyState();
  state.rows[`2000-01-01\tp\tterminal\tapp\tmain\tm`] = [1, 1, 1, 1, 1, 0, 0];
  state.files["/gone.jsonl"] = { size: 1 };
  state.sessions.old = { last: "2000-01-01T00:00:00Z" };
  state.seen["2000-01-01"] = "x";
  prune(state, CUT, new Set());
  assert.deepEqual([state.rows, state.files, state.sessions, state.seen], [{}, {}, {}, {}]);
});

test("an id counts once on its day, and the saved list answers after the sets are dropped", () => {
  const state = { seen: { "2026-11-01": "a b" } }, seen = new SeenIds(state);
  assert.deepEqual([seen.add("2026-11-01", "a"), seen.add("2026-11-01", "c"), seen.add("2026-11-01", "c"), seen.add("2026-11-02", "d")], [false, true, false, true]);
  assert.deepEqual(state.seen, { "2026-11-01": "a b c", "2026-11-02": "d" });
  seen.forget();
  assert.equal(seen.days.size, 0);
  assert.deepEqual([seen.add("2026-11-01", "c"), seen.add("2026-11-02", "e")], [false, true]);
});

test("wc's list keeps sizes and drops its totals", () => {
  assert.deepEqual([...parseList("  12 /a b.jsonl\n 30 /c.jsonl\n 42 total\n")], [["/a b.jsonl", 12], ["/c.jsonl", 30]]);
});

test("Codex counts what each event adds, and an event read again adds nothing", () => {
  const f = join(dir, "c.jsonl");
  const event = (out) => `${JSON.stringify({ timestamp: stamp(), type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: out * 3, cached_input_tokens: out, output_tokens: out } } } })}\n`;
  writeFileSync(f, `${JSON.stringify({ type: "session_meta", payload: { cwd: "/w/.herdr/worktrees/app/x" } })}\n${event(10)}${event(10)}${event(25)}`);
  const state = emptyState(), project = (cwd) => cwd.split("/.herdr/worktrees/")[1].split("/")[0];
  const scan = () => parseScan(sh(CODEX_SCAN, `${f}|0|${readFileSync(f).length}`))[0];
  addCodex(state, scan(), { project, cut: CUT });
  addCodex(state, scan(), { project, cut: CUT });
  assert.deepEqual(reportOf(state, 0).rows.map((r) => [r.surface, r.project, r.output, r.read, r.input]), [["codex", "app", 25, 25, 50]]);
});

test("the newest message gives an agent's context and cache life", () => {
  const f = join(dir, "t.jsonl");
  writeFileSync(f, line(1, stamp(1)) + line(2, stamp(), { write: 1000, h1: 0, m5: 1000 }) + '{"type":"user"}\n');
  assert.deepEqual({ ...contextOf(parseScan(sh(CONTEXT_SCAN, AWK, f))[0]), at: 0 }, { model: "claude-x", at: 0, context: 1006, ttl: 300 });
});

// The scanner on the fake app, its commands run for real against a fixture home.
function realHome() {
  const home = join(dir, "home"), projects = join(home, ".claude", "projects", "p");
  mkdirSync(projects, { recursive: true });
  fake.exec = (cmd, args) => {
    const real = cmd === "nice" ? args.slice(2) : [cmd, ...args];
    try {
      return { code: 0, stdout: execFileSync(real[0], real.slice(1).map((a) => a.replaceAll("/home/test", home))).toString() };
    } catch (e) {
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "" };
    }
  };
  fake.read = (path) => {
    try {
      return readFileSync(path.replace("/home/test", home), "utf8");
    } catch {
      return null;
    }
  };
  fake.write = (path, body) => writeFileSync(path.replace("/home/test", home), body);
  return { home, projects };
}

test("the scanner reads, saves, and on the next read takes only what was added", async () => {
  const { projects } = realHome();
  const f = join(projects, "a.jsonl");
  writeFileSync(f, line(1, stamp()));
  await new UsageScanner().scan();
  appendFileSync(f, line(2, stamp()));
  const scanner = new UsageScanner();
  await scanner.scan();
  await scanner.scan();
  const report = JSON.parse(fake.read("/home/test/.local/state/relevo/usage/report.json"));
  assert.equal(sum(report.rows, "write"), 200);
  assert.ok(fake.stored["relevo.usage"].updated > 0);
});

test("each live agent's context is published from its transcript", async () => {
  const { projects } = realHome();
  const f = join(projects, "a.jsonl");
  writeFileSync(f, line(1, stamp(), { write: 10 }));
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { "agent.transcript": f } }];
  const watch = new ContextWatch();
  await watch.tick();
  assert.equal(fake.stored[AGENT_CONTEXT].t1.context, 16);
});

test("a resting agent's transcript is read again only after a turn, and nothing behind other apps", async () => {
  const { projects } = realHome();
  const f = join(projects, "a.jsonl");
  writeFileSync(f, line(1, stamp(), { write: 10 }));
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { "agent.transcript": f } }];
  fake.agents = [{ address: "t1", status: "idle" }];
  const watch = new ContextWatch(), reads = () => fake.execs.filter((l) => l.startsWith("sh -c") && l.includes(f)).length;
  await watch.tick();
  await watch.tick();
  assert.equal(reads(), 1);
  fake.terminals[0].turn = 2;
  await watch.tick();
  assert.equal(reads(), 2);
  fake.agents[0].status = "working";
  fake.window = { active: false };
  await watch.tick();
  assert.equal(reads(), 2);
  fake.window = { active: true };
  await watch.tick();
  assert.equal(reads(), 3);
  assert.equal(fake.stored[AGENT_CONTEXT].t1.context, 16);
});

test("a token read that found nothing new writes no report and redraws nothing", async () => {
  const { projects } = realHome();
  writeFileSync(join(projects, "a.jsonl"), line(1, stamp()));
  const scanner = new UsageScanner();
  await scanner.scan();
  const written = fake.stored["relevo.usage"].updated;
  const writes = [];
  const realWrite = fake.write;
  fake.write = (path, body) => {
    writes.push(path);
    return realWrite(path, body);
  };
  await scanner.scan();
  assert.deepEqual(writes, []);
  assert.equal(fake.stored["relevo.usage"].updated, written);
});

test("the report lists run sessions only for worktrees still on disk or still in the run queue", async () => {
  const { home, projects } = realHome();
  const folder = (slug) => join(dir, ".herdr", "worktrees", "app", slug), [there, queued, gone] = ["there-0a1b2c", "queued-0a1b2c", "gone-0a1b2c"].map(folder);
  mkdirSync(there, { recursive: true });
  mkdirSync(join(home, ".config", "herdr-app", "relevo-workflow"), { recursive: true });
  writeFileSync(join(home, ".config", "herdr-app", "relevo-workflow", "state.json"), JSON.stringify({ tasks: [{ worktree: { path: queued, removed: true } }, {}] }));
  writeFileSync(join(projects, "a.jsonl"), [there, queued, gone].map((cwd, i) => line(i + 1, stamp(), { cwd, sid: `s${i}` })).join(""));
  await new UsageScanner().scan();
  const report = JSON.parse(fake.read("/home/test/.local/state/relevo/usage/report.json"));
  assert.deepEqual(report.runs.map((s) => s.folder).sort(), [queued, there].sort());
  assert.deepEqual(report.runs[0].spans[0].slice(1), [106, 10]);
});

// Herdr writes at most 1 MiB per file.
const MIB = 1024 * 1024;
const usageDir = (home) => join(home, ".local", "state", "relevo", "usage");
const scans = () => fake.execs.filter((l) => l.startsWith("sh -c") && l.includes("dd if=")).length;

test("a save keeps every file under 1 MiB, and a save in the older two-file layout carries over", async () => {
  const { home, projects } = realHome();
  const f = join(projects, "a.jsonl"), out = usageDir(home);
  writeFileSync(f, line(1, stamp()));
  await new UsageScanner().scan();
  // Turn that save into the older layout: offsets inside state.json, every day's ids in seen.json.
  const parts = readdirSync(out).filter((n) => n.startsWith("files-")), days = readdirSync(out).filter((n) => n.startsWith("seen-"));
  const files = Object.assign({}, ...parts.map((n) => JSON.parse(readFileSync(join(out, n), "utf8"))));
  const seen = Object.fromEntries(days.map((n) => [n.slice(5, 15), readFileSync(join(out, n), "utf8")]));
  writeFileSync(join(out, "state.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(out, "state.json"), "utf8")), files }));
  writeFileSync(join(out, "seen.json"), JSON.stringify(seen));
  for (const n of [...parts, ...days]) rmSync(join(out, n));
  const day = Object.keys(seen)[0];
  const realWrite = fake.write;
  fake.write = (path, body, expected) => {
    if (Buffer.byteLength(body) > MIB) throw Error("over 1 MiB");
    return realWrite(path, body, expected);
  };
  appendFileSync(f, line(2, stamp()));
  await new UsageScanner().scan();
  const read = (name) => { try { return readFileSync(join(out, name), "utf8"); } catch { return null; } };
  assert.equal(read("seen.json"), null, "the older ids file goes once its days are saved");
  assert.equal(read(`seen-${day}.json`).split(" ").length, 2);
  assert.equal(JSON.parse(read("state.json")).files, undefined);
  const offsets = Object.assign({}, ...Array.from({ length: 8 }, (_, i) => JSON.parse(read(`files-${i}.json`) ?? "{}")));
  assert.equal(offsets[f].size, readFileSync(f).length);
  const before = scans();
  await new UsageScanner().scan();
  assert.equal(scans(), before, "a new scanner starts from the saved offsets");
  assert.equal(sum(JSON.parse(read("report.json")).rows, "write"), 200, "the message seen before is not counted twice");
});

test("a saved file that readTextFile may have cut at 1 MiB is read whole", async () => {
  const { home, projects } = realHome();
  writeFileSync(join(projects, "a.jsonl"), line(1, stamp()));
  await new UsageScanner().scan();
  const f = join(usageDir(home), readdirSync(usageDir(home)).find((n) => n.startsWith("seen-"))), ids = readFileSync(f, "utf8");
  writeFileSync(f, `${"x ".repeat(MIB / 2)}${ids}`);
  const whole = fake.read;
  fake.read = (path) => whole(path)?.slice(0, MIB) ?? null;
  const run = fake.exec;
  fake.exec = (cmd, args) => (cmd === "cat" ? { code: 0, stdout: whole(args[0]) } : run(cmd, args));
  const scanner = new UsageScanner();
  await scanner.load();
  assert.ok(Object.values(scanner.state.seen)[0].endsWith(ids));
});

test("between reads the scanner keeps only the saved lists, and a copied message still counts once", async () => {
  const { projects } = realHome();
  writeFileSync(join(projects, "a.jsonl"), line(1, stamp()));
  const scanner = new UsageScanner();
  await scanner.scan();
  assert.equal(scanner.seen.days.size, 0);
  // A resumed session copies the earlier message into its own transcript.
  writeFileSync(join(projects, "b.jsonl"), line(1, stamp()) + line(2, stamp()));
  await scanner.scan();
  assert.equal(scanner.seen.days.size, 0);
  assert.equal(sum(JSON.parse(fake.read("/home/test/.local/state/relevo/usage/report.json")).rows, "write"), 200);
});

test("a save that fails says so in Tokens", async () => {
  const { projects } = realHome();
  writeFileSync(join(projects, "a.jsonl"), line(1, stamp()));
  fake.write = () => { throw Error("over 1 MiB"); };
  await new UsageScanner().scan();
  assert.match(fake.stored["relevo.usage"].error, /could not be saved: over 1 MiB/);
});

test("a listing that fails keeps that account's offsets instead of reading it all again", async () => {
  const { projects } = realHome();
  writeFileSync(join(projects, "a.jsonl"), line(1, stamp()));
  const scanner = new UsageScanner();
  await scanner.scan();
  const real = fake.exec;
  fake.exec = (cmd, args) => (cmd === "sh" && args[1]?.includes("wc -c") ? { code: 1, stdout: "" } : real(cmd, args));
  await scanner.scan();
  fake.exec = real;
  const before = scans();
  await scanner.scan();
  assert.equal(scans(), before);
});

test("Codex sessions do not double-count when archived, unarchived, or forked", () => {
  const ts1 = stamp(2), ts2 = stamp(1);
  const codexMeta = (id, cwd, extra = {}) => `${JSON.stringify({ timestamp: ts1, type: "session_meta", payload: { id, cwd, ...extra } })}\n`;
  const codexTok = (ts, total, last = null) => `${JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: total, ...(last ? { last_token_usage: last } : {}) } },
  })}\n`;

  const sessDir = join(dir, "sessions"), archDir = join(dir, "archived_sessions");
  mkdirSync(sessDir, { recursive: true });
  mkdirSync(archDir, { recursive: true });

  const f1 = join(sessDir, "rollout-s1.jsonl");
  writeFileSync(f1, codexMeta("sid-1", "/w/app") + codexTok(ts1, { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 400 }, { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 400 }));

  const scanCodex = (filePath) => parseScan(sh(CODEX_SCAN, `${filePath}|0|${readFileSync(filePath).length}`))[0];
  const state = emptyState();
  const opts = { project: () => "app", cut: CUT };

  addCodex(state, scanCodex(f1), opts);
  assert.equal(sum(reportOf(state, 0).rows, "output"), 400);

  // Move to archived_sessions and prune old path: totals stay unchanged.
  const f1Arch = join(archDir, "rollout-s1.jsonl");
  writeFileSync(f1Arch, readFileSync(f1));
  prune(state, CUT, new Set([f1Arch]));
  addCodex(state, scanCodex(f1Arch), opts);
  assert.equal(sum(reportOf(state, 0).rows, "output"), 400, "archiving does not double-count");

  // Unarchive back to sessions and append a new turn: only the new turn counts.
  appendFileSync(f1, codexTok(ts2, { input_tokens: 1500, cached_input_tokens: 300, output_tokens: 650 }, { input_tokens: 500, cached_input_tokens: 100, output_tokens: 250 }));
  prune(state, CUT, new Set([f1]));
  addCodex(state, scanCodex(f1), opts);
  assert.equal(sum(reportOf(state, 0).rows, "output"), 650, "unarchiving plus one turn adds only the new turn");

  // Forked session starts with inherited total (2500 output) and its own last_token_usage (150 output): only 150 counts.
  const fFork = join(sessDir, "rollout-fork.jsonl");
  writeFileSync(fFork,
    codexMeta("sid-fork", "/w/app", { forked_from_id: "sid-1" })
    + codexTok(ts1, { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 2500 }, { input_tokens: 300, cached_input_tokens: 50, output_tokens: 150 })
    + codexTok(ts2, { input_tokens: 5400, cached_input_tokens: 1100, output_tokens: 2700 }, { input_tokens: 400, cached_input_tokens: 100, output_tokens: 200 }));
  addCodex(state, scanCodex(fFork), opts);
  assert.equal(sum(reportOf(state, 0).rows, "output"), 650 + 150 + 200, "fork counts only its own turns");
});

test("a Codex session resumed after the window adds only its new turn", () => {
  const f = join(dir, "rollout-old.jsonl"), state = emptyState(), opts = { project: () => "app", cut: CUT };
  const turn = (ts, output) => `${JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1, output_tokens: output } } } })}\n`;
  const scan = (start) => parseScan(sh(CODEX_SCAN, `${f}|${start}|${readFileSync(f).length}`))[0];
  // Padded past the 64 KiB block, so the next read cannot see the old total again.
  writeFileSync(f, `${turn(stamp(40 * 24), 400)}${"x".repeat(70_000)}\n`);
  addCodex(state, scan(0), opts);
  prune(state, CUT, new Set([f]));
  const end = readFileSync(f).length;
  appendFileSync(f, turn(stamp(), 450));
  addCodex(state, scan(end), opts);
  assert.equal(sum(reportOf(state, 0).rows, "output"), 50);
});

test("an older saved state reads Codex again and keeps what has no transcript left", async () => {
  const { home, projects } = realHome();
  writeFileSync(join(projects, "a.jsonl"), line(1, stamp(), { write: 100 }));
  const udir = join(home, ".local/state/relevo/usage");
  mkdirSync(udir, { recursive: true });
  const day = stamp(48).slice(0, 10);
  writeFileSync(join(udir, "state.json"), JSON.stringify({
    v: 1, files: {}, projects: {}, sessions: {}, runs: {},
    rows: { [`${day}\tpersonal\tcli\tapp\tmain\tclaude-x`]: [0, 7, 0, 3, 1, 0, 0], [`${day}\tcodex\tcodex\tapp\tmain\tcodex`]: [0, 0, 0, 99999, 1, 0, 0] },
  }));
  await new UsageScanner().scan();
  const report = JSON.parse(fake.read("/home/test/.local/state/relevo/usage/report.json"));
  assert.equal(sum(report.rows, "write"), 107, "a Claude row whose transcript is gone stays");
  assert.equal(sum(report.rows, "output"), 13, "the Codex row is dropped");
  assert.equal(JSON.parse(readFileSync(join(udir, "state.json"), "utf8")).v, 2);
});

test("upgrading a saved state forgets only what Codex left in it", () => {
  const state = { ...emptyState(), v: 1,
    files: { "/h/sessions/rollout-a.jsonl": {}, "/h/projects/t.jsonl": {} }, runs: { "/w\trollout-a": {}, "/w\ts-1": {} } };
  upgrade(state);
  assert.deepEqual([state.v, Object.keys(state.files), Object.keys(state.runs)], [2, ["/h/projects/t.jsonl"], ["/w\ts-1"]]);
});

test("Antigravity CLI usageDirs includes antigravity-cli/brain and addAgy counts CLI transcripts", () => {
  assert.deepEqual(PROVIDERS.agy.usageDirs(null, "/home/u"), [
    "/home/u/.gemini/antigravity/brain",
    "/home/u/.gemini/antigravity-cli/brain",
  ]);
  const convDir = join(dir, ".gemini/antigravity-cli/brain/conv-12345678/.system_generated/logs");
  mkdirSync(convDir, { recursive: true });
  const f = join(convDir, "transcript.jsonl");
  writeFileSync(f, `${JSON.stringify({
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: stamp(),
    model: "gemini-4-neon-high",
    input_tokens: 1200,
    cache_read_tokens: 4000,
    output_tokens: 350,
  })}\n`);
  const parsed = parseScan(sh(AGY_SCAN, AGY_AWK, `${f}|0|${readFileSync(f).length}`));
  const state = emptyState(), seen = new SeenIds(state);
  addAgy(state, seen, parsed[0], { account: "agy", project: () => "app", cut: CUT });
  const rows = reportOf(state, 0).rows;
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].account, rows[0].surface, rows[0].write, rows[0].read, rows[0].output], ["agy", "agy", 1200, 4000, 350]);
});
