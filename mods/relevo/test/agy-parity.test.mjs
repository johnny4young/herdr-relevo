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
import { agyToolWords, matchAgyTerminals, parseAgyTail } from "../lib/agy.js";
import { newAccount } from "../lib/clis.js";

const { AGY_SESSIONS, AgyWatch, openAgySession } = await import("../agy-watch.js");
const { OTHERS, accountOf } = await import("../accounts.js");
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

test("without an Antigravity account none of its files are read", async () => {
  OTHERS.length = 0;
  typed([1, "/work/app", "Hi"]);
  transcript(1, [says("Done.")]);
  assert.deepEqual(await new AgyWatch().sessions(), []);
  assert.deepEqual(fake.execs, []);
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

test("Resume here opens only a listed conversation, and an agent without a configured account is still Antigravity", () => {
  openAgySession(id(1));
  assert.deepEqual(fake.runs, []);
  fake.stored[AGY_SESSIONS] = [{ id: id(1), cwd: "/work/app", title: "Refactor" }];
  openAgySession(id(1));
  assert.deepEqual(fake.runs.at(-1)[1].argv.slice(-2), ["--resume", id(1)]);
  OTHERS.length = 0;
  assert.equal(accountOf("agy").letter, "A");
});
