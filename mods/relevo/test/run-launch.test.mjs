// A run's agent opens on this computer, so finding it never picks another machine's tab of the same name.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { calls, fake, resetFake } from "./fake/herdr.mjs";

const { RUN_LAUNCH, answerTrust, openAgent, restrictedFolderKeys, trustKeys } = await import("../run-launch.js");
const { PROVIDERS } = await import("../lib/providers.js");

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

test("answerTrust re-checks Codex reviewer with afterTrust, deduplicates concurrent calls, retries after refusal, and guards vanished prompts", async () => {
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} });
  const reviewer = { key: "codex", args, root: "/w/app" };
  let screen = TRUST_SCREEN;
  fake.exec = (cmd, argv) => (cmd === "hc" && argv[0] === "read" ? { code: 0, stdout: screen } : { code: 0, stdout: "" });

  // 1. TOCTOU refusal sends zero keys and rethrows; trustInFlight is cleared so a subsequent clean retry succeeds.
  fake.codexConfigCheck = () => ({ code: 0, stdout: `${JSON.stringify({ realCwd: "/w/app", trustLevel: "trusted", layers: [{ type: "project", disabledReason: null }] })}\n`, stderr: "" });
  await assert.rejects(answerTrust({ address: "t1", reviewer }), /project config/);
  assert.deepEqual(calls(/^hc keys /), []);

  // 2. Concurrent double-click deduplicates checkReviewerSandbox and hc keys.
  let checks = 0;
  let release;
  fake.codexConfigCheck = () => {
    checks += 1;
    return new Promise((resolve) => { release = resolve; });
  };
  const p1 = answerTrust({ address: "t1", reviewer });
  const p2 = answerTrust({ address: "t1", reviewer });
  await new Promise((r) => setImmediate(r));
  release({ code: 0, stdout: `${JSON.stringify({ realCwd: "/w/app", trustLevel: "trusted", layers: [] })}\n`, stderr: "" });
  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(checks, 1, "concurrent answerTrust calls share one re-check");
  assert.deepEqual(calls(/^hc keys /), ["hc keys t1 enter"], "only one key sequence sent");

  // 3. Prompt disappears while async re-check is running -> returns false and sends zero keys.
  fake.execs = [];
  fake.codexConfigCheck = () => {
    screen = "Codex is ready";
    return { code: 0, stdout: `${JSON.stringify({ realCwd: "/w/app", trustLevel: "trusted", layers: [] })}\n`, stderr: "" };
  };
  screen = TRUST_SCREEN;
  assert.equal(await answerTrust({ address: "t2", reviewer }), false);
  assert.deepEqual(calls(/^hc keys /), [], "no keys typed into a live agent");

  // 4. Non-Codex reviewer and writer trust (string address) pass without blocking.
  fake.execs = [];
  screen = " ❯ Yes, I trust this folder\n";
  assert.equal(await answerTrust({ address: "t3", reviewer: { key: "personal", args: [], root: "/w/app" } }), true);
  assert.equal(await answerTrust("t4"), true);
  assert.deepEqual(calls(/^hc keys /), ["hc keys t3 enter", "hc keys t4 enter"]);
});

test("openReviewer, startDeepReview, and askSecondOpinion attach reviewer metadata to RUN_LAUNCH.trust", async () => {
  const { openReviewer } = await import("../run-launcher.js");
  const { startDeepReview } = await import("../deep-review.js");
  const { askSecondOpinion } = await import("../second-opinion.js");
  const seen = [];

  // Record every non-null RUN_LAUNCH.trust written by openAgent's ask callback.
  const runCase = async (tab, folder, runFn) => {
    resetFake();
    fake.spaces = [{ id: "s1", tabs: [{ id: "tab1", name: tab }] }];
    fake.panes = [{ terminal: "t9", tab: "tab1" }];
    fake.terminals = [{ address: "t9", cwd: folder, state: "live" }, { address: "w1", cwd: "/work/app", labels: { "agent.account": "personal" } }];
    fake.exec = (cmd, argv) => {
      if (cmd === "hc" && argv[0] === "read") return { code: 0, stdout: TRUST_SCREEN };
      if (/cli\.mjs$/.test(argv?.[0] ?? "")) {
        const { action } = JSON.parse(argv.at(-1));
        if (action === "prepare-review") return { code: 0, stdout: JSON.stringify({ result: { path: folder, base: "a".repeat(40), created: false } }) };
        if (action === "prepare-snapshot-review") return { code: 0, stdout: JSON.stringify({ result: { path: folder, base: "a".repeat(40), source: "/work/app" } }) };
        return { code: 0, stdout: JSON.stringify({ result: { taskId: "k1" }, saved: true }) };
      }
      return { code: 0, stdout: "" };
    };
    let ticks = 0;
    const origSleep = async () => {
      ticks += 1;
      if (ticks === 2 && fake.stored[RUN_LAUNCH]?.trust) seen.push(fake.stored[RUN_LAUNCH].trust);
      if (ticks === 2) fake.agents.push({ address: "t9", tab_name: tab, status: "idle" });
    };
    // Fast-forward Date.now() past trustPromptMs (8000ms) on tick 1.
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const cx = { sleep: async () => { fakeNow += 9000; await origSleep(); } };
      await runFn(cx);
    } finally {
      Date.now = realNow;
    }
  };

  await runCase("Reviewer · feat-x", "/w/run", (cx) =>
    openReviewer({ id: "task1", goalId: "g1", root: "/w/run", worktree: { branch: "run/feat-x" }, reviewLater: { account: "codex", label: "Codex" } }, cx));
  await runCase("app#7 · review 1 Codex · gpt-6-luna high", "/w/deep", (cx) =>
    startDeepReview({ repo: "me/app", number: 7, url: "https://github.com/me/app/pull/7", title: "Fix", headRefOid: "b".repeat(40), headRefName: "feat/x", baseRefName: "main" }, "/work/app", cx, [{ account: "codex", model: "", effort: "high" }]));
  await runCase("app · second opinion", "/w/snap", (cx) =>
    askSecondOpinion({ address: "w1", name: "Writer" }, "/work/app", cx));

  assert.equal(seen.length, 3);
  for (const [entry, expectedRoot] of [[seen[0], "/w/run"], [seen[1], "/w/deep"], [seen[2], "/w/snap"]]) {
    assert.equal(entry.address, "t9");
    assert.equal(entry.reviewer?.key, "codex");
    assert.equal(entry.reviewer?.root, expectedRoot);
    assert.ok(Array.isArray(entry.reviewer?.args) && entry.reviewer.args.length > 0);
  }
});
