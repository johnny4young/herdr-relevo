// Antigravity in Agents, Reviews and past sessions: which conversations count, whose terminal has one, and what each does.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { agyToolWords, matchAgyTerminals, parseAgyHistory, parseAgyTail } from "../lib/agy.js";
import { newAccount } from "../lib/clis.js";

const { AGY_SESSIONS, AgyWatch, openAgySession } = await import("../agy-watch.js");
const { OTHERS, accountOf } = await import("../accounts.js");
const { AgentWatch } = await import("../alerts.js");
const { nextWaiting } = await import("../commands.js");
const { SessionFinder } = await import("../sessions.js");
const { Inbox } = await import("../inbox.js");
const { AGENT_CONTEXT, ContextWatch } = await import("../usage-scan.js");
const { default: Agents } = await import("../../relevo-agents/main.js");

const id = (n) => `${String(n).padStart(8, "0")}-baa5-4535-944e-803e82d86fdf`;
const now = () => Math.floor(Date.now() / 1000);
const step = (type, more, at = now()) => JSON.stringify({ type, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL", created_at: new Date(at * 1000).toISOString(), ...more });
const call = (name, args, at) => step("PLANNER_RESPONSE", { model: "gemini-4-neon-high", input_tokens: 18000, cache_read_tokens: 240000, tool_calls: [{ name, args }] }, at);
const says = (content, at) => step("PLANNER_RESPONSE", { model: "gemini-4-neon-high", content }, at);

let root;
beforeEach(() => {
  resetFake();
  root = mkdtempSync(join(tmpdir(), "relevo-agy-"));
  fake.home = root;
  fake.exec = (cmd, args) => (["sh", "tail"].includes(cmd) ? { stdout: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) } : null);
  OTHERS.push(newAccount("agy"));
});
afterEach(() => {
  OTHERS.length = 0;
  rmSync(root, { recursive: true, force: true });
});

function save(path, body, at = now()) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  utimesSync(path, at, at);
}
const transcript = (n, lines, at, app = "antigravity-cli") => save(join(root, `.gemini/${app}/brain/${id(n)}/.system_generated/logs/transcript.jsonl`), lines.join("\n"), at);
const typed = (...rows) => save(join(root, ".gemini/antigravity-cli/history.jsonl"),
  rows.map(([n, workspace, display]) => JSON.stringify({ display, timestamp: Date.now(), workspace, conversationId: id(n) })).join("\n"));

test("only conversations a person typed in are listed, each in the folder it was started from", async () => {
  typed([1, "/work/app", "Fix the auth middleware"]);
  transcript(1, [call("edit_file", { Path: JSON.stringify("/work/app/src/deep/auth.js") })]);
  // A scripted `agy -p` and an IDE conversation, which `agy --resume` doesn't know.
  transcript(2, [says("Done.")]);
  transcript(3, [says("Done.")], now(), "antigravity");
  const list = await new AgyWatch().sessions();
  assert.deepEqual(list.map((s) => [s.id, s.cwd, s.project, s.title, s.state, s.doing]),
    [[id(1), "/work/app", "app", "Fix the auth middleware", "working", "editing auth.js"]]);
});

test("without an Antigravity account that is on, none of its files are read and nothing resumes", async () => {
  typed([1, "/work/app", "Hi"]);
  transcript(1, [says("Done.")]);
  fake.stored[AGY_SESSIONS] = [{ id: id(1), cwd: "/work/app", title: "Hi", state: "review" }];
  for (const off of [() => { OTHERS[0] = { ...OTHERS[0], on: false }; }, () => { OTHERS.length = 0; }]) {
    off();
    assert.deepEqual(await new AgyWatch().sessions(), []);
    openAgySession(id(1));
    assert.deepEqual([fake.execs, fake.runs], [[], []]);
  }
});

test("a turn that stopped without an end is no longer working, though its file did not change", async (t) => {
  typed([1, "/work/app", "Go"]);
  transcript(1, [call("run_command", { CommandLine: "npm test" })]);
  const watch = new AgyWatch();
  assert.equal((await watch.sessions())[0].state, "working");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60000 });
  assert.equal((await watch.sessions())[0].state, "review");
});

test("a transcript's end gives the model, context, tool words and the question left open", () => {
  const w = parseAgyTail([step("USER_INPUT", { content: "Go" }), call("edit_file", { Path: "/w/auth.js" })].join("\n"));
  assert.deepEqual([w.model, w.context, w.doing, w.open, w.question], ["gemini-4-neon-high", 258000, "editing auth.js", true, null]);
  assert.equal(parseAgyTail(says("Ready. Should I run it against staging first?")).question, "Should I run it against staging first?");
  assert.equal(parseAgyTail([says("Shall I?"), step("USER_INPUT", { content: "yes" })].join("\n")).question, null);
  assert.equal(agyToolWords({ name: "run_command", args: { toolSummary: JSON.stringify("Run unit tests") } }), "run unit tests");
  assert.equal(agyToolWords({ name: "grep_search", args: {} }), "searching the code");
});

test("a terminal gets the conversation of its folder only when nothing else could be its own", () => {
  const s = { id: id(1), cwd: "/work/app", at: 200 }, term = (address, cwd = "/work/app", created_ms = 100000) => ({ address, cwd, created_ms });
  assert.equal(matchAgyTerminals([s], [term("t1")]).get("t1"), s);
  assert.equal(matchAgyTerminals([s], [term("t1", "/work")]).size, 0);
  // One from before the terminal started is somebody else's.
  assert.equal(matchAgyTerminals([s], [term("t1", "/work/app", 300000)]).size, 0);
  assert.equal(matchAgyTerminals([s], [term("t1"), term("t2")]).size, 0);
  // Two that moved since: one is open in another program. `rival` stands for one too old to be listed.
  assert.equal(matchAgyTerminals([s, { ...s, id: id(2), at: 150 }], [term("t1")]).size, 0);
  assert.equal(matchAgyTerminals([{ ...s, rival: 150 }], [term("t1")]).size, 0);
  assert.equal(matchAgyTerminals([{ ...s, rival: 50 }, { ...s, id: id(2), at: 50 }], [term("t1")]).size, 1);
});

test("a conversation knows when another of its folder moved, even one no longer listed", async () => {
  typed([1, "/work/app", "Go"], [2, "/work/app", "Old"], [3, "/work/web", "Other"]);
  const old = now() - 30 * 3600;
  for (const [n, at] of [[1, now()], [2, old], [3, now()]]) transcript(n, [says("Done.", at)], at);
  assert.deepEqual((await new AgyWatch().sessions()).map((s) => [s.id, s.rival]).sort(), [[id(1), old], [id(3), 0]]);
});

test("a conversation is titled with what was asked, not with the command that ended it", () => {
  const line = (display, timestamp, type) => JSON.stringify({ display, timestamp, type, workspace: "/work/app", conversationId: id(1) });
  assert.deepEqual(parseAgyHistory([line("Fix the login", 1000), line("ls", 2000, "shell"), line("/quit", 3000, "slash_command")].join("\n")),
    [{ id: id(1), cwd: "/work/app", at: 3000, title: "Fix the login" }]);
  assert.equal(parseAgyHistory(line("/quit", 1000, "slash_command"))[0].title, "app");
});

test("Agents lists an Antigravity session, and settling it lasts past a restart", () => {
  fake.stored[AGY_SESSIONS] = [{ id: id(1), provider: "agy", project: "web", title: "Audit CSS", cwd: "/w/web", state: "review", at: now() - 60, said: "Updated the tokens." }];
  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  assert.match(text(find(mod.render(cx), `ew-${id(1)}`)), /Antigravity/);
  click(find(mod.render(cx), `ew-${id(1)}`), cx);
  click(find(mod.render(cx), `ew-settle-${id(1)}`), cx);
  assert.equal(find(mod.render(cx), `ew-${id(1)}`), null);
  const box = Object.assign(new Inbox(), { addressed: {}, addressedRead: true, saveAddressed(next) { this.addressed = next; } });
  box.publishSettled();
  // After a restart only the saved marks are left.
  delete fake.stored["relevo.agy.settled"];
  box.publishSettled();
  assert.equal(find(mod.render(cx), `ew-${id(1)}`), null);
  mod.close();
});

test("While you were away reads what an Antigravity CAO supervisor asked while its context was not read", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const labels = { "cao.managed": "1", "cao.terminal_id": "c1", "cao.waiting": "1" };
  const inbox = new Inbox(), cx = fakeCx(), contexts = new ContextWatch(), sessions = new AgyWatch();
  const show = (status, active) => {
    fake.window = { active, visible: true, platform: "macos" };
    fake.agents = [{ address: "t9", status, pane: "p9" }];
    fake.panes = [{ pane: "p9", terminal: "t9", cwd: "/work/app" }];
    fake.terminals = [{ address: "t9", state: "live", agent: "agy", created_ms: start - 60_000, turn: 1, labels }, { address: "w1", state: "live", labels: { "cao.caller": "c1" } }];
  };
  typed([1, "/work/app", "Split the work"]);
  const back = async (answer) => {
    transcript(1, [call("edit_file", { Path: "/work/app/a.js" })]);
    show("working", true);
    await sessions.tick();
    await contexts.tick();
    show("working", false);
    inbox.trackAway(fake.agents, cx);
    t.mock.timers.tick(15 * 60_000);
    transcript(1, [says(answer)]);
    show("done", true);
    inbox.trackAway(fake.agents, cx);
    await flush();
    await sleep(0);
    await flush();
    return Boolean(find(inbox.render(cx), "away-done-t9"));
  };
  show("working", true);
  inbox.init({}, cx);
  await flush();
  assert.equal(await back("Two workers have it."), false);
  assert.equal(await back("Should they share one branch?"), true);
  await contexts.tick();
  assert.equal(fake.stored[AGENT_CONTEXT].t9.question, "Should they share one branch?", "the next read keeps it");
  inbox.close();
});

test("an Antigravity agent's question reaches Needs me", async () => {
  fake.agents = [{ address: "t9", status: "done", app: "agy", pane: "p9", tab_name: "agy" }];
  fake.panes = [{ pane: "p9", terminal: "t9", cwd: "/work/app", branch: "feat/agy" }];
  fake.terminals = [{ address: "t9", state: "live", agent: "agy", created_ms: 0, labels: {} }];
  fake.stored[AGY_SESSIONS] = [{ id: id(1), cwd: "/work/app", model: "gemini-4-neon-high", context: 50000, at: now(), question: "Ship with the default timeout?" }];
  await new ContextWatch().tick();
  assert.equal(fake.stored[AGENT_CONTEXT].t9.question, "Ship with the default timeout?");
  fake.exec = (cmd, args) => {
    if (cmd === "gh") return { stdout: JSON.stringify({ data: { viewer: { login: "me", merged: { nodes: [] }, pullRequests: { nodes: [] } }, search: { nodes: [] } } }) };
    if (args.includes("--show-toplevel")) return { stdout: "/work/app\n" };
    if (args.includes("get-url")) return { stdout: "https://github.com/acme/app.git\n" };
    return null;
  };
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  await flush();
  assert.match(text(find(inbox.render(cx), "in-t9")), /Ship with the default timeout\?/);
  inbox.close();
  // ⌘J and the alert behind another app count it too.
  nextWaiting();
  assert.deepEqual(fake.runs.at(-1), ["agent.focus", { terminal: "t9" }]);
  fake.window = { active: false };
  fake.exec = (cmd, args) => (cmd === "sh" && String(args[1]).includes("terminal-notifier") ? { stdout: "/bin/notifier\n/bin/herdr-app\n" } : null);
  const watch = new AgentWatch(), [agent] = fake.agents;
  fake.agents = [{ ...agent, status: "working" }];
  watch.tick();
  fake.agents = [agent];
  watch.tick();
  await flush();
  assert.match(fake.execs.find((line) => line.includes("-message")), /agy needs you/);
});

test("past sessions add Antigravity's and Codex's own, ⇧Tab filters them, and each resumes with its CLI", async () => {
  typed([1, "/work/app", "Agy task"], [4, "/work/app", "Older than a week"]);
  transcript(1, [says("Done.")]);
  transcript(4, [says("Done.")], now() - 20 * 86400);
  const codex = (n, source) => save(join(root, `.codex/sessions/2026/rollout-${id(n)}.jsonl`), `{"type":"session_meta","payload":{"id":"${id(n)}","cwd":"/work/app","source":"${source}"}}\n{"x":1}\n`);
  codex(2, "cli");
  codex(3, "exec");
  save(join(root, ".codex/session_index.jsonl"), JSON.stringify({ id: id(2), thread_name: "Check the logs" }));
  fake.props = { overlay: "ov", top: "/work/app" };
  const finder = new SessionFinder(), cx = fakeCx();
  finder.init({}, cx);
  for (let i = 0; i < 100 && (finder.all?.length ?? 0) < 3; i++) await sleep(20);
  await flush();
  assert.deepEqual(finder.rows().map((r) => r.title).sort(), ["Agy task", "Check the logs", "Older than a week"]);
  assert.ok(finder.rows().every((r) => r.gone), "a folder that is gone can't be resumed");
  const next = () => finder.key({ key: "tab", modifiers: { shift: true } }, cx);
  next();
  assert.deepEqual([finder.provider, finder.rows().length], ["claude", 0]);
  next();
  assert.deepEqual([finder.provider, finder.rows().length], ["agy", 2]);
  finder.missing.clear();
  finder.open(finder.rows().find((r) => r.id === id(1)));
  assert.deepEqual(fake.runs.at(-1)[1].argv.slice(-2), ["--resume", id(1)]);
  finder.opened = false;
  next();
  finder.open(finder.rows()[0]);
  assert.deepEqual(fake.runs.at(-1)[1].argv.slice(-2), ["resume", id(2)]);
  finder.close();
});

test("a session a tab here has is not offered, and one that may be open says so", async () => {
  const hour = 3600, codex = (n, cwd, ago) => save(join(root, `.codex/sessions/2026/rollout-${id(n)}.jsonl`), `{"type":"session_meta","payload":{"id":"${id(n)}","cwd":"${cwd}","source":"cli"}}\n`, now() - ago);
  codex(1, "/work/app", hour); // moved since the tab in its folder started
  codex(2, "/work/app", 9 * hour); // from before it: it may have been opened there
  codex(3, "/work/web", 9 * hour); // named by a tab in another folder
  codex(4, "/work/web", 8 * hour);
  codex(5, "/work/web", 60);
  codex(6, "/work/web", 7 * hour);
  save(join(root, `.codex/archived_sessions/rollout-${id(6)}.jsonl`), "{}");
  save(join(root, `.codex/archived_sessions/rollout-${id(7)}.jsonl`), `{"payload":{"cwd":"/work/web","source":"cli"}}\n`);
  typed([11, "/work/app", "Agent here"], [12, "/work/docs", "Works elsewhere"], [13, "/work/docs", "Free"]);
  for (const n of [11, 12, 13]) transcript(n, [says("Done.", now() - 5 * hour)], now() - 5 * hour);
  fake.stored[AGY_SESSIONS] = [{ id: id(12), cwd: "/work/docs", state: "working" }];
  const since = (hours) => Date.now() - hours * hour * 1000;
  fake.terminals = [{ address: "t1", state: "live", agent: "codex", cwd: "/work/app", created_ms: since(2), labels: {} },
    { address: "t2", state: "live", agent: "codex", cwd: "/tmp", argv: ["codex", "resume", id(3)], created_ms: since(1), labels: {} },
    { address: "t3", state: "live", agent: "agy", cwd: "/x", created_ms: since(48), labels: {} }, { address: "t4", state: "live", agent: "agy", cwd: "/work/app", created_ms: since(24), labels: {} }];
  fake.panes = [{ pane: "p3", terminal: "t3", cwd: "/work/app" }];
  const list = await SessionFinder.prototype.otherSessions.call({});
  assert.deepEqual(list.map((s) => [Number(s.id.slice(0, 8)), Boolean(s.maybeOpen)]).sort((a, b) => a[0] - b[0]), [[2, true], [4, false], [5, true], [6, false], [13, true]]);
});

test("a conversation whose turn runs in another program can't be resumed here", () => {
  fake.stored[AGY_SESSIONS] = [{ id: id(1), provider: "agy", cwd: "/w/web", project: "web", title: "Audit", state: "working", at: now(), doing: "running tests" }];
  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  click(find(mod.render(cx), `ew-${id(1)}`), cx);
  assert.ok(find(mod.render(cx), `ew-settle-${id(1)}`) || find(mod.render(cx), `ew-${id(1)}`));
  assert.doesNotMatch(text(mod.render(cx)), /Resume here/);
  openAgySession(id(1));
  assert.deepEqual(fake.runs, []);
  mod.close();
});

test("Resume here opens only a listed conversation, and an agent without a configured account is still Antigravity", () => {
  openAgySession(id(1));
  assert.deepEqual(fake.runs, []);
  fake.stored[AGY_SESSIONS] = [{ id: id(1), cwd: "/work/app", title: "Refactor" }];
  openAgySession(id(1));
  assert.deepEqual(fake.runs.at(-1)[1].argv.slice(-2), ["--resume", id(1)]);
  OTHERS.length = 0;
  assert.equal(accountOf("agy").letter, "A");
});
