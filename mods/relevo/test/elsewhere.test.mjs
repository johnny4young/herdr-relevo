// Claude Code in terminals outside Herdr: the hook's notes read as sessions.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers";
import { fake, resetFake } from "./fake/herdr.mjs";
import { elsewhereSession, stopReason } from "../lib/elsewhere.js";

const { ELSEWHERE, ElsewhereWatch } = await import("../elsewhere.js");
const { AgentWatch } = await import("../alerts.js");
const NOW = 2_000_000;
const note = (over = {}) => ({ session: "s-1", event: "SessionStart", cwd: "/w/code/app", transcript: "/h/.claude/projects/-w-app/s-1.jsonl", app: "Apple_Terminal",
  bundle: "com.apple.Terminal", dir: ".claude", at: NOW - 600, tool: "", ...over });

beforeEach(() => resetFake());

test("a note and its transcript say whether the session works, asks, finished or rests", () => {
  const state = (over, mtime) => elsewhereSession(note(over), mtime, null, NOW).state;
  assert.equal(state({}, NOW - 10), "working", "written after the note, just now");
  assert.equal(state({ event: "Stop", at: NOW - 30 }, NOW - 31), "review");
  assert.equal(state({ event: "Stop", at: NOW - 900 }, NOW - 5), "working", "a new prompt after the turn ended");
  assert.equal(state({ event: "PermissionRequest", tool: "Bash", at: NOW - 20 }, NOW - 21), "blocked");
  assert.equal(state({}, NOW - 3600), "idle");
  const s = elsewhereSession(note({ event: "PermissionRequest", tool: "Bash" }), NOW - 700, { doing: "running npm", said: "Next the tests." }, NOW);
  assert.deepEqual({ app: s.app, project: s.project, needs: s.needs, doing: s.doing }, { app: "Terminal", project: "app", needs: "asks to use Bash", doing: "running npm" });
  assert.equal(elsewhereSession({}, 0, null, NOW), null);
});

test("the watch publishes noted sessions, leaves Claude Desktop's out and reads each transcript once per change", async () => {
  const now = Math.round(Date.now() / 1000);
  const notes = [note({ at: now - 60 }), note({ session: "d-1", transcript: "/h/.claude/projects/-w-app/d-1.jsonl", at: now - 60 })];
  fake.stored["relevo.desktop"] = [{ id: "local_1", cli: "d-1", state: "working" }];
  let tails = 0;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1].includes("relevo/elsewhere")) return { stdout: notes.map((n) => JSON.stringify(n)).join("\n") };
    if (cmd === "sh") return { stdout: args.slice(3).map((p) => `${now - 5} ${p}`).join("\n") };
    if (cmd === "tail") { tails += 1; return { stdout: JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/w/a/b.js" } }] } }) }; }
    return null;
  };
  const watch = new ElsewhereWatch();
  await watch.tick();
  assert.deepEqual(fake.stored[ELSEWHERE].map((s) => [s.id, s.state, s.doing, s.app]), [["s-1", "working", "reading b.js", "Terminal"]]);
  await watch.tick();
  assert.equal(tails, 1);
});

test("StopFailure and Notification notes map limit cutoffs and MCP waits to blocked with clear reasons", () => {
  const rate = elsewhereSession(note({ event: "StopFailure", error: "rate_limit", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(rate.state, "blocked");
  assert.equal(rate.needs, "stopped by limit");

  const billing = elsewhereSession(note({ event: "StopFailure", error: "billing_error", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(billing.state, "blocked");
  assert.equal(billing.needs, "stopped by billing error");

  const auth = elsewhereSession(note({ event: "StopFailure", error: "authentication_failed", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(auth.state, "blocked");
  assert.equal(auth.needs, "authentication failed");

  const generic = elsewhereSession(note({ event: "StopFailure", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(generic.state, "blocked");
  assert.equal(generic.needs, "stopped by error");

  const resumedAfterStop = elsewhereSession(note({ event: "StopFailure", error: "rate_limit", at: NOW - 900 }), NOW - 5, null, NOW);
  assert.equal(resumedAfterStop.state, "working");
  assert.equal(resumedAfterStop.needs, "");

  for (const notification_type of ["elicitation_dialog", "elicitation_url_dialog"]) {
    const mcp = elsewhereSession(note({ event: "Notification", notification_type, at: NOW - 20 }), NOW - 21, null, NOW);
    assert.equal(mcp.state, "blocked", notification_type);
    assert.equal(mcp.needs, "waiting for a response from an MCP server", notification_type);
  }

  const stale = elsewhereSession(note({ event: "Notification", notification_type: "quota_auto_resume_stale", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(stale.state, "blocked");
  assert.equal(stale.needs, "stopped by limit");

  const fired = elsewhereSession(note({ event: "Notification", notification_type: "quota_auto_resume_fired", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(fired.state, "working");
  assert.equal(fired.needs, "");

  assert.equal(stopReason("constructor"), "stopped by error");
  assert.equal(stopReason("toString"), "stopped by error");
  assert.equal(stopReason("unknown_reason"), "stopped by error");
});

test("AgentWatch reacts to label-only StopFailure/MCP transitions and dismisses their banners on resume or clear", async () => {
  fake.window = { active: false };
  const calls = [];
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1]?.includes("terminal-notifier")) return { code: 0, stdout: "/usr/local/bin/terminal-notifier\n/usr/local/bin/herdr-app\n" };
    calls.push([cmd, args]);
    return { code: 0, stdout: "" };
  };
  fake.panes = [{ pane: "p1", cwd: "/w/code/app" }];
  fake.agents = [{ address: "t1", pane: "p1", status: "done", tab_name: "claude", space_name: "app" }];
  fake.terminals = [{ address: "t1", state: "live", labels: {} }];

  const watch = new AgentWatch();
  watch.tick();

  // Label-only transition: status stays "done", hook adds agent.stop=rate_limit -> fires "needs you" banner.
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.stop": "rate_limit" } }];
  watch.tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(calls.some(([c, a]) => c === "/usr/local/bin/terminal-notifier" && a.includes("claude needs you") && a.includes("stopped by limit")));

  // Clearing agent.stop (e.g., quota_auto_resume_fired) dismisses the banner via -remove.
  calls.length = 0;
  fake.terminals = [{ address: "t1", state: "live", labels: {} }];
  watch.tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(calls.some(([c, a]) => c === "/usr/local/bin/terminal-notifier" && a.includes("-remove") && a.includes("relevo-t1")));
});
