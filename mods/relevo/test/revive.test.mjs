import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";

import {
  REBOOT_DROP,
  RESUME_LABEL,
  buildResumeArgv,
  classifyBootDrop,
  classifyStopCause,
  missingAccountOf,
  normalizeAccount,
  normalizeCodexHome,
  parseBootId,
  parseEnvFromPs,
  stripResumeFlags,
} from "../lib/revive.js";

const { ACCOUNTS, resumeArgv } = await import("../accounts.js");
const { ReviveWatch, restartDroppedAgent, dismissDroppedAgents, resetReviveHandled } = await import("../revive-watch.js");
const { Inbox } = await import("../inbox.js");

beforeEach(() => {
  resetFake();
  resetReviveHandled();
});

test("stripResumeFlags and buildResumeArgv handle Claude, Codex, and Agy cleanly", () => {
  const claude = stripResumeFlags(["claude", "--model", "opus", "--tools", "Read,Write", "--resume", "old-123", "--continue", "--", "fix the bug"]);
  assert.equal(claude.kind, "claude");
  assert.deepEqual(claude.argv, ["claude", "--model", "opus", "--tools", "Read,Write"]);
  assert.deepEqual(buildResumeArgv("claude", claude.argv, "sess-abc"), ["claude", "--model", "opus", "--tools", "Read,Write", "--resume", "sess-abc"]);

  const codex = stripResumeFlags(["codex", "resume", "old-456", "--oss", "-m", "gpt-6-luna", "--last", "-c", 'service_tier="fast"']);
  assert.equal(codex.kind, "codex");
  assert.deepEqual(codex.argv, ["codex", "--oss", "-m", "gpt-6-luna", "-c", 'service_tier="fast"']);
  assert.deepEqual(buildResumeArgv("codex", codex.argv, "sess-xyz"), ["codex", "resume", "--oss", "-m", "gpt-6-luna", "-c", 'service_tier="fast"', "sess-xyz"]);

  const agy = stripResumeFlags(["agy", "--model", "gemini-4-carbon-high", "-i", "-dashed prompt", "--resume", "old"]);
  assert.equal(agy.kind, "agy");
  assert.deepEqual(agy.argv, ["agy", "--model", "gemini-4-carbon-high"]);
  assert.deepEqual(buildResumeArgv("agy", agy.argv, "sess-99"), ["agy", "--model", "gemini-4-carbon-high", "--resume", "sess-99"]);

  assert.throws(() => buildResumeArgv("claude", ["claude"], "bad id/with spaces"), /Invalid session id/);
});

test("parseBootId and classifyBootDrop separate reboot drops from same-boot exits", () => {
  assert.equal(parseBootId("{ sec = 1732900000, usec = 123456 } Fri Nov 29 2026", ""), "1732900000.123456");
  assert.equal(parseBootId("", "9a8b7c6d-1111-2222-3333-444455556666\n"), "9a8b7c6d-1111-2222-3333-444455556666");

  const rec = { kind: "claude", session: "s1", boot: "1732900000.123456", stopped: false };
  assert.equal(classifyBootDrop(rec, { currentBoot: "1732999999.000000", agentRunning: false, foregroundIsShell: true }), "reboot-dropped");
  assert.equal(classifyBootDrop(rec, { currentBoot: "1732900000.123456", agentRunning: false, foregroundIsShell: true }), "stopped-this-boot");
  assert.equal(classifyBootDrop({ ...rec, stopped: true }, { currentBoot: "1732999999.000000", agentRunning: false, foregroundIsShell: true }), "already-stopped");
});

test("classifyStopCause separates plan limits, human stops, and errors without false 429 matches", () => {
  assert.equal(classifyStopCause({ humanStopped: true }).stoppedBy, "you");
  const lim = classifyStopCause({ error: { msg: "Individual quota reached. Resets in 2h10m." } });
  assert.equal(lim.stoppedBy, "limit");
  assert.match(lim.stoppedWhy, /quota reached/i);
  assert.equal(classifyStopCause({ error: "SyntaxError at line 429" }).stoppedBy, "error");
  assert.equal(classifyStopCause({ error: "HTTP 429 Too Many Requests" }).stoppedBy, "limit");
  assert.equal(classifyStopCause({ error: "SIGKILL", exitCode: 137 }).stoppedBy, "error");
});

test("ReviveWatch records running sessions, marks same-boot exits stopped, and surfaces reboot drops", async () => {
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl" && args[1] === "kern.boottime") return { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" };
    return { code: 0, stdout: "" };
  };
  fake.agents = [{ address: "t-live", status: "working" }];
  fake.terminals = [
    {
      address: "t-live", state: "live", cwd: "/code/app",
      foreground: { argv: ["claude", "--model", "opus"], cwd: "/code/app" },
      labels: { "agent.session": "sess-live" },
    },
    {
      address: "t-exited", state: "live", cwd: "/code/app",
      foreground: { argv: ["zsh"] },
      labels: { [RESUME_LABEL]: JSON.stringify({ kind: "claude", session: "s-exit", argv: ["claude"], cwd: "/code/app", boot: "2000.1", stopped: false }) },
    },
    {
      address: "t-reboot", state: "live", cwd: "/code/api",
      foreground: { argv: ["zsh"] },
      labels: { [RESUME_LABEL]: JSON.stringify({ kind: "codex", session: "s-reb", argv: ["codex"], cwd: "/code/api", boot: "1000.1", stopped: false }) },
    },
  ];

  const watch = new ReviveWatch();
  await watch.tick();

  // Live agent got its resume label recorded
  assert.ok(calls(/^hc label t-live relevo\.resume=/).length === 1);
  // Same-boot exit got marked stopped: true (never revived)
  assert.ok(calls(/^hc label t-exited relevo\.resume=.*"stopped":true/).length === 1);
  // Prior-boot drop surfaced in REBOOT_DROP
  assert.equal(fake.stored[REBOOT_DROP].length, 1);
  assert.equal(fake.stored[REBOOT_DROP][0].address, "t-reboot");

  // Restart one opens resumed session via openInFolder (space.new/tab.new) and clears it from REBOOT_DROP
  await restartDroppedAgent(fake.stored[REBOOT_DROP][0]);
  assert.ok(fake.runs.some(([cmd, args]) => (cmd === "space.new" || cmd === "tab.new") && args.folder === "/code/api" && args.argv.includes("codex") && args.argv.includes("s-reb")));
  assert.deepEqual(fake.stored[REBOOT_DROP], []);

  // Tampered label argv is rejected.
  await assert.rejects(
    restartDroppedAgent({ address: "t-evil", kind: "claude", session: "s1", argv: ["/bin/sh", "-c", "id"], cwd: "/code/api" }),
    /unrecognized agent command/,
  );

  // Dismiss clears list and prevents next tick from resurrecting it even if label hasn't updated yet.
  fake.stored[REBOOT_DROP] = [{ address: "t-reboot", kind: "codex", session: "s-reb", argv: ["codex"], cwd: "/code/api", boot: "1000.1" }];
  await dismissDroppedAgents(fake.stored[REBOOT_DROP]);
  assert.deepEqual(fake.stored[REBOOT_DROP], []);
  await watch.tick();
  assert.deepEqual(fake.stored[REBOOT_DROP], []);
});

test("account and CODEX_HOME helpers validate strictly", () => {
  assert.equal(normalizeAccount("work"), "work");
  assert.equal(normalizeAccount("  work  "), "work");
  assert.equal(normalizeAccount(""), null);
  assert.equal(normalizeAccount("bad\nkey"), null);
  assert.equal(normalizeAccount(null), null);

  assert.equal(missingAccountOf({ kind: "claude", account: "work" }, ACCOUNTS), null);
  assert.equal(missingAccountOf({ kind: "claude", account: null }, ACCOUNTS), null);
  assert.equal(missingAccountOf({ kind: "claude" }, ACCOUNTS), null);
  assert.equal(missingAccountOf({ kind: "claude", account: "deleted-work" }, ACCOUNTS), "deleted-work");
  assert.equal(missingAccountOf({ kind: "claude", account: "codex" }, ACCOUNTS), "codex");
  assert.equal(missingAccountOf({ kind: "claude", account: "bad\nkey" }, ACCOUNTS), "bad key");
  assert.equal(missingAccountOf({ kind: "codex", account: "deleted-work" }, ACCOUNTS), null);

  assert.equal(normalizeCodexHome("/home/test/.codex-work", "/home/test"), "/home/test/.codex-work");
  assert.equal(normalizeCodexHome("~/.codex-work/", "/home/test"), "/home/test/.codex-work");
  assert.equal(normalizeCodexHome("/home/test/.codex", "/home/test"), null);
  assert.equal(normalizeCodexHome("~/.codex", "/home/test"), null);
  assert.equal(normalizeCodexHome("/tmp/evil", "/home/test"), null);
  assert.equal(normalizeCodexHome("/home/test2/.codex-work", "/home/test"), null);
  assert.equal(normalizeCodexHome("/home/test/../other/.codex", "/home/test"), null);
  assert.equal(normalizeCodexHome("/home/test/.codex\nevil", "/home/test"), null);

  assert.equal(parseEnvFromPs("codex --model m HOME=/home/test CODEX_HOME=/home/test/.codex-work PATH=/bin", "CODEX_HOME"), "/home/test/.codex-work");
  assert.equal(parseEnvFromPs("codex -p CODEX_HOME=/tmp/arg CODEX_HOME=/home/test/.codex-work", "CODEX_HOME"), "/home/test/.codex-work");
  assert.equal(parseEnvFromPs("codex MY_CODEX_HOME=/home/test/.codex-work", "CODEX_HOME"), null);
});

test("resumeArgv passes extra args and session id strictly as positional parameters without --fork-session", () => {
  const work = ACCOUNTS.find((a) => a.key === "work");
  assert.ok(work, "work account should be configured in default config.js");
  const uuid = "11111111-2222-3333-4444-555555555555";
  const evilVal = "$(touch /tmp/pwned); id";
  const argv = resumeArgv("work", uuid, ["--model", "opus", "--name", evilVal]);
  const scriptIdx = argv.indexOf("-ilc") + 1;
  const script = argv[scriptIdx];
  const positional = argv.slice(scriptIdx + 2);

  assert.ok(script.includes(work.launcher), `expected launcher in script: ${script}`);
  assert.ok(script.includes("--resume"), "expected --resume in script");
  assert.ok(!script.includes("--fork-session"), "must not pass --fork-session");
  assert.ok(!script.includes("opus") && !script.includes(evilVal) && !script.includes(uuid), "args/id must not be interpolated into shell script");
  assert.deepEqual(positional, [uuid, "--model", "opus", "--name", evilVal]);

  assert.throws(() => resumeArgv("missing", uuid, [], { strict: true }), /not configured/);
  assert.throws(() => resumeArgv("work", "--evil", [], { allowNonUuid: true }), /Invalid session id/);
  assert.ok(resumeArgv("work", "sess-non-uuid", ["--model", "sonnet"], { allowNonUuid: true }).includes("sess-non-uuid"));

  // More than 9 positional parameters brace ${10}+ so POSIX sh does not expand $10 as ${1}0.
  const many = ["--model", "opus", "--add-dir", "a", "--add-dir", "b", "--allowedTools", "Read", "--name", "ten-plus"];
  const bigArgv = resumeArgv("work", "11111111-2222-3333-4444-555555555555", many);
  const bigScript = bigArgv[bigArgv.indexOf("-ilc") + 1];
  assert.match(bigScript, /"\$\{10\}"/);
  assert.match(bigScript, /"\$\{11\}"/);
  assert.doesNotMatch(bigScript, /"\$10"/);

  // parseEnvFromPs preserves spaces in macOS paths and rejects invalid env names.
  assert.equal(
    parseEnvFromPs("codex HOME=/Users/alice CODEX_HOME=/Users/alice/Library/Application Support/codex-work PATH=/usr/bin", "CODEX_HOME"),
    "/Users/alice/Library/Application Support/codex-work",
  );
  assert.equal(parseEnvFromPs("CODEX_HOME=/home/test/.codex-work", "BAD-KEY"), null);
});

test("ReviveWatch saves agent.account (and null when absent) plus custom CODEX_HOME", async () => {
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl" && args[1] === "kern.boottime") return { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" };
    if (cmd === "ps" && args.includes("4242")) {
      return { code: 0, stdout: "codex --model gpt-6-luna HOME=/home/test CODEX_HOME=/home/test/.codex-work\n" };
    }
    return { code: 0, stdout: "" };
  };
  fake.agents = [{ address: "t-work" }, { address: "t-plain" }, { address: "t-codex" }];
  fake.terminals = [
    {
      address: "t-work", state: "live", cwd: "/code/work-app",
      foreground: { argv: ["claude", "--model", "opus", "--resume", "old-1"], cwd: "/code/work-app" },
      labels: { "agent.session": "sess-work", "agent.account": "work" },
    },
    {
      address: "t-plain", state: "live", cwd: "/code/plain-app",
      foreground: { argv: ["claude"], cwd: "/code/plain-app" },
      labels: { "agent.session": "sess-plain", "agent.account": "" },
    },
    {
      address: "t-codex", state: "live", cwd: "/code/codex-app",
      foreground: { pid: 4242, argv: ["codex", "-m", "gpt-6-luna"], cwd: "/code/codex-app" },
      labels: { "agent.session": "sess-codex" },
    },
  ];

  const watch = new ReviveWatch();
  await watch.tick();

  const parseWritten = (addr) => {
    const call = calls(new RegExp(`^hc label ${addr} relevo\\.resume=`)).at(-1);
    assert.ok(call, `expected label write for ${addr}`);
    return JSON.parse(call.slice(call.indexOf("relevo.resume=") + "relevo.resume=".length));
  };

  const workRec = parseWritten("t-work");
  assert.equal(workRec.account, "work");
  assert.deepEqual(workRec.argv, ["claude", "--model", "opus"]);

  const plainRec = parseWritten("t-plain");
  assert.equal(plainRec.account, null);

  const codexRec = parseWritten("t-codex");
  assert.equal(codexRec.account, null);
  assert.equal(codexRec.codexHome, "/home/test/.codex-work");
});

test("restartDroppedAgent preserves secondary Claude account, skips deleted accounts, keeps legacy path, and restores CODEX_HOME", async () => {
  const work = ACCOUNTS.find((a) => a.key === "work");
  assert.ok(work);

  // 1. Secondary Claude account ("work") uses its configured launcher with cleaned args + --resume <id>.
  const workEntry = {
    address: "t-work", kind: "claude", session: "11111111-2222-3333-4444-555555555555",
    argv: ["claude", "--model", "opus", "--fork-session", "--name", "$(evil)"],
    cwd: "/code/work-app", boot: "1000.1", account: "work",
  };
  fake.stored[REBOOT_DROP] = [workEntry];
  const r1 = await restartDroppedAgent(workEntry);
  assert.equal(r1.status, "restarted");
  assert.equal(r1.account, "work");
  const launch = fake.runs.find(([cmd]) => cmd === "space.new" || cmd === "tab.new")?.[1];
  assert.ok(launch);
  const scriptIdx = launch.argv.indexOf("-ilc") + 1;
  const script = launch.argv[scriptIdx];
  const positional = launch.argv.slice(scriptIdx + 2);
  assert.ok(script.includes(work.launcher), `expected work launcher in ${script}`);
  assert.ok(script.includes("--resume"));
  assert.ok(!script.includes("--fork-session"));
  assert.ok(!script.includes("$(evil)"));
  assert.deepEqual(positional, ["11111111-2222-3333-4444-555555555555", "--model", "opus", "--name", "$(evil)"]);
  assert.deepEqual(fake.stored[REBOOT_DROP], []);

  // 2. Deleted/missing account refuses to fall back to default account and leaves entry pending with warning.
  fake.runs = [];
  const missingEntry = {
    address: "t-gone", kind: "claude", session: "22222222-2222-3333-4444-555555555555",
    argv: ["claude", "--model", "opus"], cwd: "/code/gone-app", boot: "1000.1", account: "old-work",
  };
  fake.stored[REBOOT_DROP] = [missingEntry];
  const r2 = await restartDroppedAgent(missingEntry);
  assert.equal(r2.status, "skipped");
  assert.equal(r2.reason, "missing-account");
  assert.equal(r2.account, "old-work");
  assert.match(r2.warning, /old-work/);
  assert.equal(fake.runs.length, 0, "must not launch on default account");
  assert.equal(fake.stored[REBOOT_DROP].length, 1, "skipped entry remains visible until resolved or dismissed");

  // 3. Legacy record without account field still resumes via default path.
  const legacyEntry = {
    address: "t-legacy", kind: "claude", session: "sess-legacy",
    argv: ["claude", "--model", "sonnet"], cwd: "/code/legacy-app", boot: "1000.1",
  };
  fake.stored[REBOOT_DROP] = [legacyEntry];
  const r3 = await restartDroppedAgent(legacyEntry);
  assert.equal(r3.status, "restarted");
  const legacyLaunch = fake.runs.at(-1)?.[1];
  assert.ok(legacyLaunch);
  assert.ok(legacyLaunch.argv.includes("claude") && legacyLaunch.argv.includes("--resume") && legacyLaunch.argv.includes("sess-legacy"));

  // 4. Codex record with valid custom CODEX_HOME restores it via positional param; invalid path throws.
  fake.runs = [];
  const codexEntry = {
    address: "t-cx", kind: "codex", session: "sess-cx",
    argv: ["codex", "-m", "gpt-6-luna"], cwd: "/code/cx-app", boot: "1000.1",
    codexHome: "/home/test/.codex-work",
  };
  fake.stored[REBOOT_DROP] = [codexEntry];
  const r4 = await restartDroppedAgent(codexEntry);
  assert.equal(r4.status, "restarted");
  const cxLaunch = fake.runs.at(-1)?.[1];
  const cxScriptIdx = cxLaunch.argv.indexOf("-ilc") + 1;
  assert.ok(cxLaunch.argv[cxScriptIdx].includes('CODEX_HOME="$1"'));
  assert.ok(!cxLaunch.argv[cxScriptIdx].includes("/home/test/.codex-work"));
  assert.deepEqual(cxLaunch.argv.slice(cxScriptIdx + 2), ["/home/test/.codex-work", "codex", "resume", "-m", "gpt-6-luna", "sess-cx"]);

  await assert.rejects(
    restartDroppedAgent({ ...codexEntry, address: "t-cx-bad", codexHome: "/tmp/outside-home" }),
    /Invalid CODEX_HOME/,
  );
});

test("Inbox reboot card warns on missing account and Restart all skips it while restarting valid entries", async () => {
  fake.exec = (cmd) => {
    if (cmd === "gh") return { stdout: JSON.stringify({ data: { viewer: { login: "me", pullRequests: { nodes: [] } }, search: { nodes: [] } } }) };
    return { code: 0, stdout: "" };
  };
  const workEntry = {
    address: "t-work", kind: "claude", session: "11111111-2222-3333-4444-555555555555",
    argv: ["claude", "--model", "opus"], cwd: "/code/work-app", boot: "1000.1", account: "work",
  };
  const missingEntry = {
    address: "t-gone", kind: "claude", session: "22222222-2222-3333-4444-555555555555",
    argv: ["claude", "--model", "opus"], cwd: "/code/gone-app", boot: "1000.1", account: "old-work",
  };
  fake.stored[REBOOT_DROP] = [workEntry, missingEntry];

  const inbox = new Inbox();
  const cx = fakeCx();
  inbox.init({}, cx);
  await flush();

  const tree = inbox.render(cx);
  const warnRow = find(tree, "reboot-missing-t-gone");
  assert.ok(warnRow, "expected missing-account warning row in reboot card");
  assert.match(text(warnRow), /old-work/);
  assert.match(text(warnRow), /gone-app/);

  const restartBtn = find(tree, "reboot-restart-all");
  assert.ok(restartBtn, "expected Restart all button");
  click(restartBtn, cx);
  await flush();

  // Only the valid work session launched; missing-account session was skipped with a warning notice.
  const launched = fake.runs.filter(([cmd]) => cmd === "space.new" || cmd === "tab.new");
  assert.equal(launched.length, 1);
  assert.equal(launched[0][1].folder, "/code/work-app");
  assert.ok(fake.notices.some((n) => n.level === "warning" && /old-work/.test(n.body)));
  assert.deepEqual(fake.stored[REBOOT_DROP].map((e) => e.address), ["t-gone"]);
});
