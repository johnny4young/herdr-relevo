import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, calls } from "./fake/herdr.mjs";

import {
  REBOOT_DROP,
  RESUME_LABEL,
  buildResumeArgv,
  classifyBootDrop,
  classifyStopCause,
  formatResumeCommand,
  parseBootId,
  stripResumeFlags,
} from "../lib/revive.js";

const { ReviveWatch, restartDroppedAgent, dismissDroppedAgents, resetReviveHandled } = await import("../revive-watch.js");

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

test("stripResumeFlags preserves unlisted, variadic, and repeated flags while dropping prompts", () => {
  const cases = [
    [
      ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
      ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
      ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web", "--resume", "S1"],
    ],
    [
      ["claude", "--channels", "plugin:mensajes", "fix it"],
      ["claude", "--channels", "plugin:mensajes"],
      ["claude", "--channels", "plugin:mensajes", "--resume", "S1"],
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

test("formatResumeCommand formats full and bare commands safely and redacts inline secrets", () => {
  const entry = {
    kind: "claude",
    session: "S1",
    argv: ["claude", "-n", "auth refactor", "--add-dir", "../api", "../web"],
  };
  assert.equal(formatResumeCommand(entry), "claude -n 'auth refactor' --add-dir ../api ../web --resume S1");
  assert.equal(formatResumeCommand(entry, { bare: true }), "claude --resume S1");
  assert.equal(formatResumeCommand({ kind: "claude", session: "bad id", argv: ["claude"] }), "");
  assert.equal(
    formatResumeCommand({ kind: "codex", session: "S2", argv: ["codex", "-c", 'service_tier="fast"'] }),
    `codex resume -c 'service_tier="fast"' S2`,
  );
  // Mixed single quote + $(...) + ! uses POSIX single-quote escaping, never double-quoted JSON.
  const dangerous = formatResumeCommand({
    kind: "claude",
    session: "S3",
    argv: ["claude", "-n", "don't run $(id) !"],
  });
  assert.equal(dangerous, "claude -n 'don'\\''t run $(id) !' --resume S3");
  // Sensitive flags are redacted in the UI preview.
  assert.equal(
    formatResumeCommand({ kind: "claude", session: "S4", argv: ["claude", "--settings", '{"env":{"ANTHROPIC_API_KEY":"sk-secret"}}'] }),
    "claude --settings ... --resume S4",
  );
  assert.equal(
    formatResumeCommand({ kind: "codex", session: "S5", argv: ["codex", "-c", "api_token=secret123"] }),
    "codex resume -c api_token=... S5",
  );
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
