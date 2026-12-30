import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calls, fake, resetFake } from "./fake/herdr.mjs";
import { fakeHost, lateRun, openLate, tempHome } from "./fake/process.mjs";
import { readState, transaction } from "../runtime/store.mjs";
import { main } from "../runtime/cli.mjs";
import { OPENING_LABEL, REVIEWER_SESSION_LABEL } from "../lib/agent-wait.js";
import { SESSION_UUID } from "../lib/elsewhere.js";

beforeEach(resetFake);

const DIALOG = "Trust this folder?\n› 1. Trust and continue\n";
const tabNews = () => fake.runs.filter(([name]) => name === "tab.new").map(([, args]) => args);
const closed = () => fake.runs.filter(([name]) => name === "pane.close").map(([, args]) => args.pane);
const refuse = (...actions) => (payload) => (actions.includes(payload.action) ? { code: 1, output: { error: "state locked" } } : null);

// A run in a home of its own. `after` runs at each wait, with how many there were.
function setup(t, after = () => {}, more = {}) {
  const { home, appHome } = tempHome(t), task = lateRun(appHome, more);
  let waits = 0;
  fake.terminals = []; fake.agents = []; fake.panes = [];
  fake.exec = (cmd, args) => (cmd === "realpath" ? { code: 0, stdout: `/real${args.at(-1)}\n` } : cmd === "hc" && args[0] === "read" ? { code: 0, stdout: fake.screen ?? "" } : null);
  const host = fakeHost({ home, appHome, opens: "r-new", sleep: async () => { await new Promise((resolve) => setImmediate(resolve)); after(++waits); } });
  const openTab = host.openTab;
  host.openTab = async (asked) => { const made = await openTab(asked); terminal(made, asked.argv[4]); return made; };
  return { home, appHome, task, host, open: (options = {}) => openLate({ appHome, host, ...options }) };
}
const terminal = (address, mark, more = {}) => {
  fake.terminals.push({ address, cwd: "/w/run", state: "live", pid: 1, foreground: { pid: 1, argv: ["/bin/zsh"] }, labels: { [OPENING_LABEL]: mark }, ...more });
  fake.panes.push({ terminal: address, pane: `pane-${address}` });
};
const starts = (address = "r-new") => { if (!fake.agents.some((a) => a.address === address)) fake.agents.push({ address, status: "idle", tab_name: "Reviewer · feat-x" }); };

test("the agent in the terminal Herdr opened becomes the reviewer, not another in a tab of that name", async (t) => {
  const { task, open } = setup(t, (n) => { if (n === 2) starts(); });
  starts("r-other");
  let during;
  assert.deepEqual(await open({ answer: (payload) => { during = task().reviewerOpening; assert.equal(payload.action, "assign-reviewer"); return null; } }), { status: "opened" });
  assert.deepEqual([task().reviewer, task().waitsFor, task().reviewerOpening], [{ address: "r-new", label: "Codex" }, null, undefined]);
  const [made] = tabNews();
  assert.deepEqual([made.folder, made.name, made.argv[4]], ["/w/run", "Reviewer · feat-x", during.mark]);
  assert.deepEqual(closed(), []);
});

test("waiting for the reviewer reads its screen without history, which would hold the person's keys", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { open } = setup(t, (n) => { t.mock.timers.tick(1500); if (n === 6) starts(); });
  fake.screen = "Starting";
  assert.equal((await open()).status, "opened");
  const reads = calls(/^hc read /);
  assert.ok(reads.length > 1, "it was polled");
  assert.deepEqual([...new Set(reads)], ["hc read r-new --lines 0"]);
});

test("a sandbox that doesn't hold opens no tab, and an agent that ends keeps its terminal for the person to read", async (t) => {
  const weak = setup(t);
  fake.codexSandbox = () => ({ code: 0, stdout: "relevo-sandbox: it can read ~/.ssh\n", stderr: "" });
  assert.match((await weak.open()).error, /can read ~\/\.ssh/);
  assert.deepEqual([tabNews(), /can read ~\/\.ssh/.test(weak.task().reviewerOpenError), weak.task().waitsFor], [[], true, null]);
  assert.equal((await weak.open()).status, "stale", "it waits for Try again");

  resetFake();
  const ended = setup(t, () => { fake.terminals[0].state = "finished"; }, {});
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  ended.host.sleep = async () => { t.mock.timers.tick(3000); fake.terminals[0].state = "finished"; };
  const result = await ended.open();
  assert.deepEqual([result.status, closed()], ["failed", []]);
  assert.match(result.error, /its terminal ended/);
  assert.equal(ended.task().reviewerLeft, tabNews()[0].argv[4]);
  assert.equal(ended.task().reviewerOpening, undefined);
});

test("however many ask, one opens it; one whose process died is taken over, and its terminal closes first", async (t) => {
  const gate = Promise.withResolvers(), { appHome, task, host, open } = setup(t, () => starts());
  const openTab = host.openTab;
  host.openTab = async (asked) => { await gate.promise; return openTab(asked); };
  const first = open();
  assert.deepEqual(await open(), { status: "busy" });
  gate.resolve();
  assert.deepEqual([(await first).status, tabNews().length], ["opened", 1]);
  assert.deepEqual(await open(), { status: "stale" });

  fake.runs.length = 0;
  transaction(appHome, (doc) => { doc.tasks[0].reviewer = null; doc.tasks[0].reviewerOpening = { mark: "m-dead", opening: "a1:0", pid: spawnSync("true").pid, at: Date.now(), ask: null }; });
  terminal("r-dead", "m-dead");
  fake.agents = [];
  assert.equal((await open()).status, "opened");
  assert.deepEqual(fake.runs.map(([name]) => name), ["pane.close", "tab.new"]);
  assert.deepEqual([closed(), task().reviewer.address], [["pane-r-dead"], "r-new"]);
});

test("an opening past its time says so, and what was still waiting changes nothing after it", async (t) => {
  const late = Promise.withResolvers(), { task, host, open } = setup(t, () => starts());
  const openTab = host.openTab;
  host.openTab = async (asked) => { await late.promise; return openTab(asked); };
  const result = await open({ limitMs: 40 });
  assert.deepEqual([result.status, /^Codex did not open in /.test(result.error)], ["failed", true]);
  late.resolve();
  for (let i = 0; i < 20; i++) await null;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([task().reviewer, task().reviewerOpenError], [null, result.error]);
});

test("a failure that can't be saved leaves no terminal, unless it is in use, assigned or the state can't be read", async (t) => {
  const run = async (options, prepare = () => {}) => {
    resetFake();
    const env = setup(t, () => starts()), result = await env.open({ answer: (payload) => { prepare(payload, env); return refuse(...options.refuse)(payload); } });
    return [result.status, closed()];
  };
  const both = { refuse: ["assign-reviewer", "reviewer-open-failed"] };
  assert.deepEqual(await run(both), ["unsaved", ["pane-r-new"]]);
  assert.deepEqual(await run(both, () => { fake.terminals[0].foreground = { pid: 2, argv: ["vim"] }; }), ["unsaved", []]);
  assert.deepEqual(await run(both, () => { fake.agents.at(-1).status = "working"; }), ["unsaved", []]);
  assert.deepEqual(await run(both, (_p, { appHome }) => writeFileSync(join(appHome, "relevo-workflow", "state.json"), "{")), ["unsaved", []]);
  // Saved, but the answer was lost: the reviewer has its task.
  const assigned = (payload, { appHome }) => { if (payload.action === "assign-reviewer") transaction(appHome, (doc) => { doc.tasks[0].reviewer = { address: "r-new", label: "Codex" }; }); };
  assert.deepEqual(await run({ refuse: ["assign-reviewer"] }, assigned), ["stale", []]);
  // New work came in while it opened: this terminal reviews nothing.
  const moved = (payload, { appHome }) => { if (payload.action === "assign-reviewer") transaction(appHome, (doc) => { doc.tasks[0].attempts.push({ id: "a2", role: "executor", state: "completed" }); }); };
  assert.deepEqual(await run({ refuse: ["assign-reviewer"] }, moved), ["stale", ["pane-r-new"]]);
});

test("a saved reviewer whose coordinator did not start is opened, with what went wrong", async (t) => {
  const { appHome, open } = setup(t, () => starts());
  const result = await open({ answer: () => ({ code: 1, output: { saved: true, error: "hc unavailable" } }) });
  assert.deepEqual([result, closed()], [{ status: "opened", error: "hc unavailable" }, []]);
  assert.equal(readState(appHome).tasks[0].reviewerOpening, undefined);
});

test("its trust question waits in the task for a person, and is never answered here", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const asks = [], { task, host, open } = setup(t);
  let waits = 0;
  host.sleep = async () => {
    t.mock.timers.tick(5000);
    waits++;
    fake.screen = waits < 4 ? DIALOG : "";
    asks.push(task().reviewerOpening.ask);
    if (waits === 6) starts();
  };
  assert.equal((await open()).status, "opened");
  assert.ok(asks.includes("r-new"));
  assert.equal(asks.at(-1), null, "it goes once the question does");
  assert.deepEqual(calls(/^hc keys /), []);
});

test("a trust question the state couldn't take is saved at the next look, with its checkout", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { appHome, task, host, open } = setup(t), asks = [], file = join(appHome, "relevo-workflow", "state.json");
  let waits = 0, held = null;
  fake.screen = DIALOG;
  host.sleep = async () => {
    t.mock.timers.tick(5000);
    waits++;
    if (held) { writeFileSync(file, held); held = null; }
    const { ask, root } = task().reviewerOpening;
    asks.push(ask && root);
    if (waits === 2) { held = readFileSync(file, "utf8"); writeFileSync(file, "{"); }
    if (waits === 5) { fake.screen = ""; starts(); }
  };
  assert.equal((await open()).status, "opened");
  assert.ok(asks.includes("/real/w/run"), JSON.stringify(asks));
});

test("a task that ended while its reviewer opened gets none, and its terminal closes", async (t) => {
  for (const state of ["cancelled", "accepted"]) {
    resetFake();
    const { appHome, task, open } = setup(t, () => { starts(); transaction(appHome, (doc) => { doc.tasks[0].state = state; doc.engine.enabled = false; }); });
    assert.equal((await open()).status, "stale");
    assert.deepEqual([task().reviewer, readState(appHome).engine.enabled, closed()], [null, false, ["pane-r-new"]]);
  }
});

test("the panel's command opens it and answers with the saved state", async (t) => {
  const { appHome, host } = setup(t, () => starts());
  const ask = (opening) => main(["--home", appHome, "command", JSON.stringify({ action: "open-reviewer", taskId: "t1", opening })], { host: () => host, ensureEngine: async () => {}, engineRunning: () => true });
  assert.deepEqual((await ask("older:0")).output.result, { status: "stale" });
  const { code, output } = await ask("a1:0");
  assert.deepEqual([code, output.result, output.doc.tasks[0].reviewer.address], [0, { status: "opened" }, "r-new"]);
});

test("an opening past its time stops looking at its terminal, so it can press nothing there", async (t) => {
  let looks = 0;
  const { host, open } = setup(t), look = host.look;
  host.look = async (address) => { looks++; return look(address); };
  assert.equal((await open({ limitMs: 60 })).status, "failed");
  await new Promise((resolve) => setImmediate(resolve));
  const then = looks;
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(then > 0);
  assert.equal(looks, then);
});

test("a Claude late reviewer passes --session-id, labels OPENING_LABEL at argv[4] plus account and reviewer-session, and keeps disableAllHooks", async (t) => {
  const { task, open } = setup(t, (n) => { if (n === 2) starts(); }, { reviewLater: { account: "personal", label: "Personal" } });
  let during;
  assert.deepEqual(await open({ answer: (payload) => { during = task().reviewerOpening; return null; } }), { status: "opened" });
  const [made] = tabNews();
  assert.equal(made.argv[0], "sh");
  assert.equal(made.argv[4], during.mark, "OPENING_LABEL value remains at argv[4]");
  assert.equal(made.argv[5], "personal");
  assert.match(made.argv[6], SESSION_UUID);
  assert.match(made.argv[2], new RegExp(`${OPENING_LABEL}="\\$1" agent\\.account="\\$2" ${REVIEWER_SESSION_LABEL}="\\$3"`));
  const sidIdx = made.argv.indexOf("--session-id");
  assert.ok(sidIdx > 0 && made.argv[sidIdx + 1] === made.argv[6]);
  assert.equal(JSON.parse(made.argv[made.argv.indexOf("--settings") + 1]).disableAllHooks, true);
});
