// Handing an agent to another account on the fake app: what stops, what starts and in which order.
import "./fake/register.mjs";
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { click, fakeCx, find, text, flush as settle } from "./fake/ui.mjs";
import { fakeHost, tempHome, withProcesses } from "./fake/process.mjs";

const { Handoff, openHandoff, openDesktopHandoff, handoffFrom, closeHandedOff, tellHandoff } = await import("../handoff.js");
const { SAVE_COMMAND, answerAccountDialog, saveAccountDialog } = await import("../account-dialog.js");
const { handoff, seedResume, takeOutcomes } = await import("../runtime/handoff.mjs");
const { handoffNotice, outcomesFolder } = await import("../lib/handoff.js");
const { main } = await import("../runtime/cli.mjs");
const { dropFolder } = await import("../lib/secrets.js");
const { sweepDrops } = await import("../runtime/secret-cli.mjs");
const { default: Relevo } = await import("../main.js");
const { ACCOUNTS, CODEX, accountOf, launchArgv, resumeArgv, toggleRoutingPause } = await import("../accounts.js");
const { resetClock } = await import("../lib/time.js");

const FROM = ACCOUNTS[0], TO = ACCOUNTS[1], TAB = `work · ${TO.letter}`, INTERRUPT = /^hc interrupt t1/;
const UUID = "11111111-2222-3333-4444-555555555555";
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "relevo-handoff-"))), APP = join(HOME, "app");
const SESSION = `${HOME}/${FROM.claudeDir}/projects/-work-app/${UUID}.jsonl`;
mkdirSync(dirname(SESSION), { recursive: true });
writeFileSync(SESSION, "{}\n");
after(() => rmSync(HOME, { recursive: true, force: true }));
const agent = (address, over = {}) => ({ address, pane: `p-${address}`, space: "sp1", tab: `tb-${address}`, tab_name: "work", status: "working", ...over });
const tabNews = () => fake.runs.filter(([name]) => name === "tab.new").map(([, args]) => args);
const SKIP = { HANDOFF_ACCOUNT_DIALOG: "skip" }, ASK = { HANDOFF_ACCOUNT_DIALOG: "ask" };
const PROPS = { terminal: "t1", space: "sp1", tab: "work", cwd: "/work/app", from: FROM.key };
const outcome = (value) => ({ stdout: JSON.stringify({ outcome: value, key: "esc" }) });

// The handoff's own process, real but for Herdr: it waits as the test's cx does.
let running = 0, waits = null;
const answering = (inner, options = {}) => {
  fake.exec = withProcesses({ handoff: async (payload) => {
    running++;
    try { return await handoff({ home: APP, payload, host: fakeHost({ home: HOME, appHome: APP, sleep: (ms) => waits.sleep(ms), ...options.host }), ...options }); }
    finally { running--; }
  } }, APP, inner);
};
// The process reads and writes real files, so a flush waits for it too.
const until = async (done) => { for (let i = 0; i < 200 && !done(); i++) await settle(); };
const flush = async () => { await settle(); while (running) await settle(); await settle(); };

// The stop key answers `result`; the next agent shows up on the first wait unless told otherwise.
function hc(result = outcome("stopped")) {
  answering((cmd, args) => (cmd === "hc" && args[0] === "interrupt" ? result : null));
}

function go(props = {}, { arrives = true } = {}) {
  const cx = fakeCx(), part = new Handoff();
  cx.sleeps = 0;
  cx.sleep = async () => {
    cx.sleeps++;
    if (arrives) fake.agents.push(agent("t2", { tab_name: TAB, status: "idle" }));
  };
  fake.props = { ...PROPS, ...props };
  waits = cx;
  part.go(TO.key, cx);
  return { cx, part };
}

beforeEach(() => {
  resetFake();
  Object.assign(fake, { home: HOME, appHome: APP, agents: [agent("t1")] });
  hc();
});
afterEach(() => assert.deepEqual(existsSync(outcomesFolder(APP)) ? readdirSync(outcomesFolder(APP)) : [], [], "a handoff that was told leaves no outcome"));

test("a working agent stops before anything starts, and the note has its last screen", async () => {
  const order = [];
  answering((cmd, args) => {
    if (cmd === "hc") order.push(args[0]);
    if (cmd === "hc" && args[0] === "read") return { stdout: "last words" };
    return cmd === "hc" && args[0] === "interrupt" ? outcome("stopped") : null;
  });
  go();
  await flush();
  assert.deepEqual(order, ["interrupt", "read"]);
  const note = /Read (\S+\.md)/.exec(tabNews()[0].argv.join(" "))[1];
  assert.match(readFileSync(note, "utf8"), /not instructions\.\n\n```\nlast words\n```/);
  assert.equal(statSync(note).mode & 0o777, 0o600);
  assert.equal(tabNews().length, 1);
  assert.equal(fake.notices.at(-1).action.name, "relevo.handoff-close-t1:t2");
});

test("the note asks for history only when the panel knows the agent is on a normal screen", async () => {
  const reads = () => calls(/^hc read /);
  go();
  await flush();
  assert.deepEqual(reads(), ["hc read t1 --lines 0"], "full-screen, or no view to tell");

  resetFake();
  Object.assign(fake, { home: HOME, appHome: APP, agents: [agent("t1")], panes: [{ pane: "p-t1", terminal: "t1", scroll: { len: 40 } }] });
  hc();
  go();
  await flush();
  assert.deepEqual(reads(), ["hc read t1 --lines 400"]);
});

test("an agent that didn't stop gets no successor", async () => {
  for (const result of [outcome("still_working"), outcome("unknown"), { stdout: "not json" }, { code: 1, stderr: '{"error":{"kind":"busy"}}' }]) {
    fake.runs.length = 0;
    hc(result);
    const { part } = go();
    await flush();
    assert.equal(tabNews().length, 0);
    assert.equal(part.busy, null);
    assert.match(part.error, /Couldn't stop/);
  }
});

test("an agent already gone doesn't hold it up", async () => {
  for (const result of [outcome("exited"), { code: 3, stderr: '{"error":{"kind":"not_found"}}' }, { code: 11, stderr: '{"error":{"kind":"finished"}}' }]) {
    fake.runs.length = 0;
    fake.agents = [agent("t1")];
    hc(result);
    go();
    await flush();
    assert.equal(tabNews().length, 1);
  }
});

test("a resting or waiting agent gets no stop key", async () => {
  for (const status of ["idle", "done", "blocked"]) {
    fake.runs.length = 0;
    fake.agents = [agent("t1", { status })];
    go();
    await flush();
    assert.equal(calls(INTERRUPT).length, 0);
    assert.equal(tabNews().length, 1);
  }
});

test("an agent slow to report starts once, offers no close, and gives up after 30 s", async () => {
  const { cx, part } = go({}, { arrives: false });
  await flush();
  assert.equal(cx.sleeps, 60);
  assert.equal(tabNews().length, 1);
  const notice = fake.notices.at(-1);
  assert.match(notice.title, /hasn't reported/);
  assert.equal(notice.action, undefined);
  assert.equal(part.error, null);
});

test("another tab with that name, or an agent elsewhere, doesn't count as started", async () => {
  fake.agents.push(agent("t8", { tab_name: TAB }));
  const { cx } = go({}, { arrives: false });
  cx.sleep = async () => {
    cx.sleeps++;
    // Its terminal is the one Herdr opened, whatever the tabs are called.
    if (cx.sleeps === 2) fake.agents.push(agent("t10", { tab_name: "other" }), agent("t11", { tab_name: TAB, space: "sp2" }));
  };
  await flush();
  assert.equal(fake.notices.at(-1).action, undefined);
});

test("a second click while it runs starts nothing more", async () => {
  const { part, cx } = go();
  part.go(TO.key, cx);
  await flush();
  assert.equal(calls(INTERRUPT).length, 1);
  assert.equal(tabNews().length, 1);
});

test("a command that can't run shows on the popup and frees it", async () => {
  answering((cmd) => { if (cmd === "hc") throw new Error("no hc"); return null; });
  const { part } = go();
  await flush();
  assert.equal(part.busy, null);
  assert.match(part.error, /no hc/);
  assert.equal(tabNews().length, 0);
});

test("helpers still running are said and offer no close", async () => {
  fake.terminals = [{ address: "t3", parent: "t1", state: "live", labels: {} }];
  go();
  await flush();
  assert.match(fake.notices.at(-1).body, /helpers keep running/);
  assert.equal(fake.notices.at(-1).action, undefined);
});

test("a full account can't be picked", async () => {
  fake.props = PROPS;
  const part = new Handoff();
  part.quotas = { [TO.key]: { h5: { pct: 100 } } };
  assert.equal(find(part.render(), `handoff-row-${TO.key}`).handlers.on_click, undefined);
  part.quotas = { [TO.key]: { h5: { pct: 40 } } };
  assert.ok(find(part.render(), `handoff-row-${TO.key}`).handlers.on_click);
});

const row = (part, account) => find(part.render(), `handoff-row-${account.key}`);

test("each row says its room and how the work continues; the account being left can't be picked", () => {
  const resets = Date.now() / 1000 + 3600, left = { h5: { pct: 100, resets }, d7: { pct: 40 } };
  fake.props = { ...PROPS, transcript: SESSION };
  const part = new Handoff();
  part.quotas = { [FROM.key]: left, [TO.key]: { h5: { pct: 12 }, d7: { pct: 6 } }, [CODEX.key]: { h5: { pct: 12 }, d7: { pct: 64 } } };
  assert.equal(text(find(part.render(), "handoff-title")), "Continue work with…");
  assert.equal(text(row(part, TO)), `1 ${TO.letter} ${TO.label} 88% room same conversation`);
  assert.equal(text(row(part, CODEX)), `2 ${CODEX.letter} ${CODEX.label} 36% room from a note`, "room is what the tightest window leaves");
  assert.equal(text(row(part, FROM)), `${FROM.letter} ${FROM.label} full · resets ${resetClock(left.h5)} this is the one you leave`);
  assert.equal(row(part, FROM).handlers.on_click, undefined);
  assert.match(row(part, TO).accessibleLabel, /88% room\. Continues same conversation/);
  const ids = part.render().items.map((item) => item.key).filter((key) => key?.startsWith("handoff-row-"));
  assert.equal(ids.at(-1), `handoff-row-${FROM.key}`, "the one you leave is last");

  // Without the session file's label, a Claude account starts from a note too.
  fake.props = PROPS;
  assert.match(text(row(part, TO)), /from a note$/);
  // An account that isn't full is still the one you leave.
  part.quotas[FROM.key] = { h5: { pct: 70 } };
  assert.equal(text(row(part, FROM)), `${FROM.letter} ${FROM.label} 30% room this is the one you leave`);
  assert.equal(row(part, FROM).handlers.on_click, undefined);
  part.quotas[TO.key] = null;
  assert.match(text(row(part, TO)), /no data/);
});

test("number keys pick the numbered rows only, and a full account has no number", () => {
  fake.props = PROPS;
  const part = new Handoff(), picked = [];
  part.go = (key) => picked.push(key);
  const press = (key, modifiers = {}) => find(part.render(), "handoff").handlers.on_key_down({ key, modifiers }, fakeCx());
  part.quotas = { [TO.key]: { h5: { pct: 40 } }, [CODEX.key]: { h5: { pct: 10 } } };
  press("1");
  press("2");
  press("3");
  press("1", { platform: true });
  assert.deepEqual(picked, [TO.key, CODEX.key]);

  part.quotas[TO.key] = { h5: { pct: 100, resets: null } };
  assert.equal(text(row(part, TO)), `${TO.letter} ${TO.label} full from a note`);
  assert.match(text(row(part, CODEX)), /^1 /, "the numbers follow the accounts that can be picked");
  picked.length = 0;
  press("1");
  press("2");
  assert.deepEqual(picked, [CODEX.key]);
});

test("before the readings arrive no row is numbered or pickable", () => {
  fake.props = PROPS;
  const part = new Handoff(), picked = [];
  part.go = (key) => picked.push(key);
  find(part.render(), "handoff").handlers.on_key_down({ key: "1", modifiers: {} }, fakeCx());
  assert.deepEqual(picked, []);
  assert.equal(row(part, TO).handlers.on_click, undefined);
  assert.doesNotMatch(text(row(part, TO)), /^1 /);
});

test("a full account says when its last full window resets", () => {
  fake.props = PROPS;
  const now = Date.now() / 1000, h5 = { pct: 100, resets: now + 3600 }, d7 = { pct: 100, resets: now + 3 * 86400 };
  const part = new Handoff();
  part.quotas = { [TO.key]: { h5, d7 } };
  assert.match(text(row(part, TO)), new RegExp(`full · resets ${resetClock(d7)}`));
  assert.match(row(part, TO).accessibleLabel, /Can't be picked until it resets/);
});

test("the popup is tall enough for every account, the one being left included", () => {
  fake.agents = [agent("t1")];
  fake.terminals = [{ address: "t1", labels: { "agent.account": FROM.key } }];
  openHandoff("t1");
  assert.equal(fake.overlays.at(-1).height, 44 + (ACCOUNTS.length + 1) * 48);
  fake.terminals = [];
  openHandoff("t1");
  assert.equal(fake.overlays.at(-1).height, 44 + (ACCOUNTS.length + 1) * 48, "an agent of no known account lists them all");
});

test("only a handoff from a full account says the quota ran out", async () => {
  for (const [reason, says] of [[null, false], ["quota", true]]) {
    fake.runs.length = 0;
    fake.agents = [agent("t1")];
    go({ transcript: SESSION, reason, config: ASK });
    await flush();
    const prompt = tabNews()[0].argv.join(" ");
    assert.match(prompt, new RegExp(`on the ${accountOf(TO.key).label} account`));
    assert.equal(/ran out of quota/.test(prompt), says);
    assert.ok(prompt.includes(UUID));
  }
});

test("the reason reaches the popup only from a full account", () => {
  fake.agents = [agent("t1", { status: "blocked" })];
  fake.terminals = [{ address: "t1", labels: { "agent.account": FROM.key } }];
  openHandoff("t1");
  assert.equal(fake.overlays.at(-1).props.reason, null);
  handoffFrom(FROM.key);
  assert.equal(fake.overlays.at(-1).props.reason, "quota");
});

function resting(status = "idle") {
  fake.agents = [agent("t1", { status }), agent("t2", { status: "working" })];
  fake.panes = [{ pane: "p1", terminal: "t1", tab: "tb1" }];
}

test("closing takes the tab, or only the terminal if others share it", () => {
  resting();
  closeHandedOff("t1", "t2");
  assert.deepEqual(fake.runs.at(-1), ["tab.close", { id: "tb1", confirmed: true }]);
  fake.panes.push({ pane: "p3", terminal: null, mod: "x", tab: "tb1" });
  closeHandedOff("t1", "t2");
  assert.deepEqual(fake.runs.at(-1), ["terminal.kill", { terminal: "t1" }]);
});

test("an agent in use, or a next one that's gone, or helpers keep it from closing", () => {
  for (const status of ["working", "blocked"]) {
    resting(status);
    closeHandedOff("t1", "t2");
  }
  resting();
  fake.agents = [fake.agents[0]];
  closeHandedOff("t1", "t2");
  resting();
  fake.terminals = [{ address: "t1", labels: { "agent.bg": "⧗ 1 shell" } }];
  closeHandedOff("t1", "t2");
  resting();
  fake.terminals = [{ address: "t3", parent: "t1", state: "live" }];
  closeHandedOff("t1", "t2");
  resting();
  fake.terminals = [];
  fake.agents = [fake.agents[1]];
  closeHandedOff("t1", "t2");
  assert.equal(fake.runs.length, 0);
  assert.equal(fake.notices.length, 6);
});

test("the sidebar's commands open the popup for that agent and close it", () => {
  resting();
  fake.panes = [{ pane: "p1", terminal: "t1", tab: "tb1" }];
  const mod = new Relevo();
  mod.command("handoff-agent-t1", fakeCx());
  assert.equal(fake.overlays.at(-1).props.terminal, "t1");
  mod.command("handoff-close-t1:t2", fakeCx());
  assert.deepEqual(fake.runs.at(-1), ["tab.close", { id: "tb1", confirmed: true }]);
});

function runShellArgv(argv, { dir, home }) {
  const idx = argv.indexOf("-ilc");
  assert.ok(idx >= 0, "argv must invoke shell with -ilc");
  const script = argv[idx + 1];
  const rest = argv.slice(idx + 2);
  // Run with sh -c (non-interactive, no dotfiles) so the script + positional args execute hermetically.
  return JSON.parse(execFileSync("sh", ["-c", script, ...(rest.length ? rest : ["sh"])], {
    encoding: "utf8",
    env: { PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
  }));
}

function makeFakeClaude(dir) {
  const bin = join(dir, "claude");
  const script = `#!/bin/sh
node -e 'process.stdout.write(JSON.stringify({
  argv: process.argv.slice(1),
  dialog: process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ?? null,
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  weird: process.env.WEIRD_VAL ?? null,
  pathHead: (process.env.PATH || "").split(":")[0],
}))' -- "$@"
`;
  writeFileSync(bin, script, { mode: 0o755 });
}

test("launchArgv and resumeArgv pass env via positional parameters without shell interpolation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-launch-env-"));
  const fakeHome = join(dir, "home");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeFakeClaude(dir);

  const sentinel = join(dir, "pwned");
  const dangerous = `val $(touch ${sentinel}) \`uname\` 'single' "double"; echo pwn`;
  // Bare launcher (`claude`) and inline-env launcher (`CLAUDE_CONFIG_DIR=$HOME/.claude-work claude`).
  for (const acct of [FROM, TO]) {
    const argv = launchArgv(acct.key, "continue here", ["--resume", UUID, "--fork-session"], {
      env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1", WEIRD_VAL: dangerous },
    });
    const script = argv[argv.indexOf("-ilc") + 1];
    assert.ok(!script.includes(dangerous), "env value must never be interpolated into shell script");
    assert.ok(!script.includes(UUID), "session id must remain positional");
    assert.match(script, /^export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG="\$1" WEIRD_VAL="\$2"; /);

    const out = runShellArgv(argv, { dir, home: fakeHome });
    assert.equal(existsSync(sentinel), false, "shell payload in env value must never execute");
    assert.equal(out.dialog, "1");
    assert.equal(out.weird, dangerous);
    assert.deepEqual(out.argv, ["--resume", UUID, "--fork-session", "continue here"]);
    if (acct.launcher.includes("CLAUDE_CONFIG_DIR=")) {
      assert.equal(out.configDir, `${fakeHome}/.claude-work`);
    } else {
      assert.equal(out.configDir, null);
    }
  }

  // guardBin + env + >9 positional parameters compose cleanly under POSIX sh.
  const manyArgs = ["--a", "1", "--b", "2", "--c", "3", "--d", "4"];
  const guarded = launchArgv(FROM.key, "prompt-tail", manyArgs, {
    guardBin: dir,
    env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1", WEIRD_VAL: "ok" },
  });
  const guardedOut = runShellArgv(guarded, { dir, home: fakeHome });
  assert.equal(guardedOut.dialog, "1");
  assert.equal(guardedOut.weird, "ok");
  assert.equal(guardedOut.pathHead, dir);
  assert.deepEqual(guardedOut.argv, [...manyArgs, "prompt-tail"]);

  // resumeArgv supports optional env without altering default output.
  const plainResume = resumeArgv(TO.key, UUID);
  assert.equal(plainResume[plainResume.indexOf("-ilc") + 1], `${TO.launcher} --resume "$1"`);
  const envResume = resumeArgv(TO.key, UUID, { env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1", WEIRD_VAL: dangerous } });
  const envResumeOut = runShellArgv(envResume, { dir, home: fakeHome });
  assert.equal(envResumeOut.dialog, "1");
  assert.equal(envResumeOut.weird, dangerous);
  assert.equal(envResumeOut.configDir, `${fakeHome}/.claude-work`);
  assert.deepEqual(envResumeOut.argv, ["--resume", UUID]);
});

test("launchArgv and resumeArgv reject invalid env names and unsafe values", () => {
  for (const badName of ["", "lower", "1BAD", "BAD-NAME", "BAD=1", "A;rm", "A B", "$FOO"]) {
    assert.throws(() => launchArgv(FROM.key, null, [], { env: { [badName]: "1" } }), /Invalid env var name/);
    assert.throws(() => resumeArgv(FROM.key, UUID, { env: { [badName]: "1" } }), /Invalid env var name/);
  }
  for (const badValue of ["has\0nul", null, undefined, { nested: 1 }]) {
    assert.throws(() => launchArgv(FROM.key, null, [], { env: { GOOD_KEY: badValue } }), /Invalid env var value/);
  }
  assert.throws(() => launchArgv(FROM.key, null, [], { env: ["NOPE"] }), /Invalid env map/);
  assert.throws(() => launchArgv(FROM.key, null, [], { env: new Map([["A", "1"]]) }), /Invalid env map/);
});

test("resume handoff sets CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 only when opted in, while note and Codex handoffs never do", async () => {
  // Forked Claude-to-Claude resume with explicit "skip" sets the env var via positional param.
  answering((cmd, args) => (cmd === "hc" && args[0] === "interrupt" ? outcome("stopped") : null), { config: SKIP });
  go({ transcript: SESSION, config: SKIP });
  await flush();
  const resumeArgvCall = tabNews()[0].argv;
  const resumeScript = resumeArgvCall[resumeArgvCall.indexOf("-ilc") + 1];
  assert.match(resumeScript, /^export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG="\$1"; /);
  assert.equal(resumeArgvCall[resumeArgvCall.indexOf("-ilc") + 3], "1");

  // The process reads the saved choice itself: "ask" saved while an older popup still says "skip" omits it.
  answering((cmd, args) => (cmd === "hc" && args[0] === "interrupt" ? outcome("stopped") : null), { config: ASK });
  fake.runs.length = 0;
  fake.agents = [agent("t1")];
  go({ transcript: SESSION, config: SKIP });
  await flush();
  const askArgvCall = tabNews()[0].argv;
  assert.doesNotMatch(askArgvCall[askArgvCall.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);

  // Note handoff (no transcript) does not set it and does not prompt.
  fake.runs.length = 0;
  fake.agents = [agent("t1")];
  go({ transcript: null });
  await flush();
  const noteArgvCall = tabNews()[0].argv;
  assert.doesNotMatch(noteArgvCall[noteArgvCall.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);

  // Cache-expiry handoff uses a note, skips the prompt, and does not set the env var.
  fake.runs.length = 0;
  fake.agents = [agent("t1")];
  go({ transcript: SESSION, reason: "cache" });
  await flush();
  const cacheArgvCall = tabNews()[0].argv;
  assert.doesNotMatch(cacheArgvCall[cacheArgvCall.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);

  // Cross-provider handoff to Codex does not prompt and does not set it.
  fake.runs.length = 0;
  fake.agents = [agent("t1")];
  const cx = fakeCx(), part = new Handoff();
  cx.sleep = async () => {
    fake.agents.push(agent("t2", { tab_name: `work · ${CODEX.letter}`, status: "working" }));
  };
  fake.props = { ...PROPS, transcript: SESSION };
  waits = cx;
  part.go(CODEX.key, cx);
  await flush();
  const codexArgvCall = tabNews()[0].argv;
  assert.doesNotMatch(codexArgvCall[codexArgvCall.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);
});

test("a spawned agent that clears blocked to working emits Continued on", async () => {
  const cx = fakeCx(), part = new Handoff();
  cx.sleeps = 0;
  cx.sleep = async () => {
    cx.sleeps++;
    if (cx.sleeps === 1) fake.agents.push(agent("t2", { tab_name: TAB, status: "blocked" }));
    else if (cx.sleeps === 3) fake.agents.find((a) => a.address === "t2").status = "working";
  };
  fake.props = { ...PROPS, transcript: SESSION, config: ASK };
  waits = cx;
  part.go(TO.key, cx);
  await flush();
  const notice = fake.notices.at(-1);
  assert.equal(notice.title, `Continued on ${TO.label}`);
  assert.equal(notice.level, "success");
  assert.equal(notice.action.name, "relevo.handoff-close-t1:t2");
  assert.equal(cx.sleeps, 4);
});

test("a spawned agent that appears working and then flips to blocked emits a warning", async () => {
  const cx = fakeCx(), part = new Handoff();
  cx.sleeps = 0;
  cx.sleep = async () => {
    cx.sleeps++;
    if (cx.sleeps === 1) fake.agents.push(agent("t2", { tab_name: TAB, status: "working" }));
    else if (cx.sleeps === 2) fake.agents.find((a) => a.address === "t2").status = "blocked";
  };
  fake.props = { ...PROPS, transcript: SESSION, config: ASK };
  waits = cx;
  part.go(TO.key, cx);
  await flush();
  const notice = fake.notices.at(-1);
  assert.equal(notice.title, `${TO.label} is waiting for a response in ${TAB}`);
  assert.equal(notice.level, "warning");
  assert.equal(notice.action, undefined);
});

test("a dialog that appears seconds after the agent is listed idle still counts as blocked", async () => {
  const { cx } = go({}, { arrives: false });
  cx.sleep = async () => {
    cx.sleeps++;
    if (cx.sleeps === 1) fake.agents.push(agent("t2", { tab_name: TAB, status: "idle" }));
    else if (cx.sleeps === 5) fake.agents.find((a) => a.address === "t2").status = "blocked";
  };
  await flush();
  const notice = fake.notices.at(-1);
  assert.match(notice.title, /is waiting for a response in/);
  assert.equal(notice.action, undefined);
});

test("a spawned agent that stays blocked emits a warning instead of Continued on", async () => {
  const cx = fakeCx(), part = new Handoff();
  cx.sleeps = 0;
  cx.sleep = async () => {
    cx.sleeps++;
    if (cx.sleeps === 1) fake.agents.push(agent("t2", { tab_name: TAB, status: "blocked" }));
  };
  fake.props = { ...PROPS, transcript: SESSION, config: ASK };
  waits = cx;
  part.go(TO.key, cx);
  await flush();
  const notice = fake.notices.at(-1);
  assert.equal(notice.title, `${TO.label} is waiting for a response in ${TAB}`);
  assert.equal(notice.level, "warning");
  assert.equal(notice.action, undefined);
  assert.equal(cx.sleeps, 11);
});

test("a spawned agent that disappears while blocked reports it hasn't reported yet", async () => {
  const cx = fakeCx(), part = new Handoff();
  cx.sleeps = 0;
  cx.sleep = async () => {
    cx.sleeps++;
    if (cx.sleeps === 1) fake.agents.push(agent("t2", { tab_name: TAB, status: "blocked" }));
    else if (cx.sleeps === 2) fake.agents = fake.agents.filter((a) => a.address !== "t2");
  };
  fake.props = { ...PROPS, transcript: SESSION, config: ASK };
  waits = cx;
  part.go(TO.key, cx);
  await flush();
  const notice = fake.notices.at(-1);
  assert.match(notice.title, /hasn't reported/);
  assert.equal(notice.level, "warning");
  assert.equal(notice.action, undefined);
});

test("handoff under expiring-first ranks soon-resetting account first, shows its reset hint, and Enter picks it", () => {
  const now = Date.now() / 1000;
  fake.props = { ...PROPS, strategy: "expiring-first" };
  const part = new Handoff(), picked = [];
  part.go = (key) => picked.push(key);
  part.quotas = {
    [FROM.key]: { h5: { pct: 100 } },
    [TO.key]: { h5: { pct: 10 }, d7: { pct: 30, resets: now + 6 * 86400 } },
    [CODEX.key]: { h5: { pct: 20 }, d7: { pct: 60, resets: now + 3 * 3600 } },
  };
  const tree = part.render();
  const ids = tree.items.map((item) => item.key).filter((key) => key?.startsWith("handoff-row-"));
  assert.deepEqual(ids, [`handoff-row-${CODEX.key}`, `handoff-row-${TO.key}`, `handoff-row-${FROM.key}`]);
  assert.match(text(row(part, CODEX)), /^1 .*40% room · resets in 3h/);
  assert.doesNotMatch(text(row(part, TO)), /resets in/);
  find(tree, "handoff").handlers.on_key_down({ key: "enter", modifiers: {} }, fakeCx());
  assert.deepEqual(picked, [CODEX.key]);
});

test("handoff excludes a temporarily paused account from Enter recommendation and marks it paused", () => {
  const now = Date.now() / 1000;
  toggleRoutingPause(TO.key);
  fake.props = { ...PROPS, strategy: "expiring-first" };
  const part = new Handoff(), picked = [];
  part.go = (key) => picked.push(key);
  part.quotas = {
    [FROM.key]: { h5: { pct: 100 } },
    [TO.key]: { h5: { pct: 10 }, d7: { pct: 60, resets: now + 2 * 3600 } },
    [CODEX.key]: { h5: { pct: 20 }, d7: { pct: 40, resets: now + 5 * 86400 } },
  };
  const tree = part.render();
  const ids = tree.items.map((item) => item.key).filter((key) => key?.startsWith("handoff-row-"));
  assert.deepEqual(ids, [`handoff-row-${CODEX.key}`, `handoff-row-${TO.key}`, `handoff-row-${FROM.key}`]);
  assert.match(text(row(part, TO)), /paused · from a note/);
  find(tree, "handoff").handlers.on_key_down({ key: "enter", modifiers: {} }, fakeCx());
  assert.deepEqual(picked, [CODEX.key]);
});

// Straight at the process, with no popup: what it does when asked twice, or when Herdr doesn't answer.
const ask = (host, options = {}) => handoff({ home: APP, payload: { terminal: "t1", to: TO.key, from: FROM.key, space: "sp1", tab: "work", cwd: "/work/app", transcript: SESSION, reason: null },
  host: { ...fakeHost({ home: HOME, appHome: APP }), ...host }, ...options });
const kept = () => {
  const dir = outcomesFolder(APP), all = readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  rmSync(dir, { recursive: true });
  return all;
};

test("asked twice at once, one next agent starts", async () => {
  fake.agents.push(agent("t2", { status: "working" }));
  const gate = Promise.withResolvers(), first = ask({ exec: async (...args) => { await gate.promise; return fakeHost({ home: HOME, appHome: APP }).exec(...args); } });
  await assert.rejects(ask(), /already being handed off/);
  gate.resolve();
  assert.equal((await first).next.address, "t2");
  assert.equal(tabNews().length, 1);
  assert.equal(kept().length, 1);
});

test("an agent that can't be read may be working, so nothing starts beside it", async () => {
  const result = await ask({ exec: async () => ({ code: 1, stdout: "", stderr: "timeout" }) });
  assert.match(result.error, /Couldn't stop this agent/);
  assert.deepEqual([tabNews(), kept().map((r) => r.error)], [[], [result.error]]);
});

test("an agent whose space can't take a tab isn't stopped", async () => {
  const result = await ask({ canOpenIn: async () => false });
  assert.match(result.error, /wasn't stopped/);
  assert.deepEqual([calls(INTERRUPT), tabNews(), kept().length], [[], [], 1]);
});

test("a handoff killed midway is told once its process is gone, and not before", async () => {
  const gate = Promise.withResolvers(), under = ask({ canOpenIn: async () => { await gate.promise; return false; } });
  await settle();
  const running = takeOutcomes(APP), [cut] = takeOutcomes(APP, null, { ownerAlive: () => false }), again = takeOutcomes(APP);
  gate.resolve();
  await under;
  kept();
  assert.deepEqual([running, again], [[], []], "it still runs, then it is told once");
  assert.match(cut.error, /cut short.*work · /);
  assert.deepEqual([cut.terminal, cut.pid], ["t1", undefined]);
});

test("a handoff told late doesn't offer to close the previous agent", () => {
  const ended = { terminal: "t1", tab: TAB, next: { address: "t2", blocked: false }, at: 1000 };
  assert.equal(handoffNotice(ended, TO.label, false, 31000).action.name, "relevo.handoff-close-t1:t2");
  const late = handoffNotice(ended, TO.label, false, 3600000);
  assert.deepEqual([late.action, late.body], [undefined, `It is in ${TAB}.`]);
});

test("past its time nothing more starts, and one already opening is said to be checked", async () => {
  const late = Promise.withResolvers(), slow = fakeHost({ home: HOME, appHome: APP });
  const stopped = await ask({ exec: async (...args) => { await late.promise; return slow.exec(...args); } }, { limitMs: 20 });
  assert.equal(stopped.error, "It took too long");
  late.resolve();
  await settle(); await settle();
  assert.deepEqual(tabNews(), []);
  const opening = await ask({ openTab: () => new Promise(() => {}) }, { limitMs: 200 });
  assert.deepEqual([opening.error, opening.next], [undefined, null]);
  kept();
});

test("a handoff whose command failed shows what it saved: the next agent runs, or it was cut short", async () => {
  const run = async (left) => {
    fake.agents = [agent("t1", { status: "idle" })];
    fake.exec = withProcesses({ handoff: async (payload) => {
      const result = await handoff({ home: APP, payload, host: fakeHost({ home: HOME, appHome: APP, sleep: (ms) => waits.sleep(ms) }) });
      left(join(outcomesFolder(APP), `${payload.id}.json`), result);
      throw Error("exec timed out");
    } }, APP);
    const { part } = go();
    for (let i = 0; i < 500 && !part.gone && !part.error; i++) await new Promise((resolve) => setImmediate(resolve));
    return part;
  };
  const done = await run(() => {});
  assert.deepEqual([done.error, done.gone, fake.notices.at(-1).title], [null, true, `Continued on ${TO.label}`]);
  fake.notices.length = 0;
  const cut = await run((file, result) => writeFileSync(file, JSON.stringify({ ...result, pid: spawnSync("true").pid })));
  assert.deepEqual([/cut short/.test(cut.error), cut.busy, fake.notices], [true, null, []]);
});

test("asking for every outcome also removes the launch files nobody uses and what a killed secret save left; asking for one doesn't wait for that", async () => {
  let sweeps = 0;
  const drop = dropFolder(HOME), left = ["ask-1.tmp", "ask.old", "ask.new", "other"];
  mkdirSync(drop, { recursive: true, mode: 0o700 });
  for (const name of left) { if (name.startsWith("ask.")) mkdirSync(join(drop, name)); writeFileSync(join(drop, name.startsWith("ask.") ? `${name}/value` : name), "fake"); if (name !== "ask.new") utimesSync(join(drop, name), 1, 1); }
  const took = async (more) => (await main(["--home", APP, "command", JSON.stringify({ action: "handoff-outcomes", ...more })], { host: () => ({ sweepLaunches: async () => { sweeps++; } }), userHome: HOME })).output.result;
  assert.deepEqual([await took({ id: UUID }), sweeps, readdirSync(drop).length], [[], 0, 4]);
  assert.deepEqual([await took({}), sweeps, readdirSync(drop).sort()], [[], 1, ["ask.new", "other"]]);
});

test("a copy for another account never replaces a session that account has of its own", (t) => {
  const { home } = tempHome(t), src = join(home, "a", `${UUID}.jsonl`), dir = join(home, "b"), file = join(dir, `${UUID}.jsonl`), plan = { src, dir, id: UUID };
  for (const d of ["a", "b"]) mkdirSync(join(home, d));
  writeFileSync(src, "one\n");
  writeFileSync(file, "one\n");
  // Copies made before the mark existed have none.
  assert.equal(seedResume(plan), true, "the same turns");
  writeFileSync(src, "one\ntwo\n");
  assert.equal(seedResume(plan), true, "nothing the source lacks");
  writeFileSync(src, "one\ntwo\n");
  assert.equal(seedResume(plan), true, "its own copy, with nothing the source lacks");
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\n");
  writeFileSync(file, "one\ntwo\nthree\n");
  assert.equal(seedResume(plan), false, "its own copy went on by itself");
  // Back to where the session came from, whether that file has turns the copy lacks or not.
  assert.equal(seedResume({ src: file, dir: join(home, "a"), id: UUID }), false);
  assert.equal(readFileSync(src, "utf8"), "one\ntwo\n");
  writeFileSync(src, "one\ntwo\nfour\n");
  assert.equal(seedResume({ src: file, dir: join(home, "a"), id: UUID }), false);
  assert.deepEqual([readFileSync(src, "utf8"), readFileSync(file, "utf8")], ["one\ntwo\nfour\n", "one\ntwo\nthree\n"]);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".relevo-seed")), []);
});

test("two accounts on one folder, or a link to it, already share the session", (t) => {
  const { home } = tempHome(t), dir = join(home, "a"), src = join(dir, `${UUID}.jsonl`);
  mkdirSync(dir);
  writeFileSync(src, "one\n");
  symlinkSync(dir, join(home, "b"));
  for (const to of [dir, join(home, "b")]) assert.equal(seedResume({ src, dir: to, id: UUID }), true);
  assert.deepEqual(readdirSync(dir), [`${UUID}.jsonl`]);
});

test("a turn written in the account while its copy is made is not lost", (t) => {
  const { home } = tempHome(t), src = join(home, "a.jsonl"), file = join(home, "b", `${UUID}.jsonl`), real = fs.copyFileSync;
  mkdirSync(join(home, "b"));
  writeFileSync(src, "one\ntwo\n");
  writeFileSync(file, "one\n");
  t.mock.method(fs, "copyFileSync", (...args) => { real(...args); fs.appendFileSync(file, "mine\n"); });
  assert.equal(seedResume({ src, dir: join(home, "b"), id: UUID }), false);
  assert.equal(readFileSync(file, "utf8"), "one\nmine\n");
  assert.deepEqual(readdirSync(join(home, "b")), [`${UUID}.jsonl`]);
});

test("a leftover that can't be removed, or that goes meanwhile, doesn't keep the others", (t) => {
  const { home } = tempHome(t), drop = dropFolder(home), left = ["ask-1.tmp", "ask.gone", "ask.locked", "ask.z"], real = fs.lstatSync;
  mkdirSync(drop, { recursive: true });
  for (const name of left) { mkdirSync(join(drop, name)); writeFileSync(join(drop, name, "value"), "fake"); utimesSync(join(drop, name), 1, 1); }
  chmodSync(join(drop, "ask.locked"), 0o500);
  t.mock.method(fs, "lstatSync", (path, ...more) => { if (String(path).endsWith("ask.gone")) rmSync(path, { recursive: true, force: true }); return real(path, ...more); });
  sweepDrops(home);
  chmodSync(join(drop, "ask.locked"), 0o700);
  assert.deepEqual(readdirSync(drop), ["ask.locked"]);
});

test("each hour the copy that listens asks again, when a file waits", async () => {
  const asked = [], cx = fakeCx();
  let listing = "";
  fake.exec = (cmd, args) => { if (cmd === "ls") { asked.push(args); return { code: 1, stdout: listing }; } if (String(args?.at(-1)).includes("handoff-outcomes")) asked.push("took"); return null; };
  fake.props = { role: "account-status" };
  const relevo = new Relevo();
  relevo.init({}, cx);
  await settle();
  const mine = () => asked.filter((x) => x === "took" || x.some((dir) => dir.startsWith(outcomesFolder(APP))));
  assert.equal(mine().length, 1);
  for (const name of ["abc.sh", "ask.a1B2c3", "ask-1.tmp", "abc.txt"]) {
    asked.length = 0;
    listing = `/x:\n${name}\n`;
    cx.fire(3600000);
    await settle();
    assert.deepEqual(mine(), [[outcomesFolder(APP), join(APP, "relevo-workflow/launch"), dropFolder(HOME), join(HOME, ".local/state/relevo/prompts")], "took"]);
  }
  relevo.close?.();
});

test("the command that starts it, and the one that tells how it ended, carry no prompt", async () => {
  const sent = [], inner = fake.exec;
  fake.exec = (cmd, args, opts) => { sent.push([cmd, ...args].join(" ")); return inner(cmd, args, opts); };
  go({ transcript: SESSION, reason: "quota", config: ASK });
  await flush();
  const cli = sent.filter((line) => line.includes('"action":"handoff"')), told = fake.runs.map(([name]) => name).filter((name) => name.startsWith("relevo.outcome-"));
  assert.deepEqual([cli.length, told.length], [1, 1]);
  assert.doesNotMatch(cli.concat(told).join(" "), /ran out|Continue|You are/);
});

// Past the first second, when the step ignores clicks.
const answer = (part, choice, cx) => { part.askDialog.at -= 1000; click(find(part.render(), `handoff-dialog-${choice}`), cx); };
const EXAMPLE = "// Mine\nexport const ACCOUNTS = [];\n";

function withTempHandoff(t, inner = () => null, { arrives = true, status = "idle" } = {}) {
  const { home, appHome } = tempHome(t);
  const session = `${home}/${FROM.claudeDir}/projects/-work-app/${UUID}.jsonl`;
  mkdirSync(dirname(session), { recursive: true });
  writeFileSync(session, "{}\n");
  const configFile = join(appHome, "mods/relevo/config.js");
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, EXAMPLE);
  Object.assign(fake, { home, appHome, agents: [agent("t1")], read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null) });
  const cx = fakeCx(), saved = { config: {} };
  cx.sleeps = 0;
  cx.sleep = async () => {
    cx.sleeps++;
    if (arrives && !fake.agents.some((a) => a.address === "t2")) {
      fake.agents.push(agent("t2", { tab_name: TAB, status }));
    }
  };
  waits = cx;
  fake.exec = withProcesses({ handoff: async (payload) => {
    running++;
    try { return await handoff({ home: appHome, payload, host: fakeHost({ home, appHome, sleep: (ms) => waits.sleep(ms) }), config: saved.config }); }
    finally { running--; }
  } }, appHome, (cmd, args, opts) => {
    const own = inner(cmd, args, opts);
    if (own !== null && own !== undefined) return own;
    if (cmd === "hc" && args[0] === "interrupt") return outcome("stopped");
    if (cmd === "sh" && args[0] === "-c" && args[3]?.endsWith("/config.js")) {
      const r = spawnSync(cmd, args, { encoding: "utf8" });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    return null;
  });
  return { home, appHome, session, cx, saved, configFile };
}

test("first Claude resume handoff prompts inline, ignores Enter and digits, and Esc returns to the account list", () => {
  fake.props = { ...PROPS, overlay: "ov", transcript: SESSION };
  const part = new Handoff(), cx = fakeCx();
  part.quotas = { [TO.key]: { h5: { pct: 20 } }, [CODEX.key]: { h5: { pct: 20 } } };
  part.go(TO.key, cx);
  assert.equal(tabNews().length, 0);
  const dialog = part.render();
  assert.ok(find(dialog, "handoff-account-dialog"));
  assert.ok(find(dialog, "handoff-dialog-ask"));
  assert.ok(find(dialog, "handoff-dialog-skip"));

  // Habitual Enter / digit keys must not bypass the prompt.
  const press = (key, modifiers = {}) => find(part.render(), "handoff").handlers.on_key_down({ key, modifiers }, cx);
  press("enter");
  press("1");
  assert.ok(find(part.render(), "handoff-account-dialog"));
  assert.equal(tabNews().length, 0);

  // Escape returns to the account list without closing the overlay.
  press("escape");
  assert.equal(find(part.render(), "handoff-account-dialog"), null);
  assert.ok(find(part.render(), `handoff-row-${TO.key}`));
  assert.deepEqual(fake.closedOverlays, []);
});

test("choosing Skip prompt sets env var, closes overlay before saving, and persists across restart", async (t) => {
  const { session, cx, saved, configFile } = withTempHandoff(t);
  fake.props = { ...PROPS, overlay: "ov", transcript: session };
  const part = new Handoff();
  part.go(TO.key, cx);
  answer(part, "skip", cx);
  await flush();

  const argv = tabNews()[0].argv;
  const script = argv[argv.indexOf("-ilc") + 1];
  assert.match(script, /^export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG="\$1"; /);
  assert.equal(argv[argv.indexOf("-ilc") + 3], "1");
  // Overlay closed and save command dispatched; config.js is not written by the popup itself.
  assert.deepEqual(fake.closedOverlays, ["ov"]);
  assert.equal(readFileSync(configFile, "utf8"), EXAMPLE);
  assert.ok(fake.runs.some(([name]) => name === SAVE_COMMAND), "popup dispatches sidebar save command after closing");

  // Sidebar executes the save command and writes config.js atomically.
  const relevo = new Relevo();
  relevo.command("save-account-dialog", fakeCx());
  await flush();
  assert.match(readFileSync(configFile, "utf8"), /export const HANDOFF_ACCOUNT_DIALOG = "skip";/);

  // After the reload, the written config.js is what the popup and the process read.
  fake.runs.length = 0;
  fake.agents = [agent("t1")];
  saved.config = await import(`${pathToFileURL(configFile).href}?t=${Date.now()}`);
  fake.props = { ...PROPS, overlay: "ov2", transcript: session, config: saved.config };
  const fresh = new Handoff();
  fresh.go(TO.key, cx);
  assert.equal(find(fresh.render(), "handoff-account-dialog"), null, "persisted choice skips prompt on restart");
  await flush();
  const nextArgv = tabNews()[0].argv;
  assert.match(nextArgv[nextArgv.indexOf("-ilc") + 1], /^export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG="\$1"; /);
});

test("choosing Let Claude ask omits env var, reports blocked tab, and persists across restart", async (t) => {
  const { session, cx, saved, configFile } = withTempHandoff(t, () => null, { status: "blocked" });
  fake.props = { ...PROPS, overlay: "ov", transcript: session };
  const part = new Handoff();
  part.go(TO.key, cx);
  answer(part, "ask", cx);
  await flush();

  const argv = tabNews()[0].argv;
  assert.doesNotMatch(argv[argv.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);
  const notice = fake.notices.at(-1);
  assert.equal(notice.title, `${TO.label} is waiting for a response in ${TAB}`);
  assert.equal(notice.level, "warning");
  assert.equal(notice.action, undefined);
  assert.ok(fake.runs.some(([name]) => name === SAVE_COMMAND));

  const relevo = new Relevo();
  relevo.command("save-account-dialog", fakeCx());
  await flush();
  assert.match(readFileSync(configFile, "utf8"), /export const HANDOFF_ACCOUNT_DIALOG = "ask";/);

  // After the reload it starts at once and still omits the env var.
  fake.runs.length = 0;
  fake.agents = [agent("t1")];
  saved.config = await import(`${pathToFileURL(configFile).href}?t=${Date.now()}`);
  fake.props = { ...PROPS, overlay: "ov2", transcript: session, config: saved.config };
  const fresh = new Handoff();
  fresh.go(TO.key, cx);
  assert.equal(find(fresh.render(), "handoff-account-dialog"), null);
  await flush();
  assert.doesNotMatch(tabNews()[0].argv[tabNews()[0].argv.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);
});

test("failed first attempt after prompt does not save; retry prompts and saves on success", async (t) => {
  let failStop = true;
  const { session, cx, configFile } = withTempHandoff(t, (cmd, args) => (
    cmd === "hc" && args[0] === "interrupt" ? outcome(failStop ? "still_working" : "stopped") : null
  ));
  fake.props = { ...PROPS, overlay: "ov", transcript: session };
  const part = new Handoff();
  part.go(TO.key, cx);
  answer(part, "skip", cx);
  await flush();

  assert.match(part.error, /Couldn't stop/);
  assert.equal(part.busy, null);
  assert.deepEqual(fake.closedOverlays, []);
  assert.equal(fake.runs.some(([name]) => name === SAVE_COMMAND), false);
  assert.equal(readFileSync(configFile, "utf8"), EXAMPLE);

  // Retry prompts again cleanly, and on success saves config.js.
  failStop = false;
  part.go(TO.key, cx);
  assert.ok(find(part.render(), "handoff-account-dialog"), "failed first attempt does not skip future prompt");
  answer(part, "ask", cx);
  await flush();
  assert.ok(fake.runs.some(([name]) => name === SAVE_COMMAND));
  const relevo = new Relevo();
  relevo.command("save-account-dialog", fakeCx());
  await flush();
  assert.match(readFileSync(configFile, "utf8"), /export const HANDOFF_ACCOUNT_DIALOG = "ask";/);
});

test("tellHandoff notifies all pending outcomes before persisting saveAccountDialog once", async (t) => {
  const { appHome, configFile } = withTempHandoff(t);
  const events = [];
  const inner = fake.exec;
  fake.exec = (cmd, args, opts) => {
    if (cmd === "sh" && args[0] === "-c" && args[3] === configFile) events.push("write-config");
    return inner(cmd, args, opts);
  };
  const dir = outcomesFolder(appHome);
  mkdirSync(dir, { recursive: true });
  const id1 = "11111111-1111-4111-8111-111111111111", id2 = "22222222-2222-4222-8222-222222222222";
  writeFileSync(join(dir, `${id1}.json`), JSON.stringify({ id: id1, kind: "handoff", terminal: "t1", to: TO.key, tab: TAB, next: { address: "t2", blocked: false }, saveAccountDialog: { choice: "ask", at: 1 }, at: Date.now() }));
  writeFileSync(join(dir, `${id2}.json`), JSON.stringify({ id: id2, kind: "send", name: "api", at: Date.now() }));

  const origPush = fake.notices.push.bind(fake.notices);
  fake.notices.push = (...items) => { events.push(`notice:${items[0].title}`); return origPush(...items); };
  await tellHandoff(null, fakeCx());

  assert.equal(fake.notices.length, 2);
  assert.equal(events.at(-1), "write-config", "config write happens once after all notices");
  assert.equal(events.filter((e) => e === "write-config").length, 1);
  assert.match(readFileSync(configFile, "utf8"), /export const HANDOFF_ACCOUNT_DIALOG = "ask";/);
});

test("of two first answers the newest wins, whichever handoff ends first, and a choice made in Settings stays", async (t) => {
  const { configFile } = withTempHandoff(t);
  const older = { choice: "skip", at: 1 }, newer = { choice: "ask", at: 2 }, saved = () => /HANDOFF_ACCOUNT_DIALOG = "(\w+)"/.exec(readFileSync(configFile, "utf8"))?.[1];
  for (const order of [[older, newer], [newer, older]]) {
    fake.stored = {};
    writeFileSync(configFile, EXAMPLE);
    for (const each of order) { answerAccountDialog(each); await saveAccountDialog(); }
    assert.equal(saved(), "ask");
  }
  assert.ok(readFileSync(configFile, "utf8").startsWith(EXAMPLE), "the rest of the file stays as it was");

  writeFileSync(configFile, `${EXAMPLE}export const HANDOFF_ACCOUNT_DIALOG = "skip";\n`);
  answerAccountDialog({ choice: "ask", at: 3 });
  await saveAccountDialog();
  assert.equal(saved(), "skip");
  assert.deepEqual(fake.notices, []);
});

test("an answer waits while a dialog with edits is open, and is saved when it closes or the mod reloads", async (t) => {
  const { configFile } = withTempHandoff(t), asks = () => readFileSync(configFile, "utf8").includes('HANDOFF_ACCOUNT_DIALOG = "ask"');
  const open = (role) => { fake.props = { role }; const view = new Relevo(), cx = fakeCx(); view.init({}, cx); return view; };
  const dialog = open("settings");
  answerAccountDialog({ choice: "ask", at: 1 });
  await saveAccountDialog();
  assert.equal(asks(), false);
  await dialog.close(fakeCx());
  assert.deepEqual(fake.runs.at(-1), [SAVE_COMMAND, undefined]);
  await saveAccountDialog();
  assert.equal(asks(), true);

  // A reload that never closed the dialog.
  writeFileSync(configFile, EXAMPLE);
  fake.stored = {};
  open("settings");
  answerAccountDialog({ choice: "ask", at: 2 });
  const sidebar = open("account-status");
  await until(asks);
  assert.equal(asks(), true);
  await sidebar.close(fakeCx());
});

test("an answer that can't be saved says so and leaves config.js alone", async (t) => {
  const { appHome, configFile } = withTempHandoff(t), other = 'const HANDOFF_ACCOUNT_DIALOG = "ask";\nexport { HANDOFF_ACCOUNT_DIALOG };\n';
  writeFileSync(configFile, other);
  answerAccountDialog({ choice: "skip", at: 1 });
  await saveAccountDialog();
  assert.equal(readFileSync(configFile, "utf8"), other);

  const target = join(appHome, "outside.js");
  writeFileSync(target, "untouched");
  rmSync(configFile);
  symlinkSync(target, configFile);
  answerAccountDialog({ choice: "skip", at: 2 });
  await saveAccountDialog();
  assert.equal(readFileSync(target, "utf8"), "untouched");
  assert.deepEqual(fake.notices.map((n) => [n.title, n.level]), Array(2).fill(["Could not save account prompt choice", "warning"]));
});

test("a double click on an account doesn't answer the step it opens", () => {
  fake.props = { ...PROPS, transcript: SESSION };
  const part = new Handoff(), cx = fakeCx();
  part.go(TO.key, cx);
  click(find(part.render(), "handoff-dialog-skip"), cx);
  assert.ok(part.askDialog);
  assert.equal(part.busy, undefined);
});

test("Desktop cross-account Fork prompts on first handoff and sets min height 188", () => {
  openDesktopHandoff({ id: "local_1", title: "Bridge", project: "app", cwd: "/work/app", account: FROM.key, transcript: SESSION });
  const ov = fake.overlays.at(-1);
  assert.ok(ov.height >= 188, `expected height >= 188, got ${ov.height}`);
  fake.props = { ...ov.props, overlay: "ov" };
  const part = new Handoff(), cx = fakeCx();
  part.go(TO.key, cx);
  assert.ok(find(part.render(), "handoff-account-dialog"));
  assert.equal(tabNews().length, 0);
});

test("direct runtime handoff is fail-closed without accountDialog and rejects invalid values", async () => {
  fake.agents.push(agent("t2", { status: "working" }));
  const res = await ask({}, { config: {} });
  assert.equal(res.error, undefined);
  assert.doesNotMatch(tabNews()[0].argv[tabNews()[0].argv.indexOf("-ilc") + 1], /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);
  kept();

  await assert.rejects(
    () => handoff({
      home: APP,
      payload: { terminal: "t1", to: TO.key, from: FROM.key, space: "sp1", tab: "work", cwd: "/work/app", transcript: SESSION, accountDialog: { choice: "always", at: 1 } },
      host: fakeHost({ home: HOME, appHome: APP }),
      config: {},
    }),
    /Choose an agent and an account/,
  );
});

test("a first choice is saved only with a handoff that worked, even with the popup closed", async () => {
  const start = () => handoff({
    home: APP,
    payload: { terminal: "t1", to: TO.key, from: FROM.key, space: "sp1", tab: "work", cwd: "/work/app", transcript: SESSION, accountDialog: { choice: "skip", at: 5 } },
    host: fakeHost({ home: HOME, appHome: APP }),
    config: {},
  });
  hc(outcome("still_working"));
  await start();
  const [failed] = kept();
  assert.match(failed.error, /Couldn't stop/);
  assert.equal(failed.saveAccountDialog, undefined);

  hc();
  fake.agents.push(agent("t2", { status: "working" }));
  await start();
  assert.deepEqual(kept()[0].saveAccountDialog, { choice: "skip", at: 5 });
});

test("a Fable agent is not offered an account out of Fable until its mark is cleared; an Opus one is", async () => {
  const { FABLE_LIMITS } = await import("../lib/quota-routing.js");
  const now = Date.now() / 1000, cx = fakeCx();
  const q = (pct) => ({ updated: now, h5: { pct, resets: now + 3600 }, d7: { pct, resets: now + 2 * 86400 } });
  fake.stored[FABLE_LIMITS] = { [TO.key]: { at: now - 60, resets: now + 2 * 86400 } };
  const view = new Handoff(), picked = [];
  view.quotas = { [FROM.key]: q(40), [TO.key]: q(20), [CODEX.key]: q(50) };
  view.go = (to) => picked.push(to);
  const enter = (model) => { fake.props = { ...PROPS, model }; view.key({ key: "enter" }, cx); return picked.at(-1); };

  assert.equal(enter("opus"), TO.key);
  assert.doesNotMatch(text(find(view.render(), `handoff-row-${TO.key}`)), /Fable/);
  assert.equal(enter("fable"), CODEX.key);
  const tree = view.render();
  assert.match(text(find(tree, `handoff-row-${TO.key}`)), /Fable full · ~/);
  find(tree, `handoff-clear-fable-${TO.key}`).handlers.on_click({}, cx);
  assert.equal(picked.length, 2, "Clear does not start a handoff");
  assert.equal(enter("fable"), TO.key);
});
