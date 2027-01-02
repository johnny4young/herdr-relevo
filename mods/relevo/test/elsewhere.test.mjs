// Claude Code in terminals outside Herdr: the hook's notes read as sessions.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";
import { showable } from "../lib/desktop.js";
import {
  ELSEWHERE_MARK_TTL_S, elsewhereKey, elsewhereSession, isElsewhereSettled,
  mergeElsewhereSessions, parseBackgroundAgents, stopReason,
} from "../lib/elsewhere.js";
import { shellScript } from "../lib/session-env.js";

const { AGENTS_MARK, ELSEWHERE, ElsewhereWatch, openBackgroundSession } = await import("../elsewhere.js");
const { attachArgv } = await import("../accounts.js");
const { Inbox } = await import("../inbox.js");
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

  const disabled = elsewhereSession(note({ event: "Notification", notification_type: "quota_auto_resume_disabled", at: NOW - 20 }), NOW - 21, null, NOW);
  assert.equal(disabled.state, "blocked");
  assert.equal(disabled.needs, "stopped by limit");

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

  // So does a turn that ended with a question, with the question once Reviews has read it.
  calls.length = 0;
  fake.stored["relevo.reasons"] = { t1: "Merge #12?" };
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.ask": "question" } }];
  watch.tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(calls.some(([, a]) => a.includes("claude needs you") && a.includes("Merge #12?")));
});

test("parseBackgroundAgents parses real claude agents --all --json payloads, strips shell noise, prioritizes state over status, and rejects bad jobIds", () => {
  const payload = [
    { pid: 6499, cwd: "/w/code/other", kind: "interactive", startedAt: (NOW - 100) * 1000, sessionId: "5c704951-3a0c-4e1e-9139-df648501dc7e", name: "Interactive", status: "busy" },
    { pid: 50217, id: "548a2836", cwd: "/w/code/app", kind: "background", startedAt: (NOW - 60) * 1000, sessionId: "548a2836-9d40-415b-9556-8b9529e025ac", name: "Fix CI", status: "idle", state: "blocked" },
    { id: "31cd5ea2", cwd: "/w/code/api", kind: "background", startedAt: (NOW - 30) * 1000, sessionId: "31cd5ea2-7711-464b-a9a5-5ec1b99c529f", name: "Stopped task", state: "stopped" },
    { id: "99aabbcc", cwd: "/w/code/web", kind: "background", startedAt: (NOW - 20) * 1000, sessionId: "99aabbcc-1111-4222-8333-444455556666", name: "Done task", state: "done" },
    { id: "deadbeef", cwd: "/w/code/web", kind: "background", startedAt: (NOW - 10) * 1000, name: "Failed task", state: "failed", error: "OOM" },
    { id: "77889900", cwd: "/w/code/web", kind: "background", startedAt: (NOW - 5) * 1000, name: "Working fallback", status: "busy" },
    { id: "--help", cwd: "/w/code/web", kind: "background", startedAt: (NOW - 5) * 1000, name: "Flag injection", state: "blocked" },
  ];
  const noisy = `oh-my-zsh banner\n${AGENTS_MARK}\n${JSON.stringify(payload)}`;
  const { sessions, interactiveIds } = parseBackgroundAgents(noisy, { account: "personal", marker: AGENTS_MARK, now: NOW });
  assert.deepEqual(interactiveIds, ["5c704951-3a0c-4e1e-9139-df648501dc7e"]);
  assert.deepEqual(
    sessions.map((s) => [s.id, s.jobId, s.sessionId, s.state, s.needs, s.detail, s.account, s.background]),
    [
      ["548a2836-9d40-415b-9556-8b9529e025ac", "548a2836", "548a2836-9d40-415b-9556-8b9529e025ac", "blocked", "needs input", "", "personal", true],
      ["31cd5ea2-7711-464b-a9a5-5ec1b99c529f", "31cd5ea2", "31cd5ea2-7711-464b-a9a5-5ec1b99c529f", "review", "", "stopped", "personal", true],
      ["99aabbcc-1111-4222-8333-444455556666", "99aabbcc", "99aabbcc-1111-4222-8333-444455556666", "review", "", "", "personal", true],
      ["deadbeef", "deadbeef", null, "blocked", "OOM", "", "personal", true],
      ["77889900", "77889900", null, "working", "", "", "personal", true],
    ],
  );
  assert.deepEqual(parseBackgroundAgents("no marker here", { marker: AGENTS_MARK }), { sessions: [], interactiveIds: [] });
  assert.deepEqual(parseBackgroundAgents(`${AGENTS_MARK}\nnot-json`, { marker: AGENTS_MARK }), { sessions: [], interactiveIds: [] });
  assert.deepEqual(parseBackgroundAgents(`${AGENTS_MARK}\n{"not":"array"}`, { marker: AGENTS_MARK }), { sessions: [], interactiveIds: [] });
});

test("mergeElsewhereSessions deduplicates Desktop/interactive/attached, keeps stale agent.transcript visible, prefers CLI state, and keeps sticky at", () => {
  const sid = "548a2836-9d40-415b-9556-8b9529e025ac";
  const deskSid = "11111111-1111-4111-8111-111111111111";
  const intSid = "22222222-2222-4222-8222-222222222222";
  const hookStale = { id: sid, cwd: "/w/app", project: "app", app: "Terminal", bundle: "com.apple.Terminal", at: NOW - 10, state: "blocked", needs: "asks to use Bash", doing: null, said: "Hook said" };
  const bg = (over = {}) => ({ id: sid, jobId: "548a2836", sessionId: sid, cwd: "/w/app", project: "app", title: "BG", app: "Background", bundle: null, account: "personal", background: true, at: NOW - 100_000, state: "working", needs: "", detail: "", doing: null, said: null, ...over });

  // Deduplicates Desktop, interactive, and attachedBgIds; CLI state wins over stale hook note.
  const tick1 = mergeElsewhereSessions(
    [hookStale],
    [
      bg({ state: "review", transcriptMtime: NOW - 5 }),
      bg({ id: deskSid, jobId: "11111111", sessionId: deskSid }),
      bg({ id: intSid, jobId: "22222222", sessionId: intSid }),
      bg({ id: "33333333-3333-4333-8333-333333333333", jobId: "33333333", sessionId: "33333333-3333-4333-8333-333333333333" }),
    ],
    { desktopCliIds: new Set([deskSid]), interactiveIds: new Set([intSid]), attachedBgIds: new Set(["33333333"]), now: NOW },
  );
  assert.equal(tick1.length, 1);
  assert.equal(tick1[0].state, "review", "CLI state wins over stale PermissionRequest hook");
  assert.equal(tick1[0].said, "Hook said");
  assert.equal(tick1[0].at, NOW - 5, "transcript mtime keeps >24h-old finished session showable");
  assert.equal(showable(tick1, NOW).length, 1);

  // Addressed -> re-blocked -> unchanged tick: sticky at survives tick 3 so it does not disappear again.
  const marks = { [elsewhereKey(tick1[0])]: NOW };
  assert.equal(isElsewhereSettled(tick1[0], marks), true);

  const tick2 = mergeElsewhereSessions([], [bg({ state: "blocked", needs: "Approve push" })], { prevById: new Map(tick1.map((s) => [s.id, s])), now: NOW + 10 });
  assert.equal(tick2[0].at, NOW + 10);
  assert.equal(isElsewhereSettled(tick2[0], marks), false);

  const tick3 = mergeElsewhereSessions([], [bg({ state: "blocked", needs: "Approve push" })], { prevById: new Map(tick2.map((s) => [s.id, s])), now: NOW + 20 });
  assert.equal(tick3[0].at, NOW + 10, "sticky at preserves the transition bump across subsequent polls");
  assert.equal(isElsewhereSettled(tick3[0], marks), false);
});

test("attachArgv validates jobId, uses positional parameter and trap EXIT; openBackgroundSession re-checks shared state", () => {
  assert.throws(() => attachArgv("personal", "--help"), /Invalid background job id/);
  assert.throws(() => attachArgv("personal", "abc; rm -rf /"), /Invalid background job id/);
  const argv = attachArgv("personal", "548a2836");
  const script = shellScript(argv);
  assert.match(script, /agent\.bg-attach=\$1/);
  assert.match(script, /trap .*agent\.bg-attach=.* EXIT/);
  assert.match(script, /claude attach "\$1"/);
  assert.equal(argv.at(-1), "548a2836");

  // Missing session in shared(ELSEWHERE) does nothing.
  assert.equal(openBackgroundSession("missing"), false);
  assert.equal(fake.runs.length, 0);

  // Present background session opens in its folder space (or home fallback when cwd is null).
  fake.spaces = [{ id: "sp-1", name: "app", folder: "/w/app", machine: null }];
  fake.stored[ELSEWHERE] = [
    { id: "548a2836-9d40-415b-9556-8b9529e025ac", jobId: "548a2836", project: "app", title: "Fix CI", cwd: "/w/app", account: "personal", background: true, state: "blocked" },
    { id: "31cd5ea2", jobId: "31cd5ea2", project: null, title: null, cwd: null, account: "personal", background: true, state: "review" },
  ];
  assert.equal(openBackgroundSession("548a2836-9d40-415b-9556-8b9529e025ac"), true);
  assert.equal(fake.runs.at(-1)[0], "tab.new");
  assert.equal(fake.runs.at(-1)[1].space, "sp-1");
  assert.equal(fake.runs.at(-1)[1].argv.at(-1), "548a2836");

  assert.equal(openBackgroundSession("31cd5ea2"), true);
  assert.equal(fake.runs.at(-1)[0], "space.new");
  assert.equal(fake.runs.at(-1)[1].folder, "/home/test");
  assert.equal(fake.runs.at(-1)[1].name, "Background");
});

test("ElsewhereWatch.tickBg runs per launcher without forcing CLAUDE_CONFIG_DIR on personal, handles backoff, dirty signals, and incremental transcripts", async () => {
  const now = Math.round(Date.now() / 1000);
  const sid = "548a2836-9d40-415b-9556-8b9529e025ac";
  const agentCalls = [];
  let tailReads = 0;
  let workCode = 1;
  let workStderr = "error: unknown command 'agents'";

  fake.exec = (cmd, args) => {
    const joined = args.join(" ");
    if (cmd === "/usr/bin/env" && joined.includes("agents --all --json")) {
      const script = shellScript(args);
      agentCalls.push(script);
      if (script.includes("claude agents --all --json") && !script.includes("CLAUDE_CONFIG_DIR")) {
        return {
          code: 0,
          stdout: `${AGENTS_MARK}\n${JSON.stringify([
            { id: "548a2836", sessionId: sid, cwd: "/w/app", kind: "background", startedAt: (now - 30) * 1000, name: "BG", state: "blocked", waitingFor: "Approve?" },
          ])}`,
          stderr: "",
        };
      }
      return { code: workCode, stdout: "", stderr: workStderr };
    }
    if (cmd === "sh" && args[1]?.includes("relevo/elsewhere")) return { code: 0, stdout: "", stderr: "" };
    if (cmd === "sh" && args[1]?.includes("projects/*")) {
      return { code: 0, stdout: `${now - 2} /home/test/.claude/projects/-w-app/${sid}.jsonl\n`, stderr: "" };
    }
    if (cmd === "tail") {
      tailReads += 1;
      return { code: 0, stdout: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Ready to push." }] } }), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  // Terminal with stale agent.transcript must NOT hide the background session; only agent.bg-attach hides it.
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.transcript": `/home/test/.claude/projects/-w-app/${sid}.jsonl` } }];

  const watch = new ElsewhereWatch();
  await watch.tickBg();
  assert.equal(fake.stored[ELSEWHERE].length, 1);
  assert.equal(fake.stored[ELSEWHERE][0].said, "Ready to push.");
  assert.equal(tailReads, 1);
  assert.ok(agentCalls.some((s) => s.includes("claude agents --all --json") && !s.includes("CLAUDE_CONFIG_DIR")), "personal uses plain launcher");

  // Dirty signal via readTextFile respects backoff on the failing launcher (only personal runs again).
  const callsBeforeDirty = agentCalls.length;
  fake.files["/home/test/.local/state/relevo/elsewhere/.bg-dirty"] = `${now}-101\n`;
  await watch.checkDirty();
  assert.equal(agentCalls.length, callsBeforeDirty + 1, "backed-off work launcher skipped on dirty refresh");
  assert.equal(tailReads, 1, "unchanged transcript mtime is not re-read");

  // Manual refresh bypasses backoff and retries the previously failed launcher.
  workCode = 0;
  workStderr = "";
  const callsBeforeManual = agentCalls.length;
  await watch.tickBg({ manual: true });
  assert.equal(agentCalls.length, callsBeforeManual + 2, "manual refresh bypasses backoff");

  // Attached terminal with agent.bg-attach hides the background session from ELSEWHERE.
  fake.terminals = [{ address: "t2", state: "live", labels: { "agent.bg-attach": "548a2836" } }];
  await watch.tick();
  assert.deepEqual(fake.stored[ELSEWHERE], []);
});

test("ElsewhereWatch.tickBg queues a single follow-up pass when .bg-dirty arrives mid-poll", async () => {
  let runs = 0;
  let releaseFirst;
  fake.exec = (cmd, args) => {
    if (cmd === "/usr/bin/env" && args.join(" ").includes("agents --all --json")) {
      runs += 1;
      if (runs === 1) return new Promise((resolve) => { releaseFirst = () => resolve({ code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" }); });
      return { code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const watch = new ElsewhereWatch();
  const first = watch.tickBg();
  await flush();
  await watch.tickBg({ dirty: true });
  assert.equal(watch.bgPending, true);
  releaseFirst();
  await first;
  assert.equal(watch.bgPending, false);
  assert.ok(runs >= 3, "follow-up poll ran after first poll finished");
});

test("Inbox surfaces background sessions in Needs me and Ready, publishes relevo.elsewhere.settled, and inbox-prs retains <7d marks", async () => {
  const now = Math.floor(Date.now() / 1000);
  fake.exec = (cmd) => (cmd === "gh"
    ? { code: 0, stdout: JSON.stringify({ data: { viewer: { login: "me", merged: { nodes: [] }, pullRequests: { nodes: [] } }, search: { nodes: [] } } }) }
    : { code: 0, stdout: "" });
  fake.stored[ELSEWHERE] = [
    { id: "bg-ask", jobId: "aaaa1111", project: "app", title: "Need choice", cwd: "/w/app", account: "personal", background: true, state: "blocked", needs: "Approve?", at: now - 30, said: "Proceed?" },
    { id: "bg-done", jobId: "bbbb2222", project: "api", title: "All tests pass", cwd: "/w/api", account: "personal", background: true, state: "review", needs: "", detail: "", at: now - 60, said: "Done." },
    { id: "bg-work", jobId: "cccc3333", project: "web", cwd: "/w/web", account: "personal", background: true, state: "working", at: now - 10 },
    { id: "term-1", project: "ext", cwd: "/w/ext", app: "Terminal", bundle: "com.apple.Terminal", state: "blocked", needs: "Bash", at: now - 20 },
  ];
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  const tree = inbox.render(cx);
  assert.ok(find(tree, "bg-bg-ask"), "blocked background session renders in Needs me");
  assert.ok(find(tree, "bg-bg-done"), "completed background session renders in Ready");
  assert.equal(find(tree, "bg-bg-work"), null, "working background session stays out of Reviews");
  assert.equal(find(tree, "bg-term-1"), null, "non-background hook session stays out of Reviews");

  // Clicking Addressed settles the session and publishes relevo.elsewhere.settled.
  inbox.settleBackground(fake.stored[ELSEWHERE][0], true, cx);
  assert.deepEqual(Object.keys(fake.stored["relevo.elsewhere.settled"]), ["bg-ask"]);
  assert.equal(find(inbox.render(cx), "bg-bg-ask"), null);

  // Maintenance shows settled background card under maintenance-done.
  fake.stored["relevo.inbox.view"] = "maintenance";
  inbox.expanded["maintenance-done"] = true;
  assert.ok(find(inbox.render(cx), "bg-bg-ask"));

  // inbox-prs retains elsewhere:* marks < 7 days even if ELSEWHERE has only hook notes or CLI degraded to [], and prunes > 7d marks.
  inbox.addressed = {
    "elsewhere:recent-missing": now - 3600,
    "elsewhere:expired-old": now - ELSEWHERE_MARK_TTL_S - 60,
  };
  fake.stored[ELSEWHERE] = [{ id: "hook-only", project: "ext", state: "blocked", at: now - 10 }];
  await inbox.loadPRs();
  assert.ok(inbox.addressed["elsewhere:recent-missing"], "recent elsewhere mark survives startup/CLI degradation");
  assert.equal(inbox.addressed["elsewhere:expired-old"], undefined, "expired >7d elsewhere mark is pruned");
});

test("an unknown background state falls back to status, so a waiting job stays in Needs me", () => {
  const out = JSON.stringify([{ id: "abc12345", kind: "background", state: "waiting", status: "waiting", waitingFor: "approve Bash", startedAt: NOW * 1000 }]);
  const [s] = parseBackgroundAgents(out, { account: "personal", now: NOW }).sessions;
  assert.deepEqual([s.state, s.needs], ["blocked", "approve Bash"]);
});

test("a background job without timestamps keeps its first-seen time, so Addressed holds", () => {
  const out = JSON.stringify([{ id: "abc12345", kind: "background", state: "done" }]);
  const first = mergeElsewhereSessions([], parseBackgroundAgents(out, { account: "personal" }).sessions, { now: NOW });
  const next = mergeElsewhereSessions([], parseBackgroundAgents(out, { account: "personal" }).sessions,
    { prevById: new Map(first.map((s) => [s.id, s])), now: NOW + 30 });
  assert.equal(first[0].at, NOW);
  assert.equal(next[0].at, NOW);
});

test("background transcripts are looked up only in the session's own account folder", async (t) => {
  const { ACCOUNTS } = await import("../accounts.js");
  const original = ACCOUNTS[0].claudeDir;
  t.after(() => { ACCOUNTS[0].claudeDir = original; });
  const sid = "548a2836-9d40-415b-9556-8b9529e025ac";
  const pairs = [];
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1]?.includes("projects/*")) pairs.push(...args.slice(4));
    return { code: 0, stdout: "", stderr: "" };
  };
  const watch = new ElsewhereWatch();
  ACCOUNTS[0].claudeDir = ".config/claude/";
  await watch.statTranscripts([{ sessionId: sid, account: ACCOUNTS[0].key }]);
  assert.deepEqual(pairs, [`.config/claude:${sid}`]);
  pairs.length = 0;
  for (const dir of ["../other", "/abs/.claude", ".claude/../x"]) {
    ACCOUNTS[0].claudeDir = dir;
    await watch.statTranscripts([{ sessionId: sid, account: ACCOUNTS[0].key }]);
  }
  assert.deepEqual(pairs, [], "an unsafe folder is skipped, never widened to every account");
});

test("a background poll that lands while a hook-note tick runs is still published", async () => {
  const now = Math.round(Date.now() / 1000);
  let releaseStat;
  fake.exec = (cmd, args) => {
    if (cmd === "/usr/bin/env") {
      return { code: 0, stdout: `${AGENTS_MARK}\n${JSON.stringify([{ id: "abc12345", kind: "background", cwd: "/w/app", state: "blocked", startedAt: now * 1000 }])}`, stderr: "" };
    }
    if (cmd === "sh" && args[1]?.includes("relevo/elsewhere")) return { code: 0, stdout: `${JSON.stringify(note({ at: now }))}\n`, stderr: "" };
    if (cmd === "sh" && args[1]?.includes("stat -f") && !releaseStat) return new Promise((resolve) => { releaseStat = () => resolve({ code: 0, stdout: "", stderr: "" }); });
    return { code: 0, stdout: "", stderr: "" };
  };
  const watch = new ElsewhereWatch();
  const slow = watch.tick();
  await flush();
  await watch.tickBg();
  releaseStat();
  await slow;
  await flush();
  assert.ok((fake.stored[ELSEWHERE] ?? []).some((s) => s.jobId === "abc12345"));
});

test("a stuck background poll that is overtaken does not clear the newer poll's busy flag", async (t) => {
  const { ACCOUNTS } = await import("../accounts.js");
  const launcher = ACCOUNTS[1].launcher;
  t.after(() => { ACCOUNTS[1].launcher = launcher; });
  ACCOUNTS[1].launcher = ACCOUNTS[0].launcher;
  const releases = [];
  fake.exec = (cmd) => (cmd === "/usr/bin/env"
    ? new Promise((resolve) => releases.push(() => resolve({ code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" })))
    : { code: 0, stdout: "", stderr: "" });
  const watch = new ElsewhereWatch();
  const first = watch.tickBg();
  await flush();
  watch.bgBusySince = Date.now() - 61_000;
  const second = watch.tickBg();
  await flush();
  releases[0]();
  await first;
  assert.equal(watch.bgBusy, true, "the newer poll is still running");
  releases[1]();
  await second;
  assert.equal(watch.bgBusy, false);
});

test("the first dirty check after a poll does not poll again for an old .bg-dirty", async () => {
  let polls = 0;
  fake.exec = (cmd) => {
    if (cmd === "/usr/bin/env") { polls += 1; return { code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  fake.files["/home/test/.local/state/relevo/elsewhere/.bg-dirty"] = "1-1\n";
  const watch = new ElsewhereWatch();
  await watch.tickBg();
  const after = polls;
  await watch.checkDirty();
  assert.equal(polls, after);
});

test("the background timer asks claude agents only for accounts whose job files changed, or that are due", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  const asked = [];
  let jobs = [".claude 100.5 20 /home/test/.claude/jobs/aaaa1111/state.json"], state = "done", listing = 0, code = 0;
  fake.exec = (cmd, args) => {
    if (cmd === "/usr/bin/env") {
      asked.push(shellScript(args).includes("CLAUDE_CONFIG_DIR") ? "work" : "personal");
      return { code, stdout: `${AGENTS_MARK}\n${JSON.stringify([{ id: "aaaa1111", kind: "background", cwd: "/w/app", state }])}`, stderr: "" };
    }
    if (cmd === "sh" && args[1]?.includes("/jobs/")) return { code: listing, stdout: [...jobs, "end"].join("\n"), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const watch = new ElsewhereWatch();
  const poll = async (minutes = 0.5) => { asked.length = 0; t.mock.timers.tick(minutes * 60_000); await watch.pollBg(); return [...asked]; };
  await watch.tickBg();
  assert.deepEqual(asked, ["personal", "work"], "the first read asks everyone");
  assert.deepEqual(await poll(), [], "nothing changed");
  jobs = [".claude 160.5 24 /home/test/.claude/jobs/aaaa1111/state.json"];
  assert.deepEqual(await poll(), ["personal"], "only the account with news");
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await poll(10), ["personal", "work"], "a session that died without a word shows within 10 minutes");
  state = "working";
  jobs = [...jobs, ".claude-work 170.5 24 /home/test/.claude-work/jobs/bbbb2222/state.json"];
  assert.deepEqual(await poll(), ["work"]);
  assert.deepEqual(await poll(1), []);
  assert.deepEqual(await poll(1), ["work"], "one at work is asked about every 2 minutes");
  listing = 1;
  assert.deepEqual(await poll(), ["personal", "work"], "without the job files it asks as before");
  listing = 0;
  await poll();
  code = 1;
  jobs = [".claude 200.5 24 /home/test/.claude/jobs/aaaa1111/state.json"];
  assert.deepEqual(await poll(), ["personal", "work"]);
  assert.deepEqual(await poll(), ["personal", "work"], "a failed read is tried again");
  assert.deepEqual(await poll(), [], "and then rests");
});

test("the sidebar reads Claude Desktop before the hook notes, so a Desktop session is never listed twice", async () => {
  const { Sidebar } = await import("../sidebar.js");
  const spawned = [];
  const cx = { spawn: (f) => spawned.push(f), timer: { every() {}, after() {} }, notify() {} };
  const bar = new Sidebar();
  bar.init({}, cx);
  const order = [];
  let release;
  bar.desktop.tick = () => { order.push("desktop"); return new Promise((r) => { release = () => { order.push("desktop done"); r(); }; }); };
  bar.elsewhere.tick = async () => { order.push("elsewhere"); };
  const runs = spawned.filter((f) => /desktop\.tick|elsewhere\.tick\(\)/.test(String(f))).map((f) => f());
  await flush();
  release();
  await Promise.all(runs);
  assert.deepEqual(order, ["desktop", "desktop done", "elsewhere"]);
});

test("job files are marked with GNU or BSD stat, and an account whose stat fails is asked anyway", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-jobs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".claude/jobs/aaaa1111"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude/jobs/aaaa1111/state.json"), "{}");
  let asked = 0;
  fake.home = dir;
  fake.exec = (cmd, args) => {
    if (cmd === "/usr/bin/env") {
      asked++;
      return { code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" };
    }
    if (cmd === "sh" && args[1]?.includes("/jobs/")) {
      const r = spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` } });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const stat = (body) => fs.writeFileSync(path.join(dir, "stat"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const polls = async (watch) => { const before = asked; await watch.pollBg(); return asked - before; };
  for (const flag of ["-c", "-f"]) {
    // Whole seconds unless the format asks for the fraction, as both stats do.
    const at = (mtime) => stat(`[ "$1" = "${flag}" ] || exit 1\ncase "$2" in *%.Y*|*%Fm*) echo "${mtime} 2 $4" ;; *) echo "${mtime.split(".")[0]} 2 $4" ;; esac`);
    const watch = new ElsewhereWatch();
    at("100.25");
    assert.deepEqual([await polls(watch), await polls(watch)], [1, 0], `stat ${flag}`);
    at("100.75");
    assert.equal(await polls(watch), 1, `stat ${flag}: a job file rewritten within the second is news`);
  }
  stat("exit 1");
  const watch = new ElsewhereWatch();
  assert.deepEqual([await polls(watch), await polls(watch)], [1, 1]);
});

test("ElsewhereWatch.tickBg emits a POSIX marker script that runs under bash and /bin/sh", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-elsewhere-sh-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh\nprintf '%s\\n' '[{"id":"abcd1234","cwd":"/w/app","kind":"background","state":"blocked","name":"BG"}]'\n`,
    { mode: 0o755 },
  );
  const scripts = [];
  fake.exec = (cmd, args) => {
    if (cmd === "/usr/bin/env" && shellScript(args)?.includes("agents --all --json")) {
      scripts.push(shellScript(args));
      return { code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  await new ElsewhereWatch().tickBg();
  const script = scripts.find((s) => s.includes("claude agents --all --json") && !s.includes("CLAUDE_CONFIG_DIR"));
  assert.ok(script, "expected tickBg script");
  assert.equal(/\bbuiltin\s+print\b/.test(script), false, "must not use zsh builtin print");
  const bash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
  const zsh = spawnSync("sh", ["-c", "command -v zsh"], { encoding: "utf8" }).stdout.trim();
  for (const [sh, flags] of [["/bin/sh", ["-c"]], ...(bash ? [[bash, ["-c"]]] : []), ...(zsh ? [[zsh, ["-fc"]]] : [])]) {
    // PATH has only our fake `claude` (no /usr/bin/printf) and a shadowing printf() function, proving builtin dispatch.
    const r = spawnSync(sh, [...flags, `printf() { echo HIJACKED; }; ${script}`], {
      env: { HOME: dir, PATH: bin },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(r.status, 0, `${sh}: ${r.stderr}`);
    assert.equal(r.stdout.includes("HIJACKED"), false, `${sh} must bypass user printf function`);
    const parsed = parseBackgroundAgents(r.stdout, { account: "personal", marker: AGENTS_MARK });
    assert.equal(parsed.sessions.length, 1, sh);
    assert.equal(parsed.sessions[0].jobId, "abcd1234", sh);
  }
});
