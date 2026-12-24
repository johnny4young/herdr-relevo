// Feature-detected terminalRows / terminal.send_key IO, hc fallbacks, and setSharedIfChanged guard.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { calls, fake, resetFake, setFakeCap } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";

const { hasAttachedView, readTerminalRows, readTerminalTail, sendSingleKey } = await import("../terminal-io.js");
const { setSharedIfChanged } = await import("../shared-state.js");
const { trustKeys, ownFolderKeys } = await import("../run-launch.js");
const { codexUpdatePrompt, WorkflowRuns } = await import("../workflow-runs.js");

const toRows = (lines) => lines.map((line) => ({
  cells: [...line].map((ch) => ({ text: ch, wide: false })),
  wrapped: false,
}));

beforeEach(resetFake);

test("readTerminalTail falls back to hc read when terminalRows is absent (herdr <= 0.1.18)", async () => {
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "read" ? { code: 0, stdout: "❯ Yes, I trust this folder\n" } : null);
  assert.equal(hasAttachedView("t1"), false);
  assert.equal(readTerminalRows("t1"), null);
  const out = await readTerminalTail("t1", 30);
  assert.deepEqual(trustKeys(out), ["enter"]);
  assert.equal(calls(/^hc read t1 --lines 0$/).length, 1);
});

test("readTerminalTail uses terminalRows fast path without spawning hc read when attached", async () => {
  const screen = [
    "Adding a new directory",
    "/home/test/.config/herdr-app/relevo-workflow/reports",
    "❯ Yes, add it",
    "", "", "", "", "",
  ];
  setFakeCap("terminalRows", (_addr, from, count) => ({
    total: screen.length,
    rows: count === 0 ? [] : toRows(screen.slice(from, from + count)),
  }));
  fake.panes = [{ pane: "p1", terminal: "t1", scroll: { total: screen.length, offset: 0, len: screen.length, from_bottom: 0 } }];
  assert.equal(hasAttachedView("t1"), true);
  const out = await readTerminalTail("t1", 30);
  assert.deepEqual(ownFolderKeys(out, "/home/test/.config/herdr-app/relevo-workflow/reports"), ["enter"]);
  assert.equal(calls(/^hc read/).length, 0, "no hc read subprocess spawned");
});

test("readTerminalTail reads the screen plus `lines` of history, like hc read, and asks hc for the screen alone when its size is unknown", async () => {
  const history = Array.from({ length: 100 }, (_, i) => (i === 10 ? "❯ Yes, I trust this folder" : `old ${i}`));
  const all = [...history, "⏺ Working on it", "❯ "];
  setFakeCap("terminalRows", (_addr, from, count) => ({ total: all.length, rows: toRows(all.slice(from, from + count)) }));
  fake.panes = [{ pane: "p1", terminal: "t1", scroll: { total: all.length, offset: all.length - 2, len: 2, from_bottom: 0 } }];
  const out = await readTerminalTail("t1", 30);
  assert.equal(out.split("\n").length, 32);
  assert.equal(trustKeys(out), null, "an answered prompt far up in history is not read");

  fake.panes = [{ pane: "p1", terminal: "t1", scroll: null }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "read" ? { code: 0, stdout: "alt screen" } : null);
  assert.equal(await readTerminalTail("t1", 30), "alt screen");
  assert.equal(calls(/^hc read t1 --lines 0$/).length, 1);
});

test("a full-screen agent is never asked for history, which would hold the person's keys", async () => {
  const asked = [];
  const read = async (history) => { asked.push(history); return "screen"; };
  fake.panes = [{ pane: "p1", terminal: "t1", scroll: null }];
  assert.equal(await readTerminalTail("t1", 20, read), "screen");
  assert.equal(await readTerminalTail("no-pane", 20, read), "screen");
  fake.panes = [{ pane: "p1", terminal: "t1", scroll: { total: 80, offset: 40, len: 40, from_bottom: 0 } }];
  assert.equal(await readTerminalTail("t1", 20, read), "screen");
  assert.deepEqual(asked, [0, 0, 20], "history only on a normal screen");
});

test("readTerminalTail falls back to hc read when terminalRows returns null or only blank rows", async () => {
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "read" ? { code: 0, stdout: "fallback text" } : null);
  fake.panes = [{ pane: "p1", terminal: "t1", scroll: { total: 4, offset: 0, len: 4, from_bottom: 0 } }];
  setFakeCap("terminalRows", () => null);
  assert.equal(hasAttachedView("t1"), false);
  assert.equal(await readTerminalTail("t1", 20), "fallback text");

  setFakeCap("terminalRows", (_addr, _from, count) => ({
    total: 4,
    rows: count === 0 ? [] : toRows(["", "   ", "", ""]),
  }));
  assert.equal(hasAttachedView("t1"), true);
  assert.equal(readTerminalRows("t1"), null, "blank-only screen returns null to trigger fallback");
  assert.equal(await readTerminalTail("t1", 20), "fallback text");
  assert.equal(calls(/^hc read t1 --lines 20$/).length, 2);
});

test("sendSingleKey dispatches terminal.send_key when attached and returns false otherwise", () => {
  assert.equal(sendSingleKey("t1", "esc"), false);
  assert.equal(fake.runs.length, 0);

  setFakeCap("terminalRows", () => ({ total: 5, rows: [] }));
  assert.equal(sendSingleKey("t1", "esc"), true);
  assert.deepEqual(fake.runs, [["terminal.send_key", { keys: "escape", terminal: "t1" }]]);
  assert.equal(sendSingleKey("t1", "unknown-combo"), false);
});

test("skipUpdatePrompts presses esc once per terminal and checks only the screen before falling back to hc keys", async () => {
  const update = [
    "Update available · 0.167.0 → 0.167.1",
    "› 1. Update now",
    "  2. Skip",
    "  enter continue · esc skip",
  ];
  assert.equal(codexUpdatePrompt(update.join("\n")), true);
  // After esc the prompt lingers in history above a fresh screen: that counts as dismissed.
  let lines = update;
  setFakeCap("terminalRows", (_addr, from, count) => ({ total: lines.length, rows: toRows(lines.slice(from, from + count)) }));
  fake.panes = [{ pane: "p1", terminal: "t1", scroll: { total: 4, offset: 0, len: 4, from_bottom: 0 } }];
  const cx = fakeCx();
  cx.sleep = async () => { lines = [...update, "", "› Ask Codex", "", ""]; };
  const host = new WorkflowRuns();
  const launch = { worktree: { path: "/wt" } };
  fake.terminals = [{ address: "t1", cwd: "/wt" }];
  host.skipUpdatePrompts(launch, {}, cx);
  await flush();
  assert.deepEqual(fake.runs, [["terminal.send_key", { keys: "escape", terminal: "t1" }]]);
  assert.equal(calls(/^hc keys/).length, 0);
  assert.equal(launch.skipped.has("t1"), true);

  // send_key reports nothing; a prompt still on the screen gets one esc through hc keys.
  lines = update;
  const cx2 = fakeCx();
  fake.runs = [];
  fake.terminals = [{ address: "t2", cwd: "/wt" }];
  fake.panes = [{ pane: "p2", terminal: "t2", scroll: { total: 4, offset: 0, len: 4, from_bottom: 0 } }];
  const launch2 = { worktree: { path: "/wt" } };
  host.skipUpdatePrompts(launch2, {}, cx2);
  await flush();
  assert.equal(fake.runs.length, 1);
  assert.equal(calls(/^hc keys t2 esc$/).length, 1);
  assert.equal(launch2.skipped.has("t2"), true);

  // Without an attached view, hc keys alone.
  resetFake();
  fake.terminals = [{ address: "t3", cwd: "/wt" }];
  fake.exec = (cmd, args) => ({ code: 0, stdout: args[0] === "read" ? update.join("\n") : "" });
  const launch3 = { worktree: { path: "/wt" } };
  host.skipUpdatePrompts(launch3, {}, fakeCx());
  await flush();
  assert.equal(fake.runs.length, 0);
  assert.equal(calls(/^hc keys t3 esc$/).length, 1);
  assert.equal(launch3.skipped.has("t3"), true);
});

test("setSharedIfChanged suppresses identical primitive, null/undefined, and object writes", () => {
  assert.equal(setSharedIfChanged("relevo.runs.launch", null), false, "undefined -> null is a no-op");
  assert.deepEqual(fake.sharedWrites, []);

  assert.equal(setSharedIfChanged("relevo.goals.mode", false), true);
  assert.equal(setSharedIfChanged("relevo.goals.mode", false), false);
  assert.equal(setSharedIfChanged("relevo.goals.mode", true), true);

  assert.equal(setSharedIfChanged("relevo.clis", { claude: true, codex: false }), true);
  assert.equal(setSharedIfChanged("relevo.clis", { claude: true, codex: false }), false);
  assert.equal(setSharedIfChanged("relevo.clis", { claude: true, codex: true }), true);
  assert.deepEqual(fake.sharedWrites, ["relevo.goals.mode", "relevo.goals.mode", "relevo.clis", "relevo.clis"]);
});
