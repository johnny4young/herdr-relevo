// A run's agent opens on this computer, so finding it never picks another machine's tab of the same name.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { calls, fake, resetFake } from "./fake/herdr.mjs";

const { openAgent, restrictedFolderKeys, trustKeys } = await import("../run-launch.js");

const RESTRICTED_SCREEN = [
  "Folder access",
  "Config, hooks, and exec policies from untrusted folders stay disabled.",
  "Opening will not change saved trust.",
  "› 1. Open restricted",
].join("\n");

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
