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

  const agy = stripResumeFlags(["agy", "--mode", "plan", "--settings", '{"toolPermission":"request-review"}', "--model", "gemini-4-carbon-high", "-i", "-dashed prompt", "--resume", "old"]);
  assert.equal(agy.kind, "agy");
  assert.deepEqual(agy.argv, ["agy", "--mode", "plan", "--settings", '{"toolPermission":"request-review"}', "--model", "gemini-4-carbon-high"]);
  assert.deepEqual(buildResumeArgv("agy", agy.argv, "sess-99"), ["agy", "--mode", "plan", "--settings", '{"toolPermission":"request-review"}', "--model", "gemini-4-carbon-high", "--resume", "sess-99"]);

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
