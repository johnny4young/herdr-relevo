// AWS CAO coexistence: cao.managed="1" + cao.waiting="<1..999>" across Agents, ContextWatch, AgentWatch, asksInProse, Inbox, and Handoff.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, setFakeCap } from "./fake/herdr.mjs";
import { fakeCx, find, flush, spinners, text } from "./fake/ui.mjs";

const { default: Agents } = await import("../../relevo-agents/main.js");
const { AGENT_CONTEXT, ContextWatch } = await import("../usage-scan.js");
const { AgentWatch, resetAlertsForTest } = await import("../alerts.js");
const { asksInProse, waitsForYou } = await import("../lib/agent-ask.js");
const { nextWaiting } = await import("../commands.js");
const { Inbox } = await import("../inbox.js");
const { closeHandedOff } = await import("../handoff.js");

const CAO_SUPERVISOR = { "cao.managed": "1", "cao.waiting": "2" };

function agent(address, over = {}) {
  return {
    address, status: "idle", pane: `p-${address}`, tab: `tb-${address}`, title: "supervisor",
    tab_name: "supervisor", space: "sp1", space_name: "app", program: { key: "claude", name: "claude", agent: true },
    seq: 1, pinned: false, focused: false, cwd: "/home/test/code/app", ...over,
  };
}

function setupAgents(list, terminals = list.map((a) => ({ address: a.address, state: "live", labels: {} }))) {
  fake.agents = list;
  fake.terminals = terminals;
  fake.panes = list.map((a) => ({ pane: a.pane, terminal: a.address, tab: a.tab, title: a.title, cwd: a.cwd, branch: "feat/cao", program: a.program }));
  fake.spaces = [{ id: "sp1", name: "app", active: true, tabs: list.map((a) => ({ id: a.tab, name: a.tab_name, named: true })) }];
}

function findNode(el, pred) {
  if (!el || typeof el !== "object") return null;
  if (pred(el)) return el;
  for (const child of el.items ?? []) {
    const found = findNode(child, pred);
    if (found) return found;
  }
  return null;
}

beforeEach(() => {
  resetFake();
  resetAlertsForTest();
  localStorage.removeItem("changed");
  localStorage.removeItem("pins");
  localStorage.removeItem("since");
  localStorage.removeItem("launched");
});

test("lib/cao: strict cao.managed + cao.waiting validation and urgent precedence", async () => {
  const { CAO_MANAGED_LABEL, CAO_WAITING_LABEL, isCaoManaged, caoWaitingCount, caoWait } = await import("../lib/cao.js");
  assert.equal(CAO_MANAGED_LABEL, "cao.managed");
  assert.equal(CAO_WAITING_LABEL, "cao.waiting");

  assert.equal(isCaoManaged({ "cao.managed": "1" }), true);
  for (const bad of [null, undefined, {}, { "cao.managed": "0" }, { "cao.managed": "true" }, { "cao.managed": 1 }]) {
    assert.equal(isCaoManaged(bad), false);
  }

  assert.equal(caoWaitingCount({ "cao.managed": "1", "cao.waiting": "1" }), 1);
  assert.equal(caoWaitingCount({ "cao.managed": "1", "cao.waiting": "2" }), 2);
  assert.equal(caoWaitingCount({ "cao.managed": "1", "cao.waiting": "999" }), 999);

  for (const bad of [
    null,
    undefined,
    { "cao.waiting": "2" },
    { "cao.managed": "0", "cao.waiting": "2" },
    { "cao.managed": "1", "cao.waiting": "" },
    { "cao.managed": "1", "cao.waiting": "0" },
    { "cao.managed": "1", "cao.waiting": "-1" },
    { "cao.managed": "1", "cao.waiting": "01" },
    { "cao.managed": "1", "cao.waiting": "1000" },
    { "cao.managed": "1", "cao.waiting": "1abc" },
    { "cao.managed": "1", "cao.waiting": "2 workers" },
    { "cao.managed": "1", "cao.waiting": " 2" },
    { "cao.managed": "1", "cao.waiting": "2 " },
    { "cao.managed": "1", "cao.waiting": 2 },
    { "cao.managed": "1", "cao.waiting": null },
  ]) {
    assert.equal(caoWaitingCount(bad), 0, JSON.stringify(bad));
    assert.deepEqual(caoWait(bad), { kind: "none", count: 0, says: null }, JSON.stringify(bad));
  }

  assert.deepEqual(caoWait({ "cao.managed": "1", "cao.waiting": "1" }), { kind: "waiting", count: 1, says: "waiting on 1 worker" });
  assert.deepEqual(caoWait({ "cao.managed": "1", "cao.waiting": "2" }), { kind: "waiting", count: 2, says: "waiting on 2 workers" });

  // Urgent signals always take precedence over cao.waiting.
  assert.deepEqual(caoWait(CAO_SUPERVISOR, { status: "blocked" }), { kind: "asks", count: 2, says: null });
  assert.deepEqual(caoWait({ ...CAO_SUPERVISOR, "agent.mcp": "1" }, { status: "done" }), { kind: "asks", count: 2, says: null });
  assert.deepEqual(caoWait({ ...CAO_SUPERVISOR, "agent.stop": "rate_limit" }, { status: "done" }), { kind: "asks", count: 2, says: null });
});

test("Agents: done/idle CAO supervisor renders under Working with worker count, spinner, bright name, no age, and resurfaces from settled", async () => {
  for (const status of ["done", "idle"]) {
    resetFake();
    localStorage.removeItem("changed");
    setupAgents(
      [agent("t1", { status }), agent("t2", { status: "done", tab_name: "plain-done", seq: 2 })],
      [
        { address: "t1", state: "live", labels: { ...CAO_SUPERVISOR, "relevo.addressed": "1000:1" } },
        { address: "t2", state: "live", labels: { "cao.waiting": "2" } }, // missing cao.managed="1"
      ],
    );
    const mod = new Agents(), cx = fakeCx();
    mod.init({}, cx);
    await flush();
    fake.reads = { panes: 0, terminals: 0 };
    const ui = mod.render(cx);
    assert.deepEqual(fake.reads, { panes: 1, terminals: 1 });

    // t1 is in WORKING (not DONE, IDLE, or SETTLED), t2 (no cao.managed) stays in DONE.
    assert.equal(text(find(ui, "sec-flight")), "WORKING 1");
    assert.equal(text(find(ui, "sec-done")), "DONE 1");
    assert.equal(find(ui, "sec-idle"), null);
    assert.equal(find(ui, "settled"), null);

    const shown = text(ui);
    assert.ok(shown.indexOf("WORKING 1") < shown.indexOf("waiting on 2 workers"), shown);
    assert.equal(text(find(ui, "what-t1")), "waiting on 2 workers");
    assert.equal(find(ui, "age-t1"), null);
    assert.equal(spinners(find(ui, "line-t1")), 1, "uses working spinner");
    // Name stays bright (not muted idle color).
    const nameNode = findNode(find(ui, "line-t1"), (n) => n.items?.includes("app"));
    assert.equal(nameNode?.ink, "#foreground");

    // Hovering a CAO-waiting supervisor does not show Settle.
    mod.hovered = "t1";
    assert.equal(find(mod.render(cx), "settle-t1"), null);
    mod.hovered = null;

    // Singular count uses "worker".
    fake.terminals[0].labels = { "cao.managed": "1", "cao.waiting": "1" };
    assert.equal(text(find(mod.render(cx), "what-t1")), "waiting on 1 worker");

    // Removing cao.waiting returns t1 to normal (settled when relevo.addressed is set).
    fake.terminals[0].labels = { "cao.managed": "1", "relevo.addressed": "1000:1" };
    const after = mod.render(cx);
    assert.equal(find(after, "sec-flight"), null);
    assert.equal(text(find(after, "settled")), "SETTLED 1");
    mod.close();
  }
});

test("Agents: working CAO supervisor suppresses quiet chip, while blocked CAO supervisor stays in Needs me", async () => {
  setupAgents(
    [
      agent("t1", { status: "working", tab_name: "sup-work" }),
      agent("t2", { status: "blocked", tab_name: "sup-ask" }),
      agent("t3", { status: "working", tab_name: "plain-work" }),
    ],
    [
      { address: "t1", state: "live", labels: CAO_SUPERVISOR },
      { address: "t2", state: "live", labels: CAO_SUPERVISOR },
      { address: "t3", state: "live", labels: { "cao.waiting": "2" } }, // missing cao.managed="1"
    ],
  );
  const quietSince = Date.now() - 6 * 60000;
  fake.stored[AGENT_CONTEXT] = {
    t1: { model: "claude-opus-4-6", context: 120000, ttl: 3600, at: 1, doing: "editing auth.js", quietSince },
    t3: { model: "claude-opus-4-6", context: 120000, ttl: 3600, at: 1, doing: "editing auth.js", quietSince },
  };
  fake.stored["relevo.reasons"] = { t2: "Approve deploy?" };

  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  await flush();
  const ui = mod.render(cx);

  assert.equal(find(ui, "quiet-t1"), null);
  assert.equal(text(find(ui, "what-t1")), "waiting on 2 workers");
  assert.match(text(find(ui, "quiet-t3")), /quiet 6m/);

  assert.equal(text(find(ui, "sec-me")), "NEEDS ME 1");
  assert.equal(text(find(ui, "what-t2")), "Approve deploy?");
  const shown = text(ui);
  assert.ok(shown.indexOf("NEEDS ME 1") < shown.indexOf("Approve deploy?") && shown.indexOf("Approve deploy?") < shown.indexOf("WORKING 2"), shown);
  mod.close();
});

test("ContextWatch: CAO-waiting supervisor never becomes quiet and clears existing quiet state", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const at = new Date(Date.now() - 300 * 1000).toISOString();
  const usage = { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 };
  fake.agents = [{ address: "t1", status: "working" }, { address: "t2", status: "working" }];
  fake.terminals = [
    { address: "t1", state: "live", turn: 1, labels: { "agent.transcript": "/h/a.jsonl", ...CAO_SUPERVISOR } },
    { address: "t2", state: "live", turn: 1, labels: { "agent.transcript": "/h/b.jsonl", "cao.waiting": "2" } }, // no cao.managed
  ];
  fake.exec = (cmd) => {
    if (cmd === "hc") return { stdout: "static terminal screen" };
    if (cmd === "tail") return { stdout: JSON.stringify({ type: "assistant", message: { usage, content: [{ type: "tool_use", name: "Edit", input: { file_path: "/w/auth.js" } }] } }) };
    return {
      stdout: `F\t/h/a.jsonl\t9\t\nM\tm1\t${at}\tclaude-opus-5\tcli\t1,10,5,1\t10,0\ts1\t/w\n`
        + `F\t/h/b.jsonl\t9\t\nM\tm2\t${at}\tclaude-opus-5\tcli\t1,10,5,1\t10,0\ts2\t/w\n`,
    };
  };

  const watch = new ContextWatch();
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(60000);
    await watch.tick();
  }
  assert.equal(fake.stored[AGENT_CONTEXT].t1.quietSince, undefined);
  assert.ok(fake.stored[AGENT_CONTEXT].t2.quietSince, "non-CAO terminal still becomes quiet");

  // Once cao.managed="1" is added to t2 (already quiet), its quiet entry and quietSince clear.
  fake.terminals[1].labels = { "agent.transcript": "/h/b.jsonl", ...CAO_SUPERVISOR };
  t.mock.timers.tick(60000);
  await watch.tick();
  assert.equal(fake.stored[AGENT_CONTEXT].t2.quietSince, undefined);
  assert.equal(watch.quiet.has("t2"), false);
});

test("AgentWatch: suppresses finished/prose-ask alerts while CAO-waiting, preserves urgent alerts, and alerts on real finish", () => {
  fake.window = { active: false, visible: true, platform: "macos" };
  const banners = [];
  setFakeCap("systemNotify", (payload) => banners.push(payload));
  fake.panes = [{ pane: "p-t1", terminal: "t1", cwd: "/home/test/code/app" }];
  const watch = new AgentWatch();

  // Baseline: working.
  fake.agents = [agent("t1", { status: "working" })];
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { "cao.managed": "1" } }];
  watch.tick();

  // Transitions working -> done while waiting on CAO workers (even with agent.ask): no banner.
  fake.agents = [agent("t1", { status: "done" })];
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { ...CAO_SUPERVISOR, "agent.ask": "question" } }];
  watch.tick();
  assert.deepEqual(banners, []);

  // Urgent blocked / agent.stop / agent.mcp still alert even while cao.waiting="2".
  fake.agents = [agent("t1", { status: "blocked" })];
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: CAO_SUPERVISOR }];
  watch.tick();
  assert.equal(banners.length, 1);
  assert.match(banners[0].title, /needs you/);

  fake.agents = [agent("t1", { status: "done" })];
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { ...CAO_SUPERVISOR, "agent.mcp": "1" } }];
  watch.tick();
  assert.equal(banners.length, 2);
  assert.match(banners[1].title, /needs you/);

  fake.agents = [agent("t1", { status: "done" })];
  fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { ...CAO_SUPERVISOR, "agent.stop": "error" } }];
  watch.tick();
  assert.equal(banners.length, 3);
  assert.match(banners[2].title, /needs you/);

  // Workers finish -> supervisor works -> finishes without cao.waiting: alerts normally.
  fake.agents = [agent("t1", { status: "working" })];
  fake.terminals = [{ address: "t1", state: "live", turn: 2, labels: { "cao.managed": "1" } }];
  watch.tick();

  fake.agents = [agent("t1", { status: "done" })];
  watch.tick();
  assert.equal(banners.length, 4);
  assert.match(banners[3].title, /finished/);
});

test("asksInProse / waitsForYou / nextWaiting: skips prose questions on CAO-waiting supervisor, keeps blocked dialogs", () => {
  const ASK = { "agent.ask": "question" };
  assert.equal(asksInProse({ status: "done" }, { ...ASK, ...CAO_SUPERVISOR }), false);
  assert.equal(asksInProse({ status: "idle" }, { ...ASK, ...CAO_SUPERVISOR }), false);
  assert.equal(waitsForYou({ status: "done" }, { ...ASK, ...CAO_SUPERVISOR }), false);
  assert.equal(waitsForYou({ status: "blocked" }, CAO_SUPERVISOR), true);
  // Missing cao.managed="1" still counts as asking.
  assert.equal(asksInProse({ status: "done" }, { ...ASK, "cao.waiting": "2" }), true);

  fake.agents = [
    agent("t1", { status: "idle", focused: true }),
    agent("t2", { status: "done" }),
    agent("t3", { status: "blocked" }),
    agent("t4", { status: "done" }),
  ];
  fake.terminals = [
    { address: "t1", labels: {} },
    { address: "t2", labels: { ...ASK, ...CAO_SUPERVISOR } }, // skipped
    { address: "t3", labels: CAO_SUPERVISOR }, // blocked -> visited
    { address: "t4", labels: { ...ASK, "cao.waiting": "2" } }, // no cao.managed -> visited
  ];
  const visited = [];
  for (let i = 0; i < 3; i++) {
    nextWaiting();
    const to = fake.runs.at(-1)[1].terminal;
    visited.push(to);
    fake.agents = fake.agents.map((a) => ({ ...a, focused: a.address === to }));
  }
  assert.deepEqual(visited, ["t3", "t4", "t3"]);
});

test("Inbox + liveSigns: hides dirty/asking CAO-waiting supervisor, reacts to cao.waiting changes, and surfaces dirty tree on clear", async () => {
  setupAgents(
    [agent("t1", { status: "done" })],
    [{ address: "t1", state: "live", turn: 1, labels: { ...CAO_SUPERVISOR, "agent.ask": "question" } }],
  );
  fake.exec = (cmd, args) => {
    const joined = [cmd, ...(args ?? [])].join(" ");
    if (joined.includes("--show-toplevel")) return { stdout: "/home/test/code/app\n" };
    if (joined.includes("remote get-url origin")) return { stdout: "https://github.com/someone/app.git\n" };
    if (joined.includes("--shortstat")) return { stdout: " 2 files changed, 14 insertions(+), 3 deletions(-)\n" };
    if (joined.includes("ls-files")) return { stdout: "" };
    if (joined.includes("rev-parse --path-format=absolute --git-common-dir")) return { stdout: "/home/test/code/app/.git\n" };
    if (cmd === "hc" && args?.[0] === "read") return { stdout: "Delegated to workers." };
    return { stdout: "" };
  };

  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  inbox.scanLocal(cx);
  await flush();
  assert.deepEqual(inbox.local, [], "CAO-waiting supervisor stays out of Needs me");

  // liveSigns reacts to cao.waiting count changes and clearing.
  const sig2 = inbox.liveSigns(fake.panes).agents;
  fake.terminals[0].labels = { "cao.managed": "1", "cao.waiting": "1" };
  const sig1 = inbox.liveSigns(fake.panes).agents;
  assert.notEqual(sig1, sig2);

  // Urgent agent.mcp still surfaces even while cao.waiting="1".
  fake.terminals[0].labels = { "cao.managed": "1", "cao.waiting": "1", "agent.mcp": "1" };
  inbox.scanLocal(cx);
  await flush();
  assert.equal(inbox.local.length, 1);
  assert.equal(inbox.local[0].kind, "mcp");

  // Clearing cao.waiting (and mcp) changes liveSigns and surfaces the dirty git tree.
  fake.terminals[0].labels = { "cao.managed": "1" };
  const sig0 = inbox.liveSigns(fake.panes).agents;
  assert.notEqual(sig0, sig1);
  inbox.scanLocal(cx);
  await flush();
  assert.equal(inbox.local.length, 1);
  assert.equal(inbox.local[0].kind, "diff");
  assert.equal(inbox.local[0].files, 2);
  inbox.close();
});

test("closeHandedOff: keeps resting CAO supervisor while workers run, closes non-CAO terminal", () => {
  fake.agents = [agent("t1", { status: "done" }), agent("t2", { status: "idle" })];
  fake.terminals = [
    { address: "t1", state: "live", labels: { "cao.managed": "1", "cao.waiting": "1" } },
    { address: "t2", state: "live", labels: {} },
  ];
  closeHandedOff("t1", "t2");
  assert.equal(fake.notices.at(-1)?.title, "The previous agent was kept");
  assert.equal(fake.runs.some(([name]) => name === "pane.close"), false);

  // Without cao.managed="1", cao.waiting alone does not block closing.
  fake.notices.length = 0;
  fake.terminals[0].labels = { "cao.waiting": "1" };
  closeHandedOff("t1", "t2");
  assert.notEqual(fake.notices.at(-1)?.title, "The previous agent was kept");
});
