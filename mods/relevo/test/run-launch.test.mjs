// A run's agent opens on this computer, so finding it never picks another machine's tab of the same name.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { calls, fake, resetFake } from "./fake/herdr.mjs";

const { openAgent, restrictedFolderKeys, trustKeys } = await import("../run-launch.js");

// Codex 0.179.0's dialog at 80 and 110 columns.
const restrictedScreen = (...prose) => ["", "  Folder access", "  /w/app", "", ...prose.map((line) => `  ${line}`), "",
  "› 1. Open restricted", "  2. Back to Agent Command Center", "", "  enter continue · esc back · ⌃c quit"].join("\n");
const RESTRICTED_SCREEN = restrictedScreen(
  "Config, hooks, and exec policies from untrusted folders stay disabled.",
  "Trusted project folders can still contribute settings. Skills still load,",
  "and tools follow your permission settings. Opening will not change saved",
  "trust.",
);
const RESTRICTED_110 = restrictedScreen(
  "Config, hooks, and exec policies from untrusted folders stay disabled. Trusted project folders can still",
  "contribute settings. Skills still load, and tools follow your permission settings. Opening will not change",
  "saved trust.",
);

const TRUST_SCREEN = [
  "Trust this folder?",
  "› 1. Trust and continue",
].join("\n");

beforeEach(() => resetFake());

test("the agent a run waits for is this computer's, even when another machine has the same tab in the same folder", async () => {
  const tab = "Writer · fix-login", folder = "/w/app";
  fake.agents = [{ address: "box/t9", tab_name: tab, status: "idle" }];
  fake.terminals = [{ address: "box/t9", cwd: folder, state: "live" }];
  let ticks = 0;
  const cx = { sleep: async () => {
    if (++ticks === 2) {
      fake.agents.push({ address: "t3", tab_name: tab, status: "idle" });
      fake.terminals.push({ address: "t3", cwd: folder, state: "live" });
    }
  } };
  const found = await openAgent({ name: "app", folder, tab, argv: ["claude"], label: "Writer", ask: () => {}, cx });
  assert.equal(found.address, "t3");
  assert.equal(ticks, 2, "box/t9 was never taken for it");
});

test("restrictedFolderKeys matches only Codex's safe Open restricted dialog, never Trust this folder", () => {
  assert.deepEqual(restrictedFolderKeys(RESTRICTED_SCREEN), ["enter"]);
  assert.deepEqual(restrictedFolderKeys(RESTRICTED_110), ["enter"]);
  assert.equal(restrictedFolderKeys(TRUST_SCREEN), null);
  assert.equal(restrictedFolderKeys("Folder access\n› 1. Open restricted"), null, "requires untrusted + no-save text");
  assert.equal(restrictedFolderKeys(""), null);
  assert.equal(trustKeys(RESTRICTED_SCREEN), null);
  assert.deepEqual(trustKeys(TRUST_SCREEN), ["enter"]);
});

test("openAgent with restricted: true sends enter once on Open restricted without asking to trust", async () => {
  const tab = "Reviewer · fix-login", folder = "/w/app";
  fake.spaces = [{ id: "s1", tabs: [{ id: "tab1", name: tab }] }];
  fake.panes = [{ terminal: "t5", tab: "tab1" }];
  fake.terminals = [{ address: "t5", cwd: folder, state: "live" }];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: RESTRICTED_SCREEN };
    return { code: 0, stdout: "" };
  };
  const asked = [];
  let ticks = 0;
  const cx = { sleep: async () => {
    ticks += 1;
    if (ticks === 3) fake.agents.push({ address: "t5", tab_name: tab, status: "idle" });
  } };
  const found = await openAgent({
    name: "app", folder, tab, argv: ["codex"], label: "Reviewer",
    ask: (trust) => asked.push(trust), cx, restricted: true, autoPromptMs: 0, trustPromptMs: 0,
  });
  assert.equal(found.address, "t5");
  assert.deepEqual(asked, []);
  assert.deepEqual(calls(/^hc keys /), ["hc keys t5 enter"], "enter sent once across two matching tail reads");
});

test("a lost Enter on Open restricted goes again, only while the dialog is on screen, and a dialog that stays is named", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const tab = "Reviewer · fix-login", folder = "/w/app";
  fake.spaces = [{ id: "s1", tabs: [{ id: "tab1", name: tab }] }];
  fake.panes = [{ terminal: "t5", tab: "tab1" }];
  fake.terminals = [{ address: "t5", cwd: folder, state: "live" }];
  let sent = [], ticks = 0, code = () => 0, shown = () => true;
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "keys") { sent.push(ticks); return { code: code(), stdout: "" }; }
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: args.at(-1) === "0" && !shown() ? "Update available" : RESTRICTED_SCREEN };
    return { code: 0, stdout: "" };
  };
  const open = async (waitMs, error = /did not start in .*: it stopped at Codex's Folder access question$/) => {
    sent = []; ticks = 0;
    await assert.rejects(openAgent({ name: "app", folder, tab, argv: ["codex"], label: "Reviewer", ask: () => {}, restricted: true, waitMs,
      cx: { sleep: async (ms) => { ticks += 1; t.mock.timers.tick(ms); } } }), error);
    return sent;
  };
  assert.deepEqual(await open(12000), [2, 5, 8], "again every few seconds");
  code = () => (sent.length === 1 ? 1 : 0);
  assert.deepEqual(await open(6000), [2, 3], "a failed send goes again at once");
  code = () => 0;
  shown = () => ticks < 4;
  assert.deepEqual(await open(12000, /did not start in Reviewer · fix-login$/), [2], "never on what replaced the dialog, even with it still in the history");
});

test("openAgent with default restricted: false never confirms Open restricted for writers", async () => {
  const tab = "Writer · fix-login", folder = "/w/app";
  fake.spaces = [{ id: "s1", tabs: [{ id: "tab1", name: tab }] }];
  fake.panes = [{ terminal: "t6", tab: "tab1" }];
  fake.terminals = [{ address: "t6", cwd: folder, state: "live" }];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: RESTRICTED_SCREEN };
    return { code: 0, stdout: "" };
  };
  const asked = [];
  let ticks = 0;
  const cx = { sleep: async () => {
    ticks += 1;
    if (ticks === 3) fake.agents.push({ address: "t6", tab_name: tab, status: "idle" });
  } };
  const found = await openAgent({
    name: "app", folder, tab, argv: ["codex"], label: "Writer",
    ask: (trust) => asked.push(trust), cx, autoPromptMs: 0, trustPromptMs: 0,
  });
  assert.equal(found.address, "t6");
  assert.deepEqual(calls(/^hc keys /), []);
  assert.deepEqual(asked, [null, null]);
});
