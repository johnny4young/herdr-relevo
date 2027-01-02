// A supervisor of AWS CLI Agent Orchestrator that rests while its workers run, in Agents, alerts, Reviews and handoff.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, setFakeCap } from "./fake/herdr.mjs";
import { fakeCx, find, flush, spinners, text } from "./fake/ui.mjs";

const { default: Agents } = await import("../../relevo-agents/main.js");
const { AGENT_CONTEXT } = await import("../usage-scan.js");
const { AgentWatch, resetAlertsForTest } = await import("../alerts.js");
const { Inbox } = await import("../inbox.js");
const { closeHandedOff } = await import("../handoff.js");
const { caoWait } = await import("../lib/cao.js");

const WAITING = { "cao.managed": "1", "cao.terminal_id": "c1c1c1c1", "cao.waiting": "2" };
const WORKER = { address: "w1", state: "live", labels: { "cao.managed": "1", "cao.terminal_id": "d2d2d2d2", "cao.caller": "c1c1c1c1" } };
const AGY_ASKS = { provider: "agy", model: "gemini", context: 1000, at: 1, question: "Which one?" };
const agent = (address, status) => ({
  address, status, pane: `p-${address}`, tab: `tb-${address}`, title: address, tab_name: address, space: "sp1", space_name: "app",
  program: { key: "claude", name: "claude", agent: true }, seq: 1, pinned: false, focused: false, cwd: "/home/test/code/app",
});

// rows: [address, status, labels]; the worker's terminal is open too.
function show(...rows) {
  fake.agents = rows.map(([address, status]) => agent(address, status));
  fake.terminals = rows.map(([address, , labels]) => ({ address, state: "live", turn: 1, labels })).concat(WORKER);
  fake.panes = fake.agents.map((a) => ({ pane: a.pane, terminal: a.address, tab: a.tab, title: a.title, cwd: a.cwd, branch: "feat/cao", program: a.program }));
  fake.spaces = [{ id: "sp1", name: "app", active: true, tabs: fake.agents.map((a) => ({ id: a.tab, name: a.tab_name, named: true })) }];
}

beforeEach(() => {
  resetFake();
  resetAlertsForTest();
  for (const key of ["changed", "pins", "since", "launched"]) localStorage.removeItem(key);
});

test("caoWait: only a resting supervisor with a valid count and a worker open here, and nothing for you first", () => {
  const says = (labels, status = "done", { worker = WORKER, context } = {}) =>
    caoWait({ address: "t1", status }, new Map([["t1", { address: "t1", state: "live", labels }], ["w1", worker]]), context);
  assert.equal(says(WAITING), "waiting on 2 workers");
  assert.equal(says({ ...WAITING, "cao.waiting": "1" }, "idle"), "waiting on 1 worker");
  for (const status of ["working", "blocked"]) assert.equal(says(WAITING, status), null, status);
  for (const key of ["agent.ask", "agent.mcp", "agent.stop"]) assert.equal(says({ ...WAITING, [key]: "x" }), null, key);
  assert.equal(says(WAITING, "done", { context: AGY_ASKS }), null, "Antigravity's question has no label");
  for (const labels of [undefined, { "cao.waiting": "2" }, { ...WAITING, "cao.managed": "0" }]) assert.equal(says(labels), null);
  for (const count of [undefined, "", "0", "-1", "01", "1000", "2 workers"]) assert.equal(says({ ...WAITING, "cao.waiting": count }), null, count);
  // A count a stopped cao-server left behind.
  for (const worker of [{ ...WORKER, state: "exited" }, { ...WORKER, labels: { ...WORKER.labels, "cao.caller": "other" } }]) assert.equal(says(WAITING, "done", { worker }), null);
  const { "cao.terminal_id": _, ...unnamed } = WAITING;
  assert.equal(says(unnamed, "done", { worker: { ...WORKER, labels: {} } }), null);
});

test("Agents: a resting supervisor is under Working; one at work keeps its activity and quiet chip", async () => {
  show(["t1", "done", WAITING], ["t2", "idle", WAITING], ["t3", "working", WAITING], ["t4", "blocked", WAITING], ["t5", "done", {}], ["t6", "done", WAITING]);
  fake.stored[AGENT_CONTEXT] = { t3: { model: "claude-opus-4-6", context: 120000, ttl: 3600, at: 1, doing: "editing auth.js", quietSince: Date.now() - 6 * 60000 }, t6: AGY_ASKS };
  const view = new Agents(), cx = fakeCx();
  view.init({}, cx);
  await flush();
  const ui = view.render(cx);
  assert.equal(text(find(ui, "sec-flight")), "WORKING 3");
  assert.equal(text(find(ui, "sec-me")), "NEEDS ME 1");
  assert.equal(text(find(ui, "sec-done")), "DONE 2");
  assert.equal(find(ui, "sec-idle"), null);
  for (const address of ["t1", "t2"]) {
    assert.equal(text(find(ui, `what-${address}`)), "waiting on 2 workers");
    assert.equal(spinners(find(ui, `line-${address}`)), 1);
  }
  assert.equal(text(find(ui, "what-t3")), "editing auth.js");
  assert.match(text(find(ui, "quiet-t3")), /quiet 6m/);
  view.close();
});

test("AgentWatch: resting while workers run is no finish; its question and the real finish alert", () => {
  fake.window = { active: false, visible: true, platform: "macos" };
  const banners = [], watch = new AgentWatch();
  setFakeCap("systemNotify", ({ title }) => banners.push(title));
  const step = (status, labels) => { show(["t1", status, labels]); watch.tick(); };
  step("working", WAITING);
  step("done", WAITING);
  assert.deepEqual(banners, []);
  step("working", WAITING);
  step("done", { ...WAITING, "agent.ask": "question" });
  assert.deepEqual(banners.splice(0), ["t1 needs you"]);
  step("working", { "cao.managed": "1" });
  step("done", { "cao.managed": "1" });
  assert.deepEqual(banners.splice(0), ["t1 finished"]);
  step("working", WAITING);
  show(["t1", "done", WAITING]);
  fake.terminals.pop();
  watch.tick();
  assert.deepEqual(banners, ["t1 finished"], "no worker is open, so the count is a leftover");
});

test("Reviews: no uncommitted-changes card while workers run, its question shows, and the card comes once they are back", async () => {
  fake.exec = (cmd, args) => {
    const line = [cmd, ...(args ?? [])].join(" ");
    if (line.includes("--show-toplevel")) return { stdout: "/home/test/code/app\n" };
    if (line.includes("remote get-url origin")) return { stdout: "https://github.com/someone/app.git\n" };
    if (line.includes("--shortstat")) return { stdout: " 2 files changed, 14 insertions(+), 3 deletions(-)\n" };
    if (line.includes("--git-common-dir")) return { stdout: "/home/test/code/app/.git\n" };
    return { stdout: "" };
  };
  show(["t1", "done", WAITING]);
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  const scan = async (labels) => {
    fake.terminals[0].labels = labels;
    inbox.scanLocal(cx);
    await flush();
    return inbox.local.map((x) => x.kind);
  };
  assert.deepEqual(await scan(WAITING), []);
  const waiting = inbox.liveSigns(fake.panes).agents;
  assert.deepEqual(await scan({ ...WAITING, "agent.ask": "question" }), ["asked"]);
  assert.deepEqual(await scan({ "cao.managed": "1" }), ["diff"]);
  assert.notEqual(inbox.liveSigns(fake.panes).agents, waiting, "the change asks for a new scan");
  inbox.close();
});

test("closeHandedOff: a handed-off supervisor can be closed, so its workers' replies don't wake a second one", () => {
  show(["t1", "done", WAITING], ["t2", "idle", {}]);
  closeHandedOff("t1", "t2");
  assert.deepEqual(fake.runs.at(-1), ["tab.close", { id: "tb-t1", confirmed: true }]);
});
