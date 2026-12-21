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
  assert.equal(calls(/^hc read t1 --lines 30$/).length, 1);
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
  assert.equal(hasAttachedView("t1"), true);
  const out = await readTerminalTail("t1", 30);
  assert.deepEqual(ownFolderKeys(out, "/home/test/.config/herdr-app/relevo-workflow/reports"), ["enter"]);
  assert.equal(calls(/^hc read/).length, 0, "no hc read subprocess spawned");
});

test("readTerminalTail falls back to hc read when terminalRows returns null or only blank rows", async () => {
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "read" ? { code: 0, stdout: "fallback text" } : null);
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

test("skipUpdatePrompts uses terminal.send_key when confirmed dismissed, and falls back to hc keys when prompt stays", async () => {
  const update = [
    "Update available · 0.167.0 → 0.167.1",
    "› 1. Update now",
    "  2. Skip",
    "  enter continue · esc skip",
  ];
  assert.equal(codexUpdatePrompt(update.join("\n")), true);

  let dismissed = false;
  setFakeCap("terminalRows", (_addr, from, count) => {
    const lines = dismissed ? ["❯ ready"] : update;
    return { total: lines.length, rows: count === 0 ? [] : toRows(lines.slice(from, from + count)) };
  });
  const cx = fakeCx();
  cx.sleep = async () => { dismissed = true; };
  const host = new WorkflowRuns();
  const launch = { worktree: { path: "/wt" } };
  fake.terminals = [{ address: "t1", cwd: "/wt" }];
  host.skipUpdatePrompts(launch, {}, cx);
  await flush();
  assert.deepEqual(fake.runs, [["terminal.send_key", { keys: "escape", terminal: "t1" }]]);
  assert.equal(calls(/^hc keys/).length, 0, "no hc keys needed once re-read confirms dismissal");
  assert.equal(launch.skipped.has("t1"), true);

  // Now simulate terminal.send_key NOT dismissing the prompt (e.g. unfocused tab): falls back to hc keys.
  resetFake();
  setFakeCap("terminalRows", (_addr, from, count) => ({
    total: update.length,
    rows: count === 0 ? [] : toRows(update.slice(from, from + count)),
  }));
  const cx2 = fakeCx();
  cx2.sleep = async () => {};
  fake.terminals = [{ address: "t2", cwd: "/wt" }];
  const launch2 = { worktree: { path: "/wt" } };
  fake.exec = () => ({ code: 1, stderr: "detached" });
  host.skipUpdatePrompts(launch2, {}, cx2);
  await flush();
  assert.equal(calls(/^hc keys t2 esc$/).length, 1);
  assert.equal(launch2.skipped.has("t2"), false, "failed hc keys does not mark terminal skipped");

  // Retry succeeds via hc keys -> marks skipped.
  launch2.readAt = 0;
  fake.exec = () => ({ code: 0, stdout: "" });
  host.skipUpdatePrompts(launch2, {}, cx2);
  await flush();
  assert.equal(launch2.skipped.has("t2"), true);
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
