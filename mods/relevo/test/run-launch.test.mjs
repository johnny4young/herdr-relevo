// A run's agent opens on this computer, so finding it never picks another machine's tab of the same name.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calls, fake, resetFake } from "./fake/herdr.mjs";

const { OPENING_LABEL, REVIEWER_SESSION_LABEL, RUN_LAUNCH, answerTrust, labelledArgv, markedArgv, openAgent, restrictedFolderKeys, reviewerLabels, trustKeys } = await import("../run-launch.js");
const { PROVIDERS, untrustedProjectArg } = await import("../lib/providers.js");
const { SESSION_UUID } = await import("../lib/elsewhere.js");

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

const REVIEWER = { key: "codex", args: [], root: "/w/app" };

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

test("openAgent sends a reviewer enter once on Open restricted without asking to trust", async () => {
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
    ask: (trust) => asked.push(trust), cx, reviewer: REVIEWER, autoPromptMs: 0, trustPromptMs: 0,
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
    await assert.rejects(openAgent({ name: "app", folder, tab, argv: ["codex"], label: "Reviewer", ask: () => {}, reviewer: REVIEWER, waitMs,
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

test("openAgent never confirms Open restricted for writers", async () => {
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

test("answerTrust checks a Codex reviewer's checkout as trusted first, and sends keys only to a question still on screen", async () => {
  const reviewer = { key: "codex", args: PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} }), root: "/w/app" };
  let screen = TRUST_SCREEN, layers = [{ type: "project", disabledReason: null }], onCheck = () => {};
  fake.exec = (cmd, argv) => (cmd === "hc" && argv[0] === "read" ? { code: 0, stdout: argv.at(-1) === "0" ? screen : TRUST_SCREEN } : { code: 0, stdout: "" });
  fake.codexConfigCheck = () => { onCheck(); return { code: 0, stdout: `${JSON.stringify({ trustLevel: "trusted", layers })}\n` }; };

  await assert.rejects(answerTrust({ address: "t1", reviewer }), /^Error: Folder not trusted: project config would activate in \/w\/app$/);
  assert.deepEqual(calls(/^hc keys /), []);

  layers = [];
  assert.equal(await answerTrust({ address: "t1", reviewer }), true, "a refusal can be tried again");
  onCheck = () => { screen = "Codex is ready"; };
  assert.equal(await answerTrust({ address: "t2", reviewer }), false, "the question went away during the check, though the history has it");
  assert.deepEqual(calls(/^hc keys /), ["hc keys t1 enter"]);

  fake.execs = [];
  screen = " ❯ Yes, I trust this folder\n";
  assert.equal(await answerTrust({ address: "t3", reviewer: { key: "personal", args: [], root: "/w/app" } }), true);
  assert.equal(await answerTrust({ address: "t4" }), true);
  assert.deepEqual(calls(/^hc keys /), ["hc keys t3 enter", "hc keys t4 enter"], "other CLIs and writers have nothing to check");
});

test("every reviewer's trust question carries what to check again: its arguments and the checkout as they name it", async (t) => {
  const { reviewerLaunch } = await import("../run-launcher.js");
  const { startDeepReview } = await import("../deep-review.js");
  const { askSecondOpinion } = await import("../second-opinion.js");
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const trustOf = async (tab, folder, open) => {
    resetFake();
    fake.spaces = [{ id: "s1", tabs: [{ id: "tab1", name: tab }] }];
    fake.panes = [{ terminal: "t9", tab: "tab1" }];
    fake.terminals = [{ address: "w1", cwd: "/work/app", labels: { "agent.account": "personal" } }];
    fake.exec = (cmd, argv) => {
      if (cmd === "hc" && argv[0] === "read") return { code: 0, stdout: TRUST_SCREEN };
      if (cmd === "realpath") return { code: 0, stdout: `/real${argv.at(-1)}\n` };
      const result = { path: folder, base: "a".repeat(40), source: "/work/app", created: false, taskId: "k1" };
      return { code: 0, stdout: /cli\.mjs$/.test(argv?.[0] ?? "") ? JSON.stringify({ result, saved: true }) : "" };
    };
    let trust = null;
    await open({ sleep: async () => {
      if (!fake.terminals.some((k) => k.address === "t9")) fake.terminals.push({ address: "t9", cwd: folder, state: "live" });
      t.mock.timers.tick(9000);
      trust = fake.stored[RUN_LAUNCH]?.trust;
      if (trust) fake.agents.push({ address: "t9", tab_name: tab, status: "idle" });
    } });
    return trust;
  };
  const pr = { repo: "me/app", number: 7, url: "https://github.com/me/app/pull/7", title: "Fix", headRefOid: "b".repeat(40), headRefName: "feat/x", baseRefName: "main" };
  for (const [tab, folder, open] of [
    ["app#7 · review 1 Codex · high", "/w/deep", (cx) => startDeepReview(pr, "/work/app", cx, [{ account: "codex", model: "", effort: "high" }])],
    ["app · second opinion", "/w/snap", (cx) => askSecondOpinion({ address: "w1", name: "Writer" }, "/work/app", cx)],
  ]) {
    const { address, reviewer } = await trustOf(tab, folder, open);
    assert.deepEqual([address, reviewer.key, reviewer.root], ["t9", "codex", `/real${folder}`]);
    assert.ok(reviewer.args.includes(untrustedProjectArg(`/real${folder}`)));
  }
  // A run's own reviewer: its process keeps the question in the task.
  const task = { goalId: "g1", executor: { label: "Team" }, reviewLater: { account: "codex", label: "Codex" }, reviewerOpening: { mark: "m", at: 1, ask: "t9", root: "/real/w/run" } };
  const { address, reviewer } = reviewerLaunch(task).trust;
  assert.deepEqual([address, reviewer.key, reviewer.root], ["t9", "codex", "/real/w/run"]);
  assert.ok(reviewer.args.includes(untrustedProjectArg("/real/w/run")));
  assert.equal(reviewerLaunch({ ...task, reviewerOpening: { ...task.reviewerOpening, ask: null } }).trust, null);
});

test("a marked launch labels its own terminal, then becomes the program with its arguments as they are", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-mark-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "hc"), `#!/bin/sh\necho "$@" > "${dir}/said"\nexit 1\n`, { mode: 0o755 });
  const [cmd, ...args] = markedArgv("m-1", ["printf", "%s|", "a b", "$HOME", ""]);
  const launch = (id) => spawnSync(cmd, args, { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, ...id } }).stdout;
  assert.equal(launch({}), "a b|$HOME||");
  assert.equal(existsSync(join(dir, "said")), false, "outside a Herdr terminal there is nothing to label");
  assert.equal(launch({ HC_TERMINAL_ID: "t7" }), "a b|$HOME||");
  assert.equal(readFileSync(join(dir, "said"), "utf8"), `label t7 ${OPENING_LABEL}=m-1\n`);
});

test("labelledArgv quotes values safely against spaces, $HOME, and globs (including [1m]), ignores invalid keys, and keeps markedArgv argv[4]", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-labels-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Plant files that would match unquoted globs like claude-fable-5-1[1m] or *.
  writeFileSync(join(dir, "claude-fable-5-11"), "");
  writeFileSync(join(dir, "agent.model=claude-fable-5-1m"), "");
  writeFileSync(join(dir, "hc"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${dir}/said"\n`, { mode: 0o755 });

  const labels = {
    [OPENING_LABEL]: "m-42",
    "agent.account": "personal",
    "agent.model": "claude-fable-5-1[1m]",
    "agent.note": "a b $HOME *",
    "bad key": "ignored",
    "bad;cmd": "ignored",
    "--help": "ignored",
    "-f": "ignored",
    "agent.empty": "",
    "agent.nul": "a\0b",
  };
  const argv = labelledArgv(labels, ["printf", "%s|", "x", "$HOME"]);
  assert.equal(argv[4], "m-42", "first label value sits at argv[4]");
  const res = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, HC_TERMINAL_ID: "t9" } });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "x|$HOME|");
  assert.deepEqual(readFileSync(join(dir, "said"), "utf8").trim().split("\n"), [
    "label", "t9",
    `${OPENING_LABEL}=m-42`,
    "agent.account=personal",
    "agent.model=claude-fable-5-1[1m]",
    "agent.note=a b $HOME *",
  ]);

  const untouched = ["claude", "--model", "fable"];
  assert.equal(labelledArgv({}, untouched), untouched);
  assert.equal(markedArgv("mark-1", untouched)[4], "mark-1");

  const sid = "11111111-2222-4333-8444-555555555555";
  assert.deepEqual(reviewerLabels("personal", { sessionId: sid, model: "claude-fable-5-1[1m]", mark: "m1" }), {
    [OPENING_LABEL]: "m1",
    "agent.account": "personal",
    [REVIEWER_SESSION_LABEL]: sid,
    "agent.model": "claude-fable-5-1[1m]",
  });
  assert.deepEqual(reviewerLabels("personal", { sessionId: "bad", model: "bad; model" }), { "agent.account": "personal" });
  assert.deepEqual(reviewerLabels("codex", { sessionId: sid, model: "gpt-x" }), {});
  assert.deepEqual(reviewerLabels("codex", { sessionId: sid, mark: "m1" }), { [OPENING_LABEL]: "m1" });
});

test("each run of a reviewer's launch takes a session id of its own, for its label and Claude, typed again or from a file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-session-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "hc"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/said"\n`, { mode: 0o755 });
  const sid = "11111111-2222-4333-8444-555555555555", file = join(dir, "launch.sh"), quote = (a) => `'${a.replaceAll("'", "'\\''")}'`;
  const argv = labelledArgv(reviewerLabels("personal", { sessionId: sid, mark: "m1" }), ["printf", "%s\n", "a b", "*", "--session-id", sid, "last"]);
  writeFileSync(file, `exec ${argv.map(quote).join(" ")}\n`);
  const run = (cmd, path = `${dir}:/usr/bin:/bin`) => {
    const { stdout, status } = spawnSync(cmd[0], cmd.slice(1), { cwd: dir, encoding: "utf8", env: { PATH: path, HOME: dir, HC_TERMINAL_ID: "t9" } });
    assert.equal(status, 0);
    const [first, glob, flag, id, last] = stdout.trim().split("\n");
    assert.deepEqual([first, glob, flag, last], ["a b", "*", "--session-id", "last"]);
    assert.deepEqual(readFileSync(join(dir, "said"), "utf8").trim().split("\n"), ["label", "t9", `${OPENING_LABEL}=m1`, "agent.account=personal", `${REVIEWER_SESSION_LABEL}=${id}`]);
    assert.match(id, SESSION_UUID);
    return id;
  };
  const fromFile = ["sh", "-c", '. "$1"', "sh", file];
  assert.equal(new Set([sid, run(argv), run(argv), run(fromFile), run(fromFile)]).size, 5);
});

test("startDeepReview and askSecondOpinion pass --session-id and startup labels for Claude reviewers while leaving Codex unchanged", async (t) => {
  const { startDeepReview } = await import("../deep-review.js");
  const { askSecondOpinion } = await import("../second-opinion.js");
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });

  const runCapture = async (tabs, setupTerminals, invoke) => {
    resetFake();
    fake.terminals = [...setupTerminals];
    fake.exec = (cmd, argv) => {
      if (cmd === "realpath") return { code: 0, stdout: `/real${argv.at(-1)}\n` };
      const result = { path: "/w/rev", base: "a".repeat(40), source: "/work/app", created: false, taskId: "k1" };
      return { code: 0, stdout: /cli\.mjs$/.test(argv?.[0] ?? "") ? JSON.stringify({ result, saved: true }) : "" };
    };
    let nextTab = 0;
    await invoke({ sleep: async () => {
      const tab = tabs[nextTab++];
      if (tab) {
        const address = `r-${nextTab}`;
        fake.terminals.push({ address, cwd: "/w/rev", state: "live" });
        fake.agents.push({ address, tab_name: tab, status: "idle" });
      }
    } });
    return fake.runs.filter(([name]) => name === "tab.new" || name === "space.new").map(([, a]) => a);
  };

  const pr = { repo: "me/app", number: 7, url: "https://github.com/me/app/pull/7", title: "Fix", headRefOid: "b".repeat(40), headRefName: "feat/x", baseRefName: "main" };
  const deepMade = await runCapture(
    ["app#7 · review 1 Personal · claude-fable-5-1[1m] high", "app#7 · review 2 Codex · high"],
    [],
    (cx) => startDeepReview(pr, "/work/app", cx, [
      { account: "personal", model: "claude-fable-5-1[1m]", effort: "high" },
      { account: "codex", model: "", effort: "high" },
    ]),
  );
  assert.equal(deepMade.length, 2);
  const [claudeArgv, codexArgv] = deepMade.map((m) => m.argv);
  assert.equal(claudeArgv[0], "sh");
  assert.match(claudeArgv[2], /agent\.account="\$1" relevo\.reviewer-session="\$2" agent\.model="\$3"/);
  assert.equal(claudeArgv[4], "personal");
  assert.match(claudeArgv[5], SESSION_UUID);
  assert.equal(claudeArgv[6], "claude-fable-5-1[1m]");
  const sidIdx = claudeArgv.indexOf("--session-id");
  assert.ok(sidIdx > 0 && claudeArgv[sidIdx + 1] === claudeArgv[5], "CLI --session-id matches relevo.reviewer-session");
  const settingsIdx = claudeArgv.indexOf("--settings");
  assert.equal(JSON.parse(claudeArgv[settingsIdx + 1]).disableAllHooks, true);
  // Codex reviewer argv is not wrapped with labelledArgv and has no --session-id.
  assert.equal(codexArgv.includes("--session-id"), false);
  assert.doesNotMatch(codexArgv.join(" "), /relevo\.reviewer-session/);

  // Second opinion with Codex writer picks Claude reviewer.
  const opMade = await runCapture(
    ["app · second opinion"],
    [{ address: "w1", cwd: "/work/app", labels: { "agent.account": "codex" } }],
    (cx) => askSecondOpinion({ address: "w1", name: "Writer" }, "/work/app", cx),
  );
  assert.equal(opMade.length, 1);
  const opArgv = opMade[0].argv;
  assert.equal(opArgv[0], "sh");
  assert.match(opArgv[2], /agent\.account="\$1" relevo\.reviewer-session="\$2"/);
  assert.match(opArgv[5], SESSION_UUID);
  const opSid = opArgv.indexOf("--session-id");
  assert.ok(opSid > 0 && opArgv[opSid + 1] === opArgv[5]);
  assert.equal(JSON.parse(opArgv[opArgv.indexOf("--settings") + 1]).disableAllHooks, true);
});
