// What a working agent is doing and whether it went quiet, and the prompt cache of a resting one.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { cacheState, contextWindowFor, formatModelName } from "../lib/pulse.js";
import { clearAndSend } from "../runtime/clear-send.mjs";

const { ACCOUNTS } = await import("../accounts.js");
const { cacheExpiryAlerts } = await import("../alerts.js");
const { Handoff } = await import("../handoff.js");
const { QuickReplies, openReplies } = await import("../replies.js");
const { AGENT_CONTEXT, ContextWatch } = await import("../usage-scan.js");
const { default: Agents } = await import("../../relevo-agents/main.js");

beforeEach(() => resetFake());

test("models have their name and window, and a cache expires only where its CLI says how long it lasts", () => {
  assert.deepEqual(["claude-opus-4-6-20260101", "gemini-4-neon-high", "other"].map(formatModelName), ["Opus 4.6", "Gemini 4 Neon", "other"]);
  assert.deepEqual(["gemini-4-neon-high", "claude-opus-5", "claude-haiku-4-5"].map((m) => contextWindowFor(m, 50000)), [1000000, 1000000, 200000]);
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

test("a heavy cache about to expire is told once per message", () => {
  const contexts = { t1: { at: 6700, ttl: 3600, context: 210000 } }, list = [{ address: "t1", status: "done", tab_name: "api", pane: "p1" }];
  for (const now of [10000, 10030]) cacheExpiryAlerts(contexts, list, [{ pane: "p1", cwd: "/w/api" }], now);
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].title, /5m/);
});

test("Quick replies on a cold heavy context offers /clear first, or a new agent on any account, its own included", async () => {
  fake.agents = [{ address: "t1", status: "idle", tab_name: "api", pane: "p1", focused: true, space: "sp1" }];
  fake.panes = [{ pane: "p1", cwd: "/w/api" }];
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.account": ACCOUNTS[0].key } }];
  fake.stored[AGENT_CONTEXT] = { t1: { model: "claude-opus-4-6", context: 195000, ttl: 3600, at: Math.floor(Date.now() / 1000) - 5000 } };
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

test("/clear goes only to a resting agent, and the message only once it rests again", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relevo-clear-")), dir = join(root, ".local/state/relevo/prompts"), promptFile = join(dir, "a");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  const send = async (...statuses) => {
    const sent = [];
    writeFileSync(promptFile, "Go on");
    const host = { exec: async (_cmd, args) => { sent.push(args.at(-1)); return { code: 0 }; }, record: async () => ({ status: statuses.shift() }), sleep: async () => {} };
    const error = await clearAndSend({ userHome: root, payload: { address: "t1", promptFile }, host }).then(() => null, (e) => e.message);
    return { sent, error };
  };
  assert.deepEqual(await send("idle", "working", "idle"), { sent: ["/clear", "Go on"], error: null });
  assert.deepEqual(await send("working"), { sent: [], error: "The agent is working, so nothing was cleared" });
  assert.deepEqual((await send("done", "blocked")).sent, ["/clear"]);
});
