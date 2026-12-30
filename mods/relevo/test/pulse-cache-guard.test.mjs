// What a working agent is doing and whether it went quiet, and the prompt cache of a resting one.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { cacheState, contextWindowFor, formatModelName } from "../lib/pulse.js";
import { sendNotice } from "../lib/handoff.js";
import { clearAndSend } from "../runtime/clear-send.mjs";

const { ACCOUNTS } = await import("../accounts.js");
const { REVIEWER_SESSION_LABEL } = await import("../lib/agent-wait.js");
const { cacheExpiryAlerts } = await import("../alerts.js");
const { Handoff } = await import("../handoff.js");
const { QuickReplies, openReplies } = await import("../replies.js");
const { AGENT_CONTEXT, ContextWatch } = await import("../usage-scan.js");
const { default: Agents } = await import("../../relevo-agents/main.js");

beforeEach(() => resetFake());

test("models have their name and window, and a cache expires only where its CLI says how long it lasts", () => {
  assert.deepEqual(
    ["claude-opus-4-6-20260101", "gemini-4-neon-high", "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium-medium", "gemini-helium-low", "gemini-helium", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", "other"].map(formatModelName),
    ["Opus 4.6", "Gemini 4 Neon", "Gemini Helium", "Gemini Helium", "Gemini Helium", "Gemini Helium", "Gemini Helium", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", "other"],
  );
  assert.deepEqual(
    ["gemini-4-neon-high", "gemini-4", "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium", "gemini-4.5-pro", "gemini-40-foo", "gemini-3.8-flash-high", "claude-opus-5", "claude-haiku-4-5"].map((m) => contextWindowFor(m, 50000)),
    [512000, 512000, 512000, 512000, 512000, 1000000, 1000000, 1000000, 1000000, 200000],
  );
  assert.equal(contextWindowFor("gemini-4-neon-high", 600000), 1000000);
  assert.equal(contextWindowFor("gemini-helium-high", 600000), 1000000);
  const state = (ago, more = {}, status = "idle") => cacheState({ at: 10000 - ago, ttl: 3600, context: 180000, ...more }, status, 10000);
  assert.deepEqual(state(3300), { left: 300, expiring: true, cold: false });
  assert.deepEqual(state(4000), { left: 0, expiring: false, cold: true });
  assert.equal(state(4000, { context: 40000 }).cold, false);
  assert.equal(state(4000, {}, "working").cold, false);
  assert.deepEqual(state(4000, { ttl: undefined }), { left: null, expiring: false, cold: false });
});

// One working agent whose last message was `ago` seconds back; `screen` is what `hc read` prints.
function working(ago, screen) {
  const usage = { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 };
  const at = new Date(Date.now() - ago * 1000).toISOString();
  fake.agents = [{ address: "t1", status: "working" }];
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { "agent.transcript": "/h/a.jsonl" } }];
  fake.exec = (cmd) => {
    if (cmd === "hc") return { stdout: screen() };
    if (cmd === "tail") return { stdout: JSON.stringify({ type: "assistant", message: { usage, content: [{ type: "tool_use", name: "Edit", input: { file_path: "/w/auth.js" } }] } }) };
    return { stdout: `F\t/h/a.jsonl\t9\t\nM\tm1\t${at}\tclaude-opus-5\tcli\t1,10,5,1\t10,0\ts1\t/w\n` };
  };
}

test("an agent is quiet once its screen and transcript both stand still, not while a command runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let clock = 0, moving = true;
  working(300, () => (moving ? `npm test (${clock++}s)` : "npm test"));
  const watch = new ContextWatch(), ctx = () => fake.stored[AGENT_CONTEXT].t1;
  const wait = async (minutes) => { for (let i = 0; i < minutes; i++) { t.mock.timers.tick(60000); await watch.tick(); } };
  await watch.tick();
  assert.equal(ctx().doing, "editing auth.js");
  await wait(7);
  assert.equal(ctx().quietSince, undefined);
  moving = false;
  await wait(7);
  assert.ok(ctx().quietSince);
  moving = true;
  await wait(1);
  assert.equal(ctx().quietSince, undefined);
});

test("an agent whose screen can't be read is never called quiet", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  working(300, () => "");
  const watch = new ContextWatch();
  await watch.tick();
  t.mock.timers.tick(10 * 60000);
  await watch.tick();
  assert.equal(fake.stored[AGENT_CONTEXT].t1.quietSince, undefined);
});

test("Agents shows what a working agent does and how long it has been quiet", () => {
  fake.agents = [{ address: "t1", status: "working", space: "sp1", space_name: "api", pane: "p1", tab: "tb1", seq: 1 }];
  fake.spaces = [{ id: "sp1", name: "api", tabs: [{ id: "tb1", name: "api" }] }];
  fake.panes = [{ pane: "p1", tab: "tb1", terminal: "t1", cwd: "/w/api" }];
  fake.terminals = [{ address: "t1", state: "live", labels: {} }];
  fake.stored[AGENT_CONTEXT] = { t1: { model: "claude-opus-4-6", context: 120000, ttl: 3600, at: 1, doing: "editing auth.js", quietSince: Date.now() - 6 * 60000 } };
  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  const tree = mod.render(cx);
  assert.match(text(find(tree, "what-t1")), /editing auth\.js/);
  assert.match(text(find(tree, "quiet-t1")), /quiet 6m/);
  click(find(tree, "quiet-t1"), cx);
  assert.deepEqual(fake.runs.at(-1), ["terminal.peek", { terminal: "t1" }]);
  mod.close();
});

// An agent whose transcript's last message was `ago` seconds ago, whatever the shared reading says.
function lastMessage(t, ago) {
  const root = mkdtempSync(join(tmpdir(), "relevo-cache-")), path = join(root, "s.jsonl"), at = Math.floor(Date.now() / 1000) - ago;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path, `${JSON.stringify({ parentUuid: null, isSidechain: false, message: { model: "claude-opus-4-6", id: "msg_00000000000001", type: "message", role: "assistant", content: [],
    usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 195000, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 }, output_tokens: 9 } },
    requestId: "req_1", type: "assistant", uuid: "u", timestamp: new Date(at * 1000).toISOString(), entrypoint: "cli", cwd: "/w/api", sessionId: "s" })}\n`);
  fake.exec = (cmd, args) => (cmd === "sh" && args.at(-1) === path ? { stdout: execFileSync(cmd, args, { encoding: "utf8" }) } : null);
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.account": ACCOUNTS[0].key, "agent.transcript": path } }];
  return at;
}
const shares = (at) => { fake.stored[AGENT_CONTEXT] = { t1: { model: "claude-opus-4-6", context: 195000, ttl: 3600, at } }; };

test("a heavy cache about to expire is told once per message, and never from an old reading", async (t) => {
  const list = [{ address: "t1", status: "done", tab_name: "api", pane: "p1" }], tick = () => cacheExpiryAlerts(fake.stored[AGENT_CONTEXT], list, [{ pane: "p1", cwd: "/w/api" }]);
  // The window was inactive while the agent worked: its last message is 10 minutes old, not 55.
  const at = lastMessage(t, 600);
  shares(at - 2700);
  await tick();
  assert.deepEqual([fake.notices, fake.stored[AGENT_CONTEXT].t1.at], [[], at]);
  shares(lastMessage(t, 3305));
  for (let i = 0; i < 2; i++) await tick();
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].title, /5m/);

  // Hookless reviewer terminals do not raise prompt-cache expiry alerts.
  fake.notices.length = 0;
  fake.stored["relevo.cache.alerted"] = {};
  const revAt = lastMessage(t, 3305);
  fake.terminals[0].labels[REVIEWER_SESSION_LABEL] = "11111111-2222-4333-8444-555555555555";
  shares(revAt);
  await tick();
  assert.deepEqual(fake.notices, []);
});

test("Quick replies never offers to clear a cache that is still warm", async (t) => {
  fake.agents = [{ address: "t1", status: "idle", tab_name: "api", pane: "p1", focused: true, space: "sp1" }];
  fake.panes = [{ pane: "p1", cwd: "/w/api" }];
  shares(lastMessage(t, 600) - 5000);
  await openReplies("t1");
  assert.equal(fake.overlays.at(-1).props.coldContext, 0);
});

test("Quick replies on a cold heavy context offers /clear first, or a new agent on any account, its own included", async (t) => {
  fake.agents = [{ address: "t1", status: "idle", tab_name: "api", pane: "p1", focused: true, space: "sp1" }];
  fake.panes = [{ pane: "p1", cwd: "/w/api" }];
  shares(lastMessage(t, 5000));
  await openReplies("t1");
  fake.props = { ...fake.overlays.at(-1).props, overlay: "qr" };
  const view = new QuickReplies(), cx = fakeCx();
  view.init({}, cx);
  assert.match(text(find(view.render(), "reply-cache-guard")), /195k/);
  click(find(view.render(), "reply-clear-first"), cx);
  assert.equal(view.clearFirst, true);
  click(find(view.render(), "reply-compact-handoff"), cx);
  view.close();
  fake.props = { ...fake.overlays.at(-1).props, overlay: "ov" };
  const popup = new Handoff();
  popup.init({}, fakeCx());
  await flush();
  const own = popup.rows().find((r) => r.acct.key === ACCOUNTS[0].key);
  assert.deepEqual([own.leaving, own.how], [false, "from a note"]);
  popup.close();
});

test("/clear goes only to a resting agent, and the message only once it rests again", async () => {
  const send = async (...statuses) => {
    const sent = [];
    const host = { exec: async (_cmd, args) => { assert.deepEqual(args.slice(0, 3), ["send", "--", "t1"]); sent.push(args.at(-1)); return { code: 0 }; }, record: async () => ({ status: statuses.shift() }), sleep: async () => {} };
    const error = await clearAndSend({ payload: { address: "t1" }, prompt: "- go on", host }).then(() => null, (e) => e.message);
    return { sent, error };
  };
  assert.deepEqual(await send("idle", "working", "idle"), { sent: ["/clear", "- go on"], error: null });
  assert.deepEqual(await send("working"), { sent: [], error: "The agent is working, so nothing was cleared" });
  assert.deepEqual((await send("done", "blocked")).sent, ["/clear"]);
});

test("a message that may have arrived is never said not to have been sent", async () => {
  const never = new Promise(() => {}), sent = [], end = async ({ get = async () => ({ status: "idle" }), answer = () => ({ code: 0 }) }) => {
    sent.length = 0;
    const host = { exec: async (_cmd, args) => { sent.push(args.at(-1)); return args.at(-1) === "/clear" ? { code: 0 } : answer(); }, record: get, sleep: async () => {} };
    return clearAndSend({ payload: { address: "t1" }, prompt: "Go on", host, limitMs: 30, sendMs: 30 }).then(() => null, (e) => e);
  };
  // The send answers late, or its own limit ends it: it may have gone.
  for (const answer of [() => never, () => ({ code: 124 })]) {
    const error = await end({ answer });
    assert.deepEqual([error.message, error.unconfirmed], ["Delivery not confirmed", true]);
    assert.match(sendNotice({ name: "api", error: error.message, unconfirmed: true }).title, /Check if api got/);
  }
  assert.equal((await end({ answer: () => ({ code: 1, stderr: "t1 is blocked" }) })).unconfirmed, undefined);
  // The limit passes while the agent's state is read: nothing goes later.
  let release;
  const late = new Promise((resolve) => { release = resolve; }), states = [{ status: "idle" }, late, { status: "idle" }];
  assert.match((await end({ get: async () => states.shift() })).message, /was not sent/);
  release({ status: "working" });
  await flush();
  assert.deepEqual([sent, states], [["/clear"], [{ status: "idle" }]], "nor is it asked again");
});
