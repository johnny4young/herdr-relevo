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
  formatResumeCommand,
  missingAccountOf,
  normalizeAccount,
  normalizeCodexHome,
  parseBootId,
  parseEnvFromPs,
  stripResumeFlags,
} from "../lib/revive.js";
import { shellArgs, shellScript } from "../lib/session-env.js";

const { ACCOUNTS, CODEX } = await import("../accounts.js");
const { PROVIDERS } = await import("../lib/providers.js");
const { sessionCommand } = await import("../lib/launch.js");
const { REVIEWER_SESSION_LABEL } = await import("../lib/agent-wait.js");
const { ReviveWatch, restartDroppedAgent, dismissDroppedAgents, resetReviveHandled } = await import("../revive-watch.js");
const { Inbox } = await import("../inbox.js");

const codexScript = (launcher) => `${sessionCommand(PROVIDERS.codex, launcher)} "$@"`;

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

  const agy = stripResumeFlags(["agy", "--mode", "plan", "--settings", '{"toolPermission":"request-review"}', "--model", "gemini-4-carbon-high", "-i", "-dashed prompt", "--resume", "old"]);
  assert.equal(agy.kind, "agy");
  assert.deepEqual(agy.argv, ["agy", "--mode", "plan", "--settings", '{"toolPermission":"request-review"}', "--model", "gemini-4-carbon-high"]);
  assert.deepEqual(buildResumeArgv("agy", agy.argv, "sess-99"), ["agy", "--mode", "plan", "--settings", '{"toolPermission":"request-review"}', "--model", "gemini-4-carbon-high", "--resume", "sess-99"]);

  assert.throws(() => buildResumeArgv("claude", ["claude"], "bad id/with spaces"), /Invalid session id/);
});

test("stripResumeFlags preserves unlisted, variadic, and repeated flags while dropping prompts", () => {
  const cases = [
    [
      ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
      ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
      ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web", "--resume", "S1"],
    ],
    [
      ["claude", "--channels", "plugin:mensajes", "--verbose", "fix it"],
      ["claude", "--channels", "plugin:mensajes", "--verbose"],
      ["claude", "--channels", "plugin:mensajes", "--verbose", "--resume", "S1"],
    ],
    [
      ["claude", "--append-system-prompt-file", "p.md", "go"],
      ["claude", "--append-system-prompt-file", "p.md"],
      ["claude", "--append-system-prompt-file", "p.md", "--resume", "S1"],
    ],
    [
      ["claude", "--unknown-opt", "val", "fix it"],
      ["claude", "--unknown-opt", "val"],
      ["claude", "--unknown-opt", "val", "--resume", "S1"],
    ],
    [
      ["claude", "--unknown-opt", "val"],
      ["claude", "--unknown-opt", "val"],
      ["claude", "--unknown-opt", "val", "--resume", "S1"],
    ],
    [
      ["claude", "--verbose", "fix it"],
      ["claude", "--verbose"],
      ["claude", "--verbose", "--resume", "S1"],
    ],
    [
      ["claude", "--dangerously-skip-permissions", "--bare", "fix it"],
      ["claude", "--dangerously-skip-permissions", "--bare"],
      ["claude", "--dangerously-skip-permissions", "--bare", "--resume", "S1"],
    ],
    [
      ["claude", "--channels=plugin:mensajes", "fix it"],
      ["claude", "--channels=plugin:mensajes"],
      ["claude", "--channels=plugin:mensajes", "--resume", "S1"],
    ],
    [
      ["claude", "--", "fix it"],
      ["claude"],
      ["claude", "--resume", "S1"],
    ],
    [
      ["claude", "--allowed-tools", "Bash", "Read", "Edit", "--model", "opus", "fix it"],
      ["claude", "--allowed-tools", "Bash", "Read", "Edit", "--model", "opus"],
      ["claude", "--allowed-tools", "Bash", "Read", "Edit", "--model", "opus", "--resume", "S1"],
    ],
    [
      ["claude", "-r", "old-1", "--resume=old-2", "--session-id", "u1", "--session-id=u2", "--resume-session-at", "m1", "--fork-session", "-c", "--continue", "-n", "keep me"],
      ["claude", "-n", "keep me"],
      ["claude", "-n", "keep me", "--resume", "S1"],
    ],
    [
      ["codex", "-c", "model_reasoning_effort=high", "-c", "sandbox_mode=workspace-write", "do task"],
      ["codex", "-c", "model_reasoning_effort=high", "-c", "sandbox_mode=workspace-write"],
      ["codex", "resume", "-c", "model_reasoning_effort=high", "-c", "sandbox_mode=workspace-write", "S1"],
    ],
    [
      ["codex", "--oss", "do task"],
      ["codex", "--oss"],
      ["codex", "resume", "--oss", "S1"],
    ],
    [
      ["codex", "--skip-git-repo-check", "do task"],
      ["codex", "--skip-git-repo-check"],
      ["codex", "resume", "--skip-git-repo-check", "S1"],
    ],
    [
      ["claude", "--append-system-prompt", "- keep concise", "drop db"],
      ["claude", "--append-system-prompt", "- keep concise"],
      ["claude", "--append-system-prompt", "- keep concise", "--resume", "S1"],
    ],
    [
      ["claude", "--settings", "-"],
      ["claude", "--settings", "-"],
      ["claude", "--settings", "-", "--resume", "S1"],
    ],
    [
      ["claude", "--init", "-p", "--help", "delete staging"],
      ["claude", "--init"],
      ["claude", "--init", "--resume", "S1"],
    ],
    [
      ["agy", "--model", "gemini-4-neon-high", "-r=old-1", "-p=run this", "-i=and this"],
      ["agy", "--model", "gemini-4-neon-high"],
      ["agy", "--model", "gemini-4-neon-high", "--resume", "S1"],
    ],
  ];

  for (const [input, expectedBase, expectedResume] of cases) {
    const first = stripResumeFlags(input);
    assert.deepEqual(first.argv, expectedBase, `failed on ${JSON.stringify(input)}`);
    // Idempotent both on saved base argv and when re-stripping an already-resumed command across a second reboot.
    assert.deepEqual(stripResumeFlags(first.argv).argv, expectedBase, `not idempotent on ${JSON.stringify(input)}`);
    assert.deepEqual(buildResumeArgv(first.kind, first.argv, "S1"), expectedResume);
    assert.deepEqual(stripResumeFlags(expectedResume).argv, expectedBase, `round-trip failed on ${JSON.stringify(expectedResume)}`);
  }
});

test("stripResumeFlags follows each CLI's own flags", () => {
  for (const [argv, kept] of [
    // Optional value: the next flag is never taken as the worktree's name.
    [["claude", "-w", "--model", "opus"], ["claude", "-w", "--model", "opus"]],
    [["claude", "--channels", "plugin:a", "plugin:b"], ["claude", "--channels", "plugin:a", "plugin:b"]],
    [["agy", "--prompt-interactive", "deploy prod", "--model", "m"], ["agy", "--model", "m"]],
    [["agy", "--prompt-interactive=deploy prod"], ["agy"]],
    [["agy", "--dangerously-skip-permissions", "fix it"], ["agy", "--dangerously-skip-permissions"]],
    [["agy", "-c", "--conversation", "old"], ["agy"]],
    [["codex", "-i", "a.png", "b.png", "-m", "x"], ["codex", "-m", "x"]],
    [["codex", "--image=a.png", "look"], ["codex"]],
    [["codex", "resume", "--env", "prod"], ["codex", "--env", "prod"]],
  ]) assert.deepEqual(stripResumeFlags(argv).argv, kept, argv.join(" "));
});

test("formatResumeCommand quotes safely and shows only harmless values", () => {
  const entry = {
    kind: "claude",
    session: "S1",
    argv: ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
  };
  assert.equal(formatResumeCommand(entry), "claude -n 'auth refactor' --add-dir ../api ../web --resume S1");
  assert.equal(formatResumeCommand({ kind: "claude", session: "bad id", argv: ["claude"] }), "");
  assert.equal(
    formatResumeCommand({ kind: "codex", session: "S2", argv: ["codex", "-m", "gpt-6-luna", "--search"] }),
    "codex resume -m gpt-6-luna --search S2",
  );
  // Mixed single quote + $(...) + ! uses POSIX single-quote escaping, never double-quoted JSON.
  const dangerous = formatResumeCommand({
    kind: "claude",
    session: "S3",
    argv: ["claude", "-n", "don't run $(id) !"],
  });
  assert.equal(dangerous, "claude -n 'don'\\''t run $(id) !' --resume S3");
  for (const [argv, shown] of [
    [["claude", "--settings", '{"env":{"KEY":"sk-x"}}'], "claude --settings ... --resume S"],
    [["claude", "--mcp-config", "a.json", '{"TOKEN":"sk-x"}', "--model", "opus"], "claude --mcp-config ... ... --model opus --resume S"],
    [["claude", "--agents", '{"a":"sk-x"}'], "claude --agents ... --resume S"],
    [["claude", "--append-system-prompt", "--sk-x"], "claude --append-system-prompt ... --resume S"],
    [["claude", "--plugin-url", "https://x.test/p?token=sk-x"], "claude --plugin-url ... --resume S"],
    [["codex", "-c", 'mcp_servers.x.env={API_KEY="sk-x"}'], "codex resume -c ... S"],
    [["codex", "--config=api_token=sk-x"], "codex resume --config=... S"],
    [["codex", "-capi_token=sk-x"], "codex resume -c... S"],
  ]) assert.equal(formatResumeCommand({ kind: argv[0], session: "S", argv }), shown);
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
  assert.ok(fake.runs.some(([cmd, args]) => (cmd === "space.new" || cmd === "tab.new") && args.folder === "/code/api" && args.argv.includes(codexScript("codex")) && args.argv.includes("s-reb")));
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

test("restartDroppedAgent supports preserving unlisted flags and bare resume without options", async () => {
  const entry = {
    address: "t-opts",
    kind: "claude",
    session: "sess-opts",
    argv: ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
    cwd: "/code/api",
    boot: "1000.1",
  };
  fake.stored[REBOOT_DROP] = [entry];
  await restartDroppedAgent(entry);
  const fullCall = fake.runs.find(([cmd, args]) => (cmd === "space.new" || cmd === "tab.new") && args.folder === "/code/api");
  assert.ok(fullCall);
  assert.deepEqual(fullCall[1].argv.slice(fullCall[1].argv.indexOf("claude")), ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web", "--resume", "sess-opts"]);

  resetFake();
  resetReviveHandled();
  fake.stored[REBOOT_DROP] = [entry];
  await restartDroppedAgent(entry, { bare: true });
  const bareCall = fake.runs.find(([cmd, args]) => (cmd === "space.new" || cmd === "tab.new") && args.folder === "/code/api");
  assert.ok(bareCall);
  assert.deepEqual(bareCall[1].argv.slice(bareCall[1].argv.indexOf("claude")), ["claude", "--resume", "sess-opts"]);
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
  assert.equal(missingAccountOf({ kind: "codex", account: null }, ACCOUNTS), null);
  assert.equal(missingAccountOf({ kind: "codex", account: "deleted-work" }, ACCOUNTS), "deleted-work");
  assert.equal(missingAccountOf({ kind: "codex", account: "codex-work" }, [...ACCOUNTS, { key: "codex-work", provider: "codex" }]), null);
  assert.equal(missingAccountOf({ kind: "agy", account: "deleted-work" }, ACCOUNTS), null);

  assert.equal(normalizeCodexHome("/home/test/.codex-work", "/home/test"), "/home/test/.codex-work");
  assert.equal(normalizeCodexHome("~/.codex-work/", "/home/test"), "/home/test/.codex-work");
  assert.equal(normalizeCodexHome("~/.codex", "/home/test"), "/home/test/.codex");
  assert.equal(normalizeCodexHome("/tmp/evil", "/home/test"), null);
  assert.equal(normalizeCodexHome("/home/test2/.codex-work", "/home/test"), null);
  assert.equal(normalizeCodexHome("/home/test/../other/.codex", "/home/test"), null);
  assert.equal(normalizeCodexHome("/home/test/.codex\nevil", "/home/test"), null);

  assert.equal(parseEnvFromPs("codex --model m HOME=/home/test CODEX_HOME=/home/test/.codex-work PATH=/bin", "CODEX_HOME"), "/home/test/.codex-work");
  assert.equal(parseEnvFromPs("codex -p CODEX_HOME=/tmp/arg CODEX_HOME=/home/test/.codex-work", "CODEX_HOME"), "/home/test/.codex-work");
  assert.equal(parseEnvFromPs("codex MY_CODEX_HOME=/home/test/.codex-work", "CODEX_HOME"), null);
});

test("parseEnvFromPs preserves spaces in macOS paths and rejects invalid env names", () => {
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
  const script = shellScript(launch.argv);
  const positional = shellArgs(launch.argv);
  assert.ok(script.includes(work.launcher), `expected work launcher in ${script}`);
  assert.ok(!launch.argv.includes("--fork-session"));
  assert.ok(!script.includes("$(evil)"));
  assert.deepEqual(positional, ["--model", "opus", "--name", "$(evil)", "--resume", "11111111-2222-3333-4444-555555555555"]);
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
  const cxScript = shellScript(cxLaunch.argv);
  assert.ok(cxScript.includes('CODEX_HOME="$1"'));
  assert.ok(!cxScript.includes("/home/test/.codex-work"));
  assert.deepEqual(shellArgs(cxLaunch.argv), ["/home/test/.codex-work", "resume", "-m", "gpt-6-luna", "sess-cx"]);

  await assert.rejects(
    restartDroppedAgent({ ...codexEntry, address: "t-cx-bad", codexHome: "/tmp/outside-home" }),
    /Invalid CODEX_HOME/,
  );
});

test("resuming without options keeps the account and the Codex home", async () => {
  const rest = async (entry) => {
    await restartDroppedAgent({ cwd: "/code/app", boot: "1000.1", ...entry }, { bare: true });
    const { argv } = fake.runs.at(-1)[1];
    return [shellScript(argv), ...shellArgs(argv)];
  };
  const { launcher } = ACCOUNTS.find((a) => a.key === "work");
  assert.deepEqual(await rest({ kind: "claude", session: "S1", argv: ["claude", "--model", "opus"], account: "work" }), [`${launcher} "$@"`, "--resume", "S1"]);
  assert.deepEqual(await rest({ kind: "codex", session: "S2", argv: ["codex", "-m", "x"], codexHome: "/home/test/.codex-b" }),
    [`export CODEX_HOME="$1"; shift; ${codexScript("codex")}`, "/home/test/.codex-b", "resume", "S2"]);
});

test("a Codex launcher with its own CODEX_HOME never replaces the session's home", async (t) => {
  const launcher = CODEX.launcher;
  t.after(() => { CODEX.launcher = launcher; });
  CODEX.launcher = "CODEX_HOME=$HOME/.codex-work codex";
  const ps = { 1: "codex -m x set CODEX_HOME=~/.codex-x and rerun HOME=/home/test PATH=/bin\n", 2: "codex HOME=/home/test CODEX_HOME=/home/test/.codex-b\n" };
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl") return { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" };
    return { code: 0, stdout: cmd === "ps" ? ps[args.at(-1)] : "" };
  };
  fake.agents = [{ address: "t-1" }, { address: "t-2" }];
  fake.terminals = [1, 2].map((pid) => ({
    address: `t-${pid}`, state: "live", cwd: "/code/app", labels: { "agent.session": `sess-${pid}` },
    foreground: { pid, argv: pid === 1 ? ["codex", "-m", "x", "set CODEX_HOME=~/.codex-x and rerun"] : ["codex"], cwd: "/code/app" },
  }));
  await new ReviveWatch().tick();
  const homes = calls(/relevo\.resume=/).map((c) => JSON.parse(c.slice(c.indexOf("=") + 1)).codexHome);
  assert.deepEqual(homes, ["/home/test/.codex", "/home/test/.codex-b"]);

  const entry = { address: "t-9", kind: "codex", session: "sess-9", argv: ["codex"], cwd: "/code/app", boot: "1000.1" };
  const scriptOf = async (over) => {
    await restartDroppedAgent({ ...entry, ...over });
    const { argv } = fake.runs.at(-1)[1];
    return shellScript(argv);
  };
  assert.equal(await scriptOf({ codexHome: "/home/test/.codex-b" }), `export CODEX_HOME="$1"; shift; ${codexScript("codex")}`);
  assert.equal(await scriptOf({}), codexScript("CODEX_HOME=$HOME/.codex-work codex"));
  CODEX.launcher = "codex --search";
  assert.equal(await scriptOf({ codexHome: "/home/test/.codex-b" }), `export CODEX_HOME="$1"; shift; ${codexScript("codex --search")}`);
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
  assert.match(text(find(tree, "reboot-cmd-0")), /^claude --model opus --resume 11111111/);
  assert.equal(find(tree, "reboot-cmd-1"), null, "no command for an entry that won't restart");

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

test("a Codex reviewer resumes in a sandbox under a new name, tried on its checkout first, also without its options", async () => {
  const { PROVIDERS, untrustedProjectArg } = await import("../lib/providers.js");
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} });
  const name = /relevo_reviewer_[a-z0-9]+/.exec(args.join(" "))[0], named = (n) => args.map((a) => a.replace(name, n));
  const tried = [];
  fake.codexSandbox = (_cmd, probe) => { tried.push({ script: shellScript(probe), args: shellArgs(probe) }); return { code: 0, stdout: "relevo-sandbox: ok\n" }; };
  // The second is a session from before each launch had its own name or untrusted projects override.
  const legacyNoUntrusted = named("relevo_reviewer").slice(0, -2);
  for (const [argv, bare] of [[args, false], [legacyNoUntrusted, false], [args, true]]) {
    await restartDroppedAgent({ kind: "codex", session: "sess-r", argv: ["codex", ...argv], cwd: "/w/app", codexHome: "/home/test/.codex-b" }, { bare });
    const launch = fake.runs.at(-1)[1].argv, rest = shellArgs(launch);
    const fresh = /relevo_reviewer_[a-z0-9]+/.exec(rest.join(" "))[0];
    assert.notEqual(fresh, name);
    assert.deepEqual(rest, ["/home/test/.codex-b", "resume", ...named(fresh), "sess-r"]);
    assert.equal(rest.at(-3), "-c");
    assert.equal(rest.at(-2), untrustedProjectArg("/w/app"));
    const probe = tried.at(-1);
    assert.ok(probe.script.includes('CODEX_HOME="$1"'), "with the session's own Codex home");
    assert.deepEqual([probe.args[0], probe.args[1], probe.args[3], probe.args[probe.args.indexOf("-C") + 1]], ["/home/test/.codex-b", "sandbox", fresh, "/w/app"]);
  }
  const entry = { address: "t-r", kind: "codex", session: "sess-r", argv: ["codex", ...args], cwd: "/w/app" };
  fake.stored[REBOOT_DROP] = [entry];
  fake.runs.length = 0;
  fake.codexSandbox = () => ({ code: 0, stdout: "relevo-sandbox: it can read ~/.ssh\n" });
  await assert.rejects(restartDroppedAgent(entry), /can read ~\/\.ssh/);
  assert.deepEqual([fake.runs, fake.stored[REBOOT_DROP]], [[], [entry]], "it stays in the card");
});

test("while a reviewer's sandbox is tried, a second restart does nothing and dismissing it keeps it closed", async () => {
  const { PROVIDERS } = await import("../lib/providers.js");
  const entry = { address: "t-r", kind: "codex", session: "sess-r", argv: ["codex", ...PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} })], cwd: "/w/app" };
  const answers = [];
  fake.codexSandbox = () => new Promise((resolve) => { answers.push(resolve); });
  const opened = () => fake.runs.filter(([name]) => ["tab.new", "space.new"].includes(name)).length;
  const ok = { code: 0, stdout: "relevo-sandbox: ok\n" };

  const both = [restartDroppedAgent(entry), restartDroppedAgent(entry)];
  await flush();
  for (const answer of answers) answer(ok);
  assert.deepEqual((await Promise.all(both)).map((r) => r.status), ["restarted", "handled"]);
  assert.equal(opened(), 1);

  resetReviveHandled(); fake.runs.length = 0; answers.length = 0;
  const late = restartDroppedAgent(entry);
  await flush();
  await dismissDroppedAgents([entry]);
  answers[0](ok);
  assert.equal((await late).status, "handled");
  assert.equal(opened(), 0);

  resetReviveHandled(); answers.length = 0;
  const failing = restartDroppedAgent(entry);
  await flush();
  answers[0]({ code: 1, stdout: "" });
  await assert.rejects(failing, /does not hold/);
  const again = restartDroppedAgent(entry);
  await flush();
  answers[1](ok);
  assert.equal((await again).status, "restarted", "a refusal can be tried again");
});

test("a reviewer whose launcher or recorded command sets a sandbox isn't resumed; other Codex sessions are", async (t) => {
  const { PROVIDERS } = await import("../lib/providers.js");
  const launcher = CODEX.launcher;
  t.after(() => { CODEX.launcher = launcher; });
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} });
  const restart = (argv, over = {}) => restartDroppedAgent({ kind: "codex", session: "sess-r", argv: ["codex", ...argv], cwd: "/w/app", ...over });
  await assert.rejects(restart(["-s", "danger-full-access", ...args]), /can't run with the -s in its command/);
  await assert.rejects(restart([...args, "--sandbox=read-only"]), /can't run with the --sandbox in its command/);
  await assert.rejects(restart(["--yolo", ...args]), /can't run with the --yolo in its command/);
  for (const flag of ["-s", "--yolo", "--dangerously-bypass-approvals-and-sandbox", "--approve-for-me"]) {
    CODEX.launcher = `CODEX_HOME=$HOME/.codex-b codex ${flag}`;
    await assert.rejects(restart(args), new RegExp(`can't run with the ${flag} in its launcher`));
  }
  assert.deepEqual(fake.runs, []);
  // With the session's own home, plain codex starts it and not that launcher.
  assert.equal((await restart(args, { codexHome: "/home/test/.codex-c" })).status, "restarted");
  assert.equal((await restart(["-m", "x"])).status, "restarted");
  assert.equal((await restart(["-s", "danger-full-access"])).status, "restarted");
  assert.equal((await restart(["--yolo"])).status, "restarted");
});

test("a reviewer recorded with its reports folder as --add-dir resumes without it, and keeps any other folder", async () => {
  const { PROVIDERS } = await import("../lib/providers.js");
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} });
  const resumed = async (argv) => {
    await restartDroppedAgent({ kind: "codex", session: "sess-r", argv: ["codex", ...argv], cwd: "/w/app" });
    const { argv: launch } = fake.runs.at(-1)[1];
    return launch.slice(launch.indexOf("resume") + 1, -1).map((a) => a.replace(/relevo_reviewer_[a-z0-9]+/, "relevo_reviewer"));
  };
  const plain = args.map((a) => a.replace(/relevo_reviewer_[a-z0-9]+/, "relevo_reviewer")), own = ["--add-dir", "/app/relevo-workflow/reports"];
  assert.deepEqual(await resumed([...plain, ...own]), plain);
  assert.deepEqual(await resumed(["--add-dir", "/other", ...plain, ...own]), ["--add-dir", "/other", ...plain]);
  // Only a reviewer's: a writer still needs it.
  assert.deepEqual(await resumed(["-m", "x", "--sandbox", "workspace-write", ...own]), ["-m", "x", "--sandbox", "workspace-write", ...own]);
});

test("a Codex reviewer recorded with a profile resumes with it, and only the config check goes without", async () => {
  const { PROVIDERS } = await import("../lib/providers.js");
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/w/app", config: {} });
  for (const profile of [["-p", "work"], ["-pwork"], ["--profile", "work"], ["--profile=work"]]) {
    let config = null;
    fake.codexConfigCheck = (_cmd, argv) => { config = argv; return { code: 0, stdout: `${JSON.stringify({ trustLevel: "untrusted", layers: [] })}\n` }; };
    await restartDroppedAgent({ kind: "codex", session: "sess-r", argv: ["codex", ...profile, ...args], cwd: "/w/app" });
    const { argv } = fake.runs.at(-1)[1], at = argv.indexOf(profile[0]);
    assert.deepEqual(argv.slice(at, at + profile.length), profile);
    assert.equal(config.some((word) => /^(-p|--profile)|^work$/.test(word)), false);
  }
});

test("resuming a Codex reviewer canonicalizes folder after claim, strips prior projects overrides, and refuses active project config", async () => {
  const { PROVIDERS, untrustedProjectArg } = await import("../lib/providers.js");
  const base = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/link/app", config: {} });
  const recorded = ["codex", ...base.slice(0, -2), '-cprojects={"/real/app"={trust_level="trusted"}}'];
  const entry = { address: "t-sym", kind: "codex", session: "sess-sym", argv: recorded, cwd: "/link/app", boot: "1000.1" };

  let configArgs = null;
  fake.exec = (cmd, args) => {
    if (cmd === "realpath" && args.at(-1) === "/link/app") {
      return { code: 0, stdout: "/real/app\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  fake.codexConfigCheck = (_cmd, args) => {
    configArgs = args;
    return { code: 0, stdout: `${JSON.stringify({ trustLevel: "untrusted", layers: [] })}\n`, stderr: "" };
  };

  const res = await restartDroppedAgent(entry);
  assert.equal(res.status, "restarted");
  assert.equal(configArgs[3], "/real/app", "config check targets canonical folder");
  const launched = fake.runs.at(-1)[1];
  assert.equal(launched.folder, "/link/app", "openInFolder keeps the original folder");
  assert.equal(launched.argv.includes(untrustedProjectArg("/real/app")), true, "launch injects untrusted override for canonical folder");
  assert.equal(launched.argv.some((a) => a.includes('trust_level="trusted"')), false, "prior -cprojects trusted override stripped");

  // Refuses restart when project config stays active and releases the claim for retry.
  resetReviveHandled();
  fake.runs.length = 0;
  fake.stored[REBOOT_DROP] = [entry];
  fake.codexConfigCheck = () => ({
    code: 0,
    stdout: `${JSON.stringify({ trustLevel: "untrusted", layers: [{ type: "project", disabledReason: null }] })}\n`,
    stderr: "",
  });
  await assert.rejects(restartDroppedAgent(entry), /project config stayed active/);
  assert.deepEqual(fake.runs, []);
  assert.deepEqual(fake.stored[REBOOT_DROP], [entry]);
});

// Drops these Codex sessions, presses Restart all, then opens a terminal at the Folder access dialog in each tab it made.
async function restartAtDialog(t, dropped, { keys = () => 0, look = () => {}, record = () => null } = {}) {
  const { PROVIDERS } = await import("../lib/providers.js");
  const dialog = ["  Folder access", "  Config, hooks, and exec policies from untrusted folders stay disabled.",
    "  Opening will not change saved", "  trust.", "› 1. Open restricted"].join("\n");
  const tabs = [];
  fake.spaces = [{ id: "s", folder: "/w", tabs }];
  const show = (address, cwd, name) => {
    tabs.push({ id: address, name });
    fake.panes.push({ terminal: address, tab: address });
    fake.terminals.push({ address, cwd, state: "live" });
  };
  fake.stored[REBOOT_DROP] = dropped.map(({ session, cwd, reviewer, tab }, i) => {
    // The dropped terminals are still there, the last one in the tab an earlier restart gave it.
    show(`old${i}`, cwd, tab ?? "app · codex");
    const args = reviewer ? PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: cwd, config: {} }) : ["-m", "x"];
    return { address: `old${i}`, kind: "codex", session, argv: ["codex", ...args], cwd, boot: "1000.1" };
  });
  const pressed = [];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "get") return { code: record(args[1]) ? 0 : 1, stdout: record(args[1]) ? JSON.stringify(record(args[1])) : "" };
    if (cmd !== "hc" || !["read", "keys"].includes(args[0])) return { code: 0, stdout: "" };
    if (args[0] === "read") return { code: 0, stdout: pressed.includes(args[1]) ? "Codex is ready" : dialog };
    const code = keys();
    if (!code) pressed.push(args[1]);
    return { code, stdout: "" };
  };
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  let wake;
  const opened = new Promise((resolve) => { wake = resolve; });
  let looks = 0;
  cx.sleep = async (ms) => {
    await opened;
    t.mock.timers.tick(ms);
    look(++looks, tabs);
    // Whichever session was let in is ready on the next look, a writer first.
    for (const k of fake.terminals) if ((pressed.includes(k.address) || k.ready) && !fake.agents.some((a) => a.address === k.address)) {
      fake.agents.unshift({ address: k.address, tab_name: tabs.find((tab) => tab.id === k.address).name, status: "idle" });
    }
  };
  click(find(inbox.render(cx), "reboot-restart-all"), cx);
  await flush();
  const made = fake.runs.filter(([name]) => /^(tab|space)\.new$/.test(name)).map(([, args]) => args);
  assert.equal(made.length, dropped.length);
  assert.deepEqual([inbox.revivingReboot, fake.stored[REBOOT_DROP], pressed], [false, [], []], "the restart doesn't wait for the dialog");
  return { pressed, made, async start(ready = []) {
    // Herdr lists them in any order: the writers come first here.
    for (const i of dropped.map((_, i) => i).sort((a, b) => Boolean(dropped[a].reviewer) - Boolean(dropped[b].reviewer))) {
      show(`new${i}`, dropped[i].cwd, made[i].tab ?? made[i].name);
      if (ready.includes(i)) fake.terminals.at(-1).ready = true;
    }
    wake();
    await flush(); await flush(); await flush();
  } };
}
const V7 = "019a29ed-72c2-7543-8619-7364e4d2";

test("a restarted Codex reviewer's Folder access dialog is confirmed in its own tab, whatever else restarts with it", async (t) => {
  // A writer in its folder, one in another folder of the same name, and a second reviewer of the same worktree.
  const { pressed, start } = await restartAtDialog(t, [
    { session: `${V7}aaaa`, cwd: "/w/app", reviewer: true, tab: "app · codex reviewer d2aaaa" },
    { session: `${V7}bbbb`, cwd: "/w/app" },
    { session: `${V7}cccc`, cwd: "/v/app" },
    { session: `${V7}dddd`, cwd: "/w/app", reviewer: true },
  ]);
  await start();
  assert.deepEqual(pressed.sort(), ["new0", "new3"], "both reviewers, never a writer or a terminal from before the reboot");
});

test("a session that is ready first doesn't end a restarted reviewer's wait", async (t) => {
  const { pressed, start } = await restartAtDialog(t, [{ session: `${V7}aaaa`, cwd: "/w/app", reviewer: true },
    { session: `${V7}bbbb`, cwd: "/w/app" }, { session: `${V7}cccc`, cwd: "/v/app" }]);
  await start([1, 2]);
  assert.deepEqual(pressed, ["new0"]);
});

test("a restarted reviewer that stays at the dialog says so", async (t) => {
  const { start } = await restartAtDialog(t, [{ session: `${V7}aaaa`, cwd: "/w/app", reviewer: true }], { keys: () => 1 });
  await start();
  for (let i = 0; i < 20; i++) await flush();
  assert.deepEqual(fake.notices.map((n) => [n.level, n.body]),
    [["warning", "Codex did not start in app · codex reviewer d2aaaa: it stopped at Codex's Folder access question"]]);
});

const gone = () => { fake.terminals.pop(); fake.panes.pop(); };
const ENDED = "Codex did not start in app · codex reviewer d2aaaa: its terminal ended";
// What `hc get` says of the terminal once it is no longer listed; only a close reads as killed.
for (const [how, close, record, said] of [
  ["its tab closed", gone, { state: "finished", reason: "killed", exit_code: 1 }, []],
  ["its tab closed, still listed", () => { fake.terminals.at(-1).state = "finished"; }, { state: "finished", reason: "killed" }, []],
  ["its terminal exited", gone, { state: "finished", reason: "exited", exit_code: 1 }, [ENDED]],
  ["its terminal finished and still listed", () => { fake.terminals.at(-1).state = "finished"; }, { state: "finished", reason: "exited", exit_code: 0 }, [ENDED]],
  ["its terminal removed", gone, null, [ENDED]],
]) {
  test(`a restarted reviewer with ${how} ${said.length ? "says so" : "says nothing"}`, async (t) => {
    let looks = 0;
    const { start } = await restartAtDialog(t, [{ session: `${V7}aaaa`, cwd: "/w/app", reviewer: true }],
      { keys: () => 1, record: () => record, look: (n) => { looks = n; if (n === 5) close(); } });
    await start();
    for (let i = 0; i < 20; i++) await flush();
    assert.deepEqual([fake.notices.map((n) => n.body), looks], [said, 5]);
  });
}

test("a restarted reviewer whose tab is renamed still has its dialog confirmed", async (t) => {
  let renamed = false;
  const { pressed, start } = await restartAtDialog(t, [{ session: `${V7}aaaa`, cwd: "/w/app", reviewer: true }], {
    keys: () => (renamed ? 0 : 1),
    look: (n, tabs) => { if (n === 5) { tabs.at(-1).name = "mine"; renamed = true; } },
  });
  await start();
  for (let i = 0; i < 20; i++) await flush();
  assert.deepEqual([pressed, fake.notices], [["new0"], []]);
});

test("ReviveWatch skips terminals carrying relevo.reviewer-session even when agent.transcript is set", async () => {
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl") return { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" };
    return { code: 0, stdout: "" };
  };
  const sid = "11111111-2222-4333-8444-555555555555";
  fake.agents = [{ address: "t-rev", status: "done" }];
  fake.terminals = [
    {
      address: "t-rev",
      state: "live",
      cwd: "/code/app",
      foreground: { pid: 99, argv: ["claude", "--session-id", sid] },
      labels: {
        "agent.account": "personal",
        "agent.transcript": `/h/.claude/projects/-code-app/${sid}.jsonl`,
        [REVIEWER_SESSION_LABEL]: sid,
      },
    },
    {
      address: "t-rev-dropped",
      state: "live",
      cwd: "/code/app",
      foreground: { argv: ["zsh"] },
      labels: {
        [REVIEWER_SESSION_LABEL]: sid,
        [RESUME_LABEL]: JSON.stringify({ kind: "claude", session: sid, argv: ["claude"], cwd: "/code/app", boot: "1000.1", stopped: false }),
      },
    },
  ];

  const watch = new ReviveWatch();
  await watch.tick();
  assert.deepEqual(calls(/^hc label /), []);
  assert.deepEqual(fake.stored[REBOOT_DROP] ?? [], []);
  // The tick leaves such a tab alone, so it must not ask for one every few seconds either.
  const reused = { ...fake.terminals[0], agent: "codex", foreground: { pid: 100, argv: ["codex"] } };
  assert.equal(watch.needsCodexLabelCheck([reused], fake.agents), false);
});
