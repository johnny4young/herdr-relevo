import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";
import { fake, resetFake, setFakeCap, calls } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";
import { diffRows } from "../lib/diff.js";

const codec = await import("../lib/system-alerts.js");
const alerts = await import("../alerts.js");
const { default: Relevo } = await import("../main.js");
const { Inbox } = await import("../inbox.js");
const { Workflow } = await import("../workflow.js");
const { ReviewDiff } = await import("../review.js");

const {
  agentTag, cacheTag, bgTag, quotaTag, reviewTag, prTag, prTagsFor, mergedTag,
  resultTag, batchTag, actionForTag, isRelevoTag, legacyGroup,
} = codec;

const {
  AgentWatch, BackgroundWatch, cacheExpiryAlerts, quotaAlerts, reviewAlerts,
  prAlerts, mergedAlert, reconcilePrAlerts, runResultAlerts, batchAlert,
  dismissPosted, withdrawTag, resetAlertsForTest,
} = alerts;

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const NOW = 1_700_000_000;
const PR_URL = "https://github.com/acme/app/pull/42";

function installNative() {
  const shown = [];
  const withdrawn = [];
  setFakeCap("systemNotify", (n) => { shown.push(n); return null; });
  setFakeCap("withdrawSystemNotification", (tag) => { withdrawn.push(tag); return null; });
  return { shown, withdrawn };
}

beforeEach(() => {
  resetFake();
  resetAlertsForTest();
});

// 1. Pure codec & security
test("system-alerts codec round-trips every alert namespace and maps legacy groups", () => {
  assert.equal(agentTag("t1"), "agent:t1");
  assert.deepEqual(actionForTag(agentTag("t1")), { name: "agent.focus", args: { terminal: "t1" } });
  assert.deepEqual(actionForTag(agentTag("host/t1")), { name: "agent.focus", args: { terminal: "host/t1" } });

  assert.equal(cacheTag("t2"), "cache:t2");
  assert.deepEqual(actionForTag(cacheTag("t2")), { name: "agent.focus", args: { terminal: "t2" } });

  assert.equal(bgTag("t3"), "bg:t3");
  assert.deepEqual(actionForTag(bgTag("t3")), { name: "agent.focus", args: { terminal: "t3" } });

  assert.equal(quotaTag("work", "5h"), "quota:work.5h");
  assert.equal(actionForTag(quotaTag("work", "5h")), null);
  assert.equal(quotaTag("work", "5h", "handoff"), "quota-handoff:work.5h");
  assert.deepEqual(actionForTag(quotaTag("work", "5h", "handoff")), { name: "relevo.handoff-from-work" });
  assert.deepEqual(actionForTag(quotaTag("work", "5h", "wait")), { name: "relevo.wait-from-work" });
  assert.deepEqual(actionForTag(quotaTag("work", "5h", "usage")), { name: "relevo.account-usage" });

  assert.equal(reviewTag({ url: PR_URL }), "review:acme/app#42");
  assert.deepEqual(actionForTag(reviewTag({ url: PR_URL })), { name: "layout.show", args: { id: "panel" } });

  assert.equal(prTag({ url: PR_URL, repo: "acme/app", kind: "ci-failed" }), "pr:acme/app#42:ci");
  assert.equal(prTag({ url: PR_URL, repo: "acme/app", kind: "ci-passed" }), "pr:acme/app#42:ci");
  assert.equal(prTag({ url: PR_URL, repo: "acme/app", kind: "threads" }), "pr:acme/app#42:threads");
  assert.equal(prTag({ url: PR_URL, repo: "acme/app", kind: "approved" }), "pr:acme/app#42:decision");
  assert.equal(prTag({ url: PR_URL, repo: "acme/app", kind: "changes" }), "pr:acme/app#42:decision");
  assert.equal(prTag({ repo: "acme/app", kind: "ci-failed" }), "pr:acme/app:ci");
  assert.deepEqual(actionForTag(prTag({ url: PR_URL, kind: "ci-failed" })), { name: "relevo.panel-reviews" });
  assert.deepEqual(prTagsFor({ url: PR_URL }), ["pr:acme/app#42:ci", "pr:acme/app#42:threads", "pr:acme/app#42:decision"]);

  assert.equal(mergedTag({ url: PR_URL, repo: "acme/app" }), "merged:acme/app#42");
  assert.deepEqual(actionForTag(mergedTag({ url: PR_URL })), { name: "relevo.panel-reviews" });

  assert.equal(resultTag("task-1"), "result:task-1");
  assert.deepEqual(actionForTag(resultTag("task-1")), { name: "relevo.reveal-result-task-1" });

  assert.equal(batchTag("g1"), "batch:g1");
  assert.deepEqual(actionForTag(batchTag("g1")), { name: "relevo.workflow-g1" });

  assert.equal(legacyGroup("agent:t1"), "relevo-t1");
});

test("system-alerts codec rejects malformed and injected tags", () => {
  for (const bad of [
    "", null, undefined, "unknown:x", "agent:", "agent:bad;rm", "agent:-flag",
    "agent:../x", "cache:a b", "bg:x\ny", "pr:acme/app#1:bogus", "pr:../a#1:ci",
    "pr:-bad#1:ci", "merged:../x#1", "quota-handoff:a b.5h", "quota-handoff:-x.5h", "quota-handoff:work",
    "result:x\ny", "batch:../g", "review:../x",
  ]) {
    assert.equal(actionForTag(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

// 2. Native systemNotify path
test("native systemNotify delivers every alert with stable tags and spawns no subprocesses", async () => {
  const { shown } = installNative();
  fake.window = { active: false };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix", space_name: "app" }];

  // AgentWatch
  const aw = new AgentWatch();
  aw.tick();
  fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix", space_name: "app" }];
  aw.tick();
  assert.equal(shown.at(-1).tag, "agent:t1");

  // BackgroundWatch
  const bw = new BackgroundWatch();
  fake.terminals = [{ address: "t2", state: "live", cwd: "/w/app", labels: { "agent.wait": "watch", "agent.bg": "tests" } }];
  bw.tick();
  fake.terminals = [{ address: "t2", state: "live", cwd: "/w/app", labels: {} }];
  bw.tick();
  assert.equal(shown.at(-1).tag, "bg:t2");

  // quotaAlerts
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ personal: { h5: { pct: 85, resets: 36000 } } });
  assert.equal(shown.at(-1).tag, "quota:personal.5h");

  // reviewAlerts
  fake.stored["relevo.reviews.known"] = [];
  reviewAlerts([{ url: PR_URL, repo: "acme/app", number: 42, title: "Fix" }], () => "all");
  assert.equal(shown.at(-1).tag, "review:acme/app#42");

  // prAlerts topic-scoped
  prAlerts([
    { kind: "ci-failed", title: "CI failed · app #42", repo: "acme/app", url: PR_URL },
    { kind: "threads", title: "1 new review thread · app #42", repo: "acme/app", url: PR_URL },
    { kind: "ci-passed", title: "CI passed · app #42", repo: "acme/app", url: PR_URL },
  ], () => "all");
  assert.deepEqual(shown.slice(-3).map((n) => n.tag), ["pr:acme/app#42:ci", "pr:acme/app#42:threads", "pr:acme/app#42:ci"]);

  // mergedAlert
  mergedAlert({ url: PR_URL, repo: "acme/app", title: "Merged · app #42" }, null, () => "all");
  assert.equal(shown.at(-1).tag, "merged:acme/app#42");

  // runResultAlerts & batchAlert
  fake.stored["relevo.runs.notified"] = [];
  runResultAlerts([{ id: "r1", state: "needs_you", title: "Task 1", revision: "v1", round: 1, root: "/w/app" }]);
  assert.equal(shown.at(-1).tag, "result:r1");
  batchAlert([{ id: "r1", title: "Task 1", root: "/w/app" }], "g1");
  assert.equal(shown.at(-1).tag, "batch:g1");

  await flush();
  assert.equal(calls(/^(osascript|sh|.*terminal-notifier) /).length, 0);
});

test("native systemNotify is skipped when Herdr window is active", () => {
  const { shown } = installNative();
  fake.window = { active: true };
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #42", repo: "acme/app", url: PR_URL }], () => "all");
  assert.equal(shown.length, 0);
  assert.equal(fake.notices.length, 1);
});

test("news seen in the window withdraws the older alert it replaces", () => {
  const { shown, withdrawn } = installNative();
  fake.window = { active: false };
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #42", repo: "acme/app", url: PR_URL }], () => "all");
  assert.equal(shown.length, 1);
  fake.window = { active: true };
  prAlerts([{ kind: "ci-passed", title: "CI passed · app #42", repo: "acme/app", url: PR_URL }], () => "all");
  assert.equal(shown.length, 1);
  assert.deepEqual(withdrawn, ["pr:acme/app#42:ci"]);
});

test("settings().notifications === 'system' leaves plain blocked and done to Herdr and still says why an agent stopped", () => {
  const { shown } = installNative();
  fake.window = { active: false };
  fake.settings = { zoom: 1, notifications: "system" };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];

  // prAlerts uses herdr.notify once and skips systemNotify
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #42", repo: "acme/app", url: PR_URL }], () => "all");
  assert.equal(fake.notices.length, 1);
  assert.equal(shown.length, 0);

  // AgentWatch skips plain blocked and plain done
  const aw = new AgentWatch();
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  fake.terminals = [{ address: "t1", labels: {} }];
  aw.tick();

  fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix" }];
  aw.tick();
  assert.equal(shown.length, 0, "blocked status change is already handled by Herdr core");

  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  aw.tick();
  fake.agents = [{ address: "t1", status: "done", pane: "p1", tab_name: "fix" }];
  aw.tick();
  assert.equal(shown.length, 0, "Herdr already says it finished");

  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  aw.tick();
  fake.agents = [{ address: "t1", status: "done", pane: "p1", tab_name: "fix" }];
  fake.terminals = [{ address: "t1", labels: { "agent.stop": "max_tokens" } }];
  aw.tick();
  assert.deepEqual(shown.splice(0).map((n) => [n.tag, n.title]), [["agent:t1", "fix needs you"]], "Herdr only says it finished");

  // Label-only transition while already done MUST still post via systemNotify
  fake.terminals = [{ address: "t1", labels: {} }];
  aw.tick();
  fake.terminals = [{ address: "t1", labels: { "agent.mcp": "waiting" } }];
  aw.tick();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].tag, "agent:t1");
});

test("if systemNotify throws, banner falls back to legacy delivery and withdraws via legacy route", async () => {
  const withdrawn = [];
  setFakeCap("systemNotify", () => { throw Error("no app bundle"); });
  setFakeCap("withdrawSystemNotification", (tag) => { withdrawn.push(tag); return null; });
  fake.window = { active: false };
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: "/opt/bin/terminal-notifier\n/opt/bin/herdr-app\n" } : null);
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];

  const aw = new AgentWatch();
  aw.tick();
  fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix" }];
  aw.tick();
  await flush();
  assert.equal(calls(/^\/opt\/bin\/terminal-notifier -title/).length, 1);

  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  aw.tick();
  await flush();
  assert.equal(withdrawn.length, 0, "legacy-posted tag must not call withdrawSystemNotification");
  assert.equal(calls(/terminal-notifier -remove relevo-t1/).length, 1);
});

// 3. Automatic dismissal
test("AgentWatch withdraws posted tag on resume, terminal close, or active focus without false pane dismissal", () => {
  const { shown, withdrawn } = installNative();
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];

  const triggerBlocked = (aw, addr = "t1") => {
    fake.window = { active: false };
    fake.focused = null;
    fake.agents = [{ address: addr, status: "working", pane: "p1", tab_name: "fix" }];
    aw.tick();
    fake.agents = [{ address: addr, status: "blocked", pane: "p1", tab_name: "fix" }];
    aw.tick();
  };

  // (a) Agent resumes working
  let aw = new AgentWatch();
  triggerBlocked(aw);
  assert.equal(shown.at(-1).tag, "agent:t1");
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  aw.tick();
  assert.deepEqual(withdrawn.splice(0), ["agent:t1"]);

  // (b) Agent terminal disappears
  aw = new AgentWatch();
  triggerBlocked(aw);
  fake.agents = [];
  aw.tick();
  assert.deepEqual(withdrawn.splice(0), ["agent:t1"]);

  // (c) Focus precedence: focused.terminal, focused.shown, focused.agent, focused.pane fallback
  for (const foc of [
    { terminal: "t1", pane: "p1" },
    { shown: "t1", terminal: "other", pane: "p1" },
    { agent: "t1", pane: "p1" },
    { agent: null, shown: null, terminal: null, pane: "p1" },
  ]) {
    aw = new AgentWatch();
    triggerBlocked(aw);
    fake.window = { active: true };
    fake.focused = foc;
    aw.tick();
    assert.deepEqual(withdrawn.splice(0), ["agent:t1"], `expected dismiss for ${JSON.stringify(foc)}`);
  }

  // Must NOT dismiss when another terminal covers the same pane
  aw = new AgentWatch();
  triggerBlocked(aw);
  fake.window = { active: true };
  fake.focused = { shown: "t-other", terminal: "t-other", pane: "p1" };
  aw.tick();
  assert.deepEqual(withdrawn, []);

});

test("an agent answered after Herdr restarts or Relevo updates still loses its alert", async () => {
  for (const native of [true, false]) {
    resetFake();
    resetAlertsForTest();
    const withdrawn = native ? installNative().withdrawn : [];
    fake.exec = (cmd) => (cmd === "sh" ? { stdout: "/opt/bin/terminal-notifier\n/opt/bin/herdr-app\n" } : null);
    fake.window = { active: false };
    fake.panes = [{ pane: "p1", cwd: "/w/app" }];
    // The new run's first look finds it blocked: the alert is from the run before.
    fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix" }];
    const aw = new AgentWatch();
    aw.tick();
    fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
    aw.tick();
    await flush();
    assert.deepEqual(withdrawn, native ? ["agent:t1"] : []);
    assert.equal(calls(/terminal-notifier -remove relevo-t1/).length, native ? 0 : 1);
  }
});

test("a second review request or quota window doesn't replace the first one's alert", () => {
  const { shown, withdrawn } = installNative();
  fake.window = { active: false };
  const pr = (number) => ({ url: `https://github.com/acme/app/pull/${number}`, repo: "acme/app", number, title: "Fix" });
  fake.stored["relevo.reviews.known"] = [];
  reviewAlerts([pr(1), pr(2)], () => "all");
  reviewAlerts([pr(1), pr(2), pr(3)], () => "all");
  assert.deepEqual(shown.splice(0).map((n) => n.tag), ["review:acme/app#1", "review:acme/app#3"]);
  // An alert goes once none of the PRs it lists waits.
  reviewAlerts([pr(2), pr(3)], () => "all");
  assert.deepEqual(withdrawn, []);
  reviewAlerts([pr(3)], () => "all");
  assert.deepEqual(withdrawn, ["review:acme/app#1"]);

  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ personal: { h5: { pct: 96, resets: 36000 }, d7: { pct: 97, resets: 72000 } } });
  assert.equal(new Set(shown.map((n) => n.tag)).size, 2);
});

test("a blocked account's alert opens its handoff and goes away when the block ends, even after a reload", () => {
  const { shown, withdrawn } = installNative(), tag = "quota-handoff:personal.blocked";
  const blocked = (reason) => ({ personal: { h5: { pct: 20, resets: 36000 }, blocked: { reason } } }), free = { personal: { h5: { pct: 20, resets: 36000 } } };
  fake.window = { active: false };
  fake.stored["relevo.alerted"] = {};
  quotaAlerts(blocked("usage not allowed"));
  quotaAlerts(blocked("usage not allowed"));
  assert.deepEqual(shown.map((n) => n.tag), [tag]);
  assert.deepEqual(actionForTag(tag), { name: "relevo.handoff-from-personal" });
  // Another reason takes the same alert's place.
  quotaAlerts(blocked("spending limit reached"));
  assert.deepEqual(shown.map((n) => n.tag), [tag, tag]);
  assert.deepEqual(withdrawn, []);
  resetAlertsForTest();
  quotaAlerts(free);
  quotaAlerts(free);
  assert.deepEqual(withdrawn, [tag]);
});

test("BackgroundWatch tracks and withdraws only when notify posted a banner", () => {
  const { withdrawn } = installNative();
  fake.window = { active: false };
  fake.settings = { zoom: 1, notifications: "system" };
  const bwSys = new BackgroundWatch();
  fake.terminals = [{ address: "t1", state: "live", cwd: "/w/app", labels: { "agent.wait": "watch", "agent.bg": "ci" } }];
  bwSys.tick();
  fake.terminals = [{ address: "t1", state: "live", cwd: "/w/app", labels: {} }];
  bwSys.tick();
  fake.window = { active: true };
  fake.focused = { terminal: "t1" };
  bwSys.tick();
  assert.deepEqual(withdrawn, [], "never withdraws in system mode where banner was skipped");

  fake.settings = { zoom: 1, notifications: "in_app" };
  fake.window = { active: false };
  fake.focused = null;
  const bw = new BackgroundWatch();
  fake.terminals = [{ address: "t2", state: "live", cwd: "/w/app", labels: { "agent.wait": "watch", "agent.bg": "ci" } }];
  bw.tick();
  fake.terminals = [{ address: "t2", state: "live", cwd: "/w/app", labels: {} }];
  bw.tick();
  fake.window = { active: true };
  fake.focused = { terminal: "t2" };
  bw.tick();
  assert.deepEqual(withdrawn, ["bg:t2"]);
});

test("cacheExpiryAlerts, runResultAlerts, reviewAlerts, mergedAlert, and reconcilePrAlerts withdraw resolved tags", async () => {
  const { shown, withdrawn } = installNative();
  fake.window = { active: false };

  // cacheExpiryAlerts
  const expiringAt = NOW - 3300;
  const expiringCtx = { at: expiringAt, ttl: 3600, context: 200_000 };
  const freshCtx = { at: NOW - 10, ttl: 3600, context: 200_000 };
  const agent = { address: "c1", status: "idle", pane: "p1", tab_name: "work", cwd: "/w/app" };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  fake.terminals = [{ address: "c1", state: "live", labels: { "agent.transcript": "/tmp/c1.jsonl" } }];
  fake.exec = (cmd) => (cmd === "sh"
    ? { stdout: `F\t/tmp/c1.jsonl\t1\t\nM\tm1\t${new Date(expiringAt * 1000).toISOString()}\tclaude-opus-4-6\tcli\t5,0,195000,9\t10,0\ts1\t/w/app\n` }
    : null);
  await cacheExpiryAlerts({ c1: expiringCtx }, [agent], fake.panes, NOW);
  assert.equal(shown.at(-1).tag, "cache:c1");
  await cacheExpiryAlerts({ c1: freshCtx }, [agent], fake.panes, NOW);
  assert.deepEqual(withdrawn.splice(0), ["cache:c1"]);
  assert.equal(dismissPosted("cache:c1"), false, "already-dismissed tag is a no-op");

  // cacheExpiryAlerts withdraws when agent leaves active list
  fake.stored["relevo.cache.alerted"] = {};
  await cacheExpiryAlerts({ c1: expiringCtx }, [agent], fake.panes, NOW);
  await cacheExpiryAlerts({ c1: expiringCtx }, [], fake.panes, NOW);
  assert.deepEqual(withdrawn.splice(0), ["cache:c1"]);

  // runResultAlerts withdraws when task leaves needs_you
  fake.stored["relevo.runs.notified"] = [];
  runResultAlerts([{ id: "r1", state: "needs_you", title: "T1", revision: "v1", round: 1, root: "/w/app" }]);
  runResultAlerts([{ id: "r1", state: "accepted", title: "T1", revision: "v1", round: 1, root: "/w/app" }]);
  assert.deepEqual(withdrawn.splice(0), ["result:r1"]);

  // reviewAlerts withdraws when requested becomes empty
  fake.stored["relevo.reviews.known"] = [];
  reviewAlerts([{ url: PR_URL, repo: "acme/app", number: 42, title: "Fix" }], () => "all");
  reviewAlerts([], () => "all");
  assert.deepEqual(withdrawn.splice(0), ["review:acme/app#42"]);

  // reconcilePrAlerts preserves APPROVED, withdraws cleared threads/changes and closed PRs
  const PR2 = "https://github.com/acme/app/pull/43";
  prAlerts([
    { kind: "threads", title: "1 thread", repo: "acme/app", url: PR_URL },
    { kind: "approved", title: "Approved", repo: "acme/app", url: PR_URL },
    { kind: "changes", title: "Changes", repo: "acme/app", url: PR2 },
  ], () => "all");
  reconcilePrAlerts(new Map([
    [PR_URL, { ci: "SUCCESS", threads: 0, decision: "APPROVED" }],
    [PR2, { ci: "SUCCESS", threads: 0, decision: null }],
  ]));
  assert.deepEqual(withdrawn.splice(0).sort(), ["pr:acme/app#42:threads", "pr:acme/app#43:decision"]);

  // closed PR withdraws remaining APPROVED decision tag
  reconcilePrAlerts(new Map());
  assert.deepEqual(withdrawn.splice(0), ["pr:acme/app#42:decision"]);

  // mergedAlert clears all 3 PR topics and posts merged tag
  prAlerts([
    { kind: "ci-failed", title: "CI", repo: "acme/app", url: PR_URL },
    { kind: "threads", title: "T", repo: "acme/app", url: PR_URL },
    { kind: "changes", title: "C", repo: "acme/app", url: PR_URL },
  ], () => "all");
  mergedAlert({ url: PR_URL, repo: "acme/app", title: "Merged" }, null, () => "all");
  assert.deepEqual(withdrawn.splice(0).sort(), ["pr:acme/app#42:ci", "pr:acme/app#42:decision", "pr:acme/app#42:threads"]);
  assert.equal(shown.at(-1).tag, "merged:acme/app#42");
});

test("Inbox pick/reveal/keyboard nav/enterRun and Workflow.close dismiss posted tags", () => {
  const { withdrawn } = installNative();
  fake.window = { active: false };
  fake.stored["relevo.runs.notified"] = [];
  fake.stored["relevo.reviews.known"] = [];
  prAlerts([{ kind: "ci-failed", title: "CI", repo: "acme/app", url: PR_URL }], () => "all");
  runResultAlerts([{ id: "r1", state: "needs_you", title: "T1", revision: "v1", round: 1, root: "/w/app" }]);
  reviewAlerts([{ url: PR_URL, repo: "acme/app", number: 42, title: "Fix" }], () => "all");
  batchAlert([{ id: "r1", title: "T1", root: "/w/app" }], "g1");

  const inbox = new Inbox();
  const cx = fakeCx();
  inbox.init({}, cx);
  inbox.requested = [{ url: PR_URL, repo: "acme/app", number: 42, title: "Fix" }];

  inbox.pick(`pr-${PR_URL}`, cx);
  assert.deepEqual(withdrawn.splice(0).sort(), ["pr:acme/app#42:ci", "review:acme/app#42"]);

  inbox.reveal("result-r1");
  assert.deepEqual(withdrawn.splice(0), ["result:r1"]);

  // A merged PR shows as its worktree or its landing row
  for (const id of ["wt-/w/app-fix", `land-${PR_URL}`]) {
    mergedAlert({ url: PR_URL, repo: "acme/app", title: "Merged" }, { path: "/w/app-fix", branch: "fix" }, () => "all");
    inbox.sel = null;
    inbox.pick(id, cx);
    assert.deepEqual(withdrawn.splice(0), ["merged:acme/app#42"], id);
  }

  // Keyboard navigation dismisses newly selected row
  prAlerts([{ kind: "threads", title: "T", repo: "acme/app", url: PR_URL }], () => "all");
  inbox.h.is_focused = () => true;
  inbox.nav = [{ id: `pr-${PR_URL}`, section: "me" }];
  inbox.sel = null;
  inbox.navKey({ key: "down", modifiers: {} }, cx);
  assert.deepEqual(withdrawn.splice(0), ["pr:acme/app#42:threads"]);

  // enterRun dismisses batch:<goalId>
  inbox.enterRun({ id: "g1" });
  assert.deepEqual(withdrawn.splice(0), ["batch:g1"]);
  inbox.close();

  // Workflow.close dismisses batch:<goalId> only when window is active
  batchAlert([{ id: "r1", title: "T1", root: "/w/app" }], "g2");
  fake.props = { goalId: "g2" };
  const wfInactive = new Workflow();
  wfInactive.init(fake.props, cx);
  fake.window = { active: false };
  wfInactive.close();
  assert.deepEqual(withdrawn, []);

  const wfActive = new Workflow();
  wfActive.init(fake.props, cx);
  fake.window = { active: true };
  wfActive.close();
  assert.deepEqual(withdrawn.splice(0), ["batch:g2"]);
});

test("a focused agent loses its cache and background alerts too", async () => {
  const { withdrawn } = installNative();
  fake.window = { active: false };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  fake.agents = [{ address: "c1", status: "idle", pane: "p1", tab_name: "work", cwd: "/w/app" }];
  fake.terminals = [{ address: "c1", state: "live", labels: { "agent.transcript": "/tmp/c1.jsonl" } }];
  fake.exec = (cmd) => (cmd === "sh"
    ? { stdout: `F\t/tmp/c1.jsonl\t1\t\nM\tm1\t${new Date((NOW - 3300) * 1000).toISOString()}\tclaude-opus-4-6\tcli\t5,0,195000,9\t10,0\ts1\t/w/app\n` }
    : null);
  await cacheExpiryAlerts({ c1: { at: NOW - 3300, ttl: 3600, context: 200_000 } }, fake.agents, fake.panes, NOW);
  const aw = new AgentWatch();
  aw.tick();
  assert.deepEqual(withdrawn, [], "nobody is looking");
  fake.window = { active: true };
  fake.focused = { terminal: "c1", pane: "p1" };
  aw.tick();
  assert.deepEqual(withdrawn, ["cache:c1"]);
});

test("a landing PR's row and a waiting agent's card withdraw their alerts", () => {
  const { withdrawn } = installNative();
  fake.window = { active: false };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  prAlerts([{ kind: "ci-failed", title: "CI", repo: "acme/app", url: PR_URL }], () => "all");
  inbox.pick(`land-${PR_URL}`, cx);
  assert.deepEqual(withdrawn.splice(0), ["pr:acme/app#42:ci"]);

  const aw = new AgentWatch();
  for (const status of ["working", "blocked"]) { fake.agents = [{ address: "t1", status, pane: "p1", tab_name: "fix" }]; aw.tick(); }
  inbox.pick("in-t1", cx);
  assert.deepEqual(withdrawn.splice(0), ["agent:t1"]);
  inbox.close();
});

test("every way into a run or its result withdraws the alert", () => {
  const { withdrawn } = installNative();
  const inbox = new Inbox(), cx = fakeCx(), t = {};
  inbox.init({}, cx);
  const goal = { id: "g1", title: "Goal" };
  const task = (id, extra = {}) => ({ id, goalId: "g1", state: "needs_you", title: id, revision: "v1", round: 1, root: "/w/app", ...extra });
  const post = (...tasks) => {
    fake.window = { active: false };
    fake.stored["relevo.runs.notified"] = [];
    inbox.workflowTasks = tasks;
    runResultAlerts(tasks);
    batchAlert([task("r1")], "g1");
    withdrawn.length = 0;
  };
  // What the row builders hand to their buttons.
  const rowOf = (build) => { let got; inbox.item = (_t, _id, spec) => { got = spec; return null; }; build(); delete inbox.item; return got; };

  post(task("r1"));
  rowOf(() => inbox.taskRow(t, goal, task("r1"))).main.run(cx);
  assert.ok(withdrawn.includes("result:r1"), "Review");

  // One row stands for all of a PR's reviewers.
  const pr = { url: PR_URL, number: 42, repo: "acme/app", title: "Fix" }, reviews = [task("d1", { pr }), task("d2", { pr })];
  post(...reviews);
  rowOf(() => inbox.deepRow(t, goal, reviews[0], reviews)).main.run(cx);
  assert.deepEqual(withdrawn.filter((tag) => tag.startsWith("result:")).sort(), ["result:d1", "result:d2"], "lead row");

  post(task("r1"));
  inbox.enterRun(goal, "r1");
  assert.deepEqual([...withdrawn].sort(), ["batch:g1", "result:r1"], "opening the run on a task");

  fake.stored["relevo.goals.scope"] = null;
  post(task("r1"));
  inbox.nav = [{ id: "goal-g1" }];
  inbox.sel = null;
  inbox.nextGoal(cx);
  assert.deepEqual(withdrawn, ["batch:g1"], "next run");
  inbox.close();
});

// 4. Single-copy click routing
test("Relevo coordinator subscribes once to nextSystemNotificationClick, routes valid tags, ignores invalid ones, and survives errors", async () => {
  const { withdrawn } = installNative();
  let nextResolve = null;
  let callsCount = 0;
  setFakeCap("nextSystemNotificationClick", () => {
    callsCount++;
    return new Promise((resolve) => { nextResolve = resolve; });
  });

  // Non-coordinator roles must NOT subscribe
  fake.props = { role: "inbox" };
  const inboxView = new Relevo();
  const cxInbox = fakeCx();
  inboxView.init(fake.props, cxInbox);
  assert.equal(callsCount, 0);
  await inboxView.close(cxInbox);

  fake.props = { role: "accounts", syntheticPreview: true };
  const previewView = new Relevo();
  const cxPrev = fakeCx();
  previewView.init(fake.props, cxPrev);
  assert.equal(callsCount, 0);
  await previewView.close(cxPrev);

  // Coordinator role subscribes once
  fake.props = { role: "accounts" };
  const view = new Relevo();
  const cx = fakeCx();
  const routedCommands = [];
  const origCommand = view.command.bind(view);
  view.command = (name, c) => {
    routedCommands.push(name);
    if (name === "boom") throw Error("simulated command error");
    return origCommand(name, c);
  };
  view.init(fake.props, cx);
  await flush();
  assert.equal(callsCount, 1);

  const deliver = async (tag) => {
    const r = nextResolve;
    nextResolve = null;
    r({ tag });
    await flush();
  };

  // Click on tag never posted by this copy still withdraws and routes
  await deliver("agent:t1");
  assert.deepEqual(withdrawn.splice(0), ["agent:t1"]);
  assert.deepEqual(fake.runs.at(-1), ["agent.focus", { terminal: "t1" }]);

  await deliver("review:acme/app#42");
  assert.deepEqual(withdrawn.splice(0), ["review:acme/app#42"]);
  assert.deepEqual(fake.runs.at(-1), ["layout.show", { id: "panel" }]);

  await deliver("pr:acme/app#42:ci");
  assert.deepEqual(withdrawn.splice(0), ["pr:acme/app#42:ci"]);
  assert.equal(routedCommands.at(-1), "panel-reviews");

  await deliver("merged:acme/app#42");
  assert.equal(routedCommands.at(-1), "panel-reviews");

  await deliver("result:t1");
  assert.equal(routedCommands.at(-1), "reveal-result-t1");

  await deliver("batch:g1");
  assert.equal(routedCommands.at(-1), "workflow-g1");

  await deliver("quota-handoff:work.5h");
  assert.equal(routedCommands.at(-1), "handoff-from-work");
  await deliver("quota-wait:work.5h");
  assert.equal(routedCommands.at(-1), "wait-from-work");
  await deliver("quota-usage:work.5h");
  assert.equal(routedCommands.at(-1), "account-usage");

  // Malformed and non-string tags are ignored without withdrawing or routing
  const runCountBefore = fake.runs.length;
  const cmdCountBefore = routedCommands.length;
  withdrawn.splice(0);
  await deliver("agent:bad;rm");
  await deliver({});
  await deliver("foreign-mod:item");
  assert.deepEqual(withdrawn, [], "unvalidated or non-string tags must not reach withdrawSystemNotification");
  assert.equal(fake.runs.length, runCountBefore);
  assert.equal(routedCommands.length, cmdCountBefore);

  // Valid non-action quota tag still withdraws without routing a command
  await deliver("quota:work.5h");
  assert.deepEqual(withdrawn.splice(0), ["quota:work.5h"]);
  assert.equal(fake.runs.length, runCountBefore);
  assert.equal(routedCommands.length, cmdCountBefore);
  assert.equal(isRelevoTag("quota:work.5h"), true);
  assert.equal(isRelevoTag("agent:bad;rm"), false);
  withdrawTag({});
  withdrawTag("foreign-mod:item");
  assert.deepEqual(withdrawn, []);

  // Throwing handler does not break subsequent clicks
  const origHandle = view.handleNotificationClick.bind(view);
  let threw = false;
  view.handleNotificationClick = (tag, c) => {
    if (tag === "agent:throw-once" && !threw) { threw = true; throw Error("handler boom"); }
    return origHandle(tag, c);
  };
  await deliver("agent:throw-once");
  await deliver("agent:t2");
  assert.deepEqual(fake.runs.at(-1), ["agent.focus", { terminal: "t2" }]);

  // View close freezes pending click promise cleanly
  const runsBeforeClose = fake.runs.length;
  const pending = nextResolve;
  cx.dispose();
  await view.close(cx);
  pending?.({ tag: "agent:after-close" });
  await flush();
  assert.equal(fake.runs.length, runsBeforeClose);
});

test("rejecting or null/undefined-resolving nextSystemNotificationClick exits the listener loop cleanly", async () => {
  for (const makeNext of [
    () => Promise.reject(Error("closed")),
    () => Promise.resolve(null),
    () => Promise.resolve(undefined),
  ]) {
    resetFake();
    let attempts = 0;
    setFakeCap("nextSystemNotificationClick", () => {
      attempts++;
      if (attempts > 5) throw Error("infinite spin detected");
      return makeNext();
    });
    fake.props = { role: "accounts" };
    const view = new Relevo();
    const cx = fakeCx();
    view.init(fake.props, cx);
    await flush();
    assert.equal(attempts, 1);
    await view.close(cx);
  }
});

test("dismissing a legacy banner while findTools() is pending prevents spawning the dismissed alert", async () => {
  fake.window = { active: false };
  const toolResolvers = [];
  fake.exec = (cmd) => {
    if (cmd === "sh") return new Promise((resolve) => { toolResolvers.push(resolve); });
    return null;
  };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];

  const aw = new AgentWatch();
  aw.tick();
  fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix" }];
  aw.tick();
  assert.equal(toolResolvers.length, 1, "legacy banner should be awaiting findTools()");

  // Dismiss while findTools() is still pending, then settle every pending findTools() call
  assert.equal(dismissPosted("agent:t1"), true);
  while (toolResolvers.length) {
    toolResolvers.shift()({ stdout: "/opt/bin/terminal-notifier\n/opt/bin/herdr-app\n" });
  }
  await flush();
  assert.equal(calls(/^\/opt\/bin\/terminal-notifier -title/).length, 0, "dismissed legacy banner must not resurrect");
  assert.equal(calls(/^osascript /).length, 0);
});

test("a lookup lost with the view that closed doesn't hold back later legacy banners", async () => {
  fake.window = { active: false };
  let lookups = 0;
  fake.exec = (cmd) => (cmd !== "sh" ? null : ++lookups === 1 ? new Promise(() => {}) : { stdout: "\n\n" });
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #1", repo: "acme/app" }], () => "all");
  prAlerts([{ kind: "ci-failed", title: "CI failed · web #2", repo: "acme/web" }], () => "all");
  await flush();
  assert.equal(calls(/^osascript [^]*web #2/).length, 1);
});

// 5. Fallback without the native API
test("without systemNotify, AgentWatch and prAlerts preserve terminal-notifier and osascript fallback", async () => {
  fake.window = { active: false };
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: "/opt/bin/terminal-notifier\n/opt/bin/herdr-app\n" } : null);
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];

  const aw = new AgentWatch();
  aw.tick();
  fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix" }];
  aw.tick();
  await flush();
  assert.match(calls(/^\/opt\/bin\/terminal-notifier -title/)[0], /-group relevo-t1/);

  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  aw.tick();
  await flush();
  assert.equal(calls(/terminal-notifier -remove relevo-t1/).length, 1);

  resetFake();
  resetAlertsForTest();
  fake.window = { active: false };
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #1", repo: "acme/app" }], () => "all");
  await flush();
  assert.equal(calls(/^osascript /).length, 1);
});

// 6. .blur() regression tests
test("ReviewDiff blurs input and search states before clearing or releasing them", async () => {
  const makeReview = () => {
    const v = new ReviewDiff();
    const cx = fakeCx();
    v.init({}, cx);
    v.key = "/synthetic";
    v.open = { path: "a.js" };
    v.files = [v.open, { path: "b.js" }];
    v.hashes = new Map([["a.js", "aaa"], ["b.js", "bbb"]]);
    v.rows = diffRows(["@@ -1,1 +1,2 @@", " first", "+second"]);
    return { v, cx };
  };

  // cancelEdit
  let { v, cx } = makeReview();
  v.edit("file", cx);
  v.cancelEdit(cx);
  assert.ok(v.input.blurs >= 1, "cancelEdit must blur input");
  v.close();

  // closeSearch
  ({ v, cx } = makeReview());
  v.openSearch(cx);
  v.closeSearch(cx);
  assert.ok(v.search.blurs >= 1, "closeSearch must blur search");
  v.close();

  // showAbout
  ({ v, cx } = makeReview());
  v.edit("file", cx);
  v.showAbout(cx);
  assert.ok(v.input.blurs >= 1, "showAbout must blur input");
  v.close();

  // setScope
  ({ v, cx } = makeReview());
  v.edit("file", cx);
  v.setScope("staged", cx);
  assert.ok(v.input.blurs >= 1, "setScope must blur input");
  v.close();

  // pick (switching file while editing)
  ({ v, cx } = makeReview());
  v.edit("file", cx);
  await v.pick({ path: "b.js" }, cx);
  assert.ok(v.input.blurs >= 1, "pick must blur input when switching file");
  v.close();

  // save (!ok branch when target row disappeared)
  ({ v, cx } = makeReview());
  v.edit({ start: 1, end: 1 }, cx);
  v.rows = [];
  v.save(cx);
  assert.ok(v.input.blurs >= 1, "save !ok branch must blur input");
  v.close();

  // close blurs before release
  ({ v, cx } = makeReview());
  const order = [];
  const origInputBlur = v.input.blur.bind(v.input);
  const origSearchBlur = v.search.blur.bind(v.search);
  v.input.blur = () => { order.push("input.blur"); origInputBlur(); };
  v.input.release = () => { order.push("input.release"); };
  v.search.blur = () => { order.push("search.blur"); origSearchBlur(); };
  v.search.release = () => { order.push("search.release"); };
  v.close();
  assert.ok(order.indexOf("input.blur") >= 0 && order.indexOf("input.blur") < order.indexOf("input.release"));
  assert.ok(order.indexOf("search.blur") >= 0 && order.indexOf("search.blur") < order.indexOf("search.release"));
});

test("ReviewDiff gives the keyboard back to its pane when an open edit goes away on its own", async () => {
  const ways = {
    save: (v, cx) => { v.rows = []; v.save(cx); },
    pick: (v, cx) => v.pick({ path: "b.js" }, cx),
    showAbout: (v, cx) => v.showAbout(cx),
    setScope: (v, cx) => v.setScope("staged", cx),
  };
  for (const [name, leave] of Object.entries(ways)) {
    for (const inUse of [true, false]) {
      const v = new ReviewDiff(), cx = fakeCx();
      let focused = 0;
      v.init({}, cx);
      v.focus = { focus() { focused++; }, is_focused: () => false, release() {} };
      Object.assign(v, { key: "/synthetic", pane: "p1", open: { path: "a.js" }, rows: diffRows(["@@ -1,1 +1,2 @@", " first", "+second"]) });
      fake.focused = { pane: inUse ? "p1" : "p2" };
      v.edit({ start: 1, end: 1 }, cx);
      await leave(v, cx);
      assert.deepEqual([v.editing, focused], [null, inUse ? 1 : 0], `${name}, ${inUse ? "in use" : "another pane in use"}`);
      v.close();
    }
  }
});

test("touched modal and drawer files call .blur?.() before every non-FocusHandle .release()", () => {
  const files = [
    "mods/relevo/review.js",
    "mods/relevo/goals-editor.js",
    "mods/relevo/dispatch.js",
    "mods/relevo/sessions.js",
    "mods/relevo/replies.js",
    "mods/relevo/deep-review-dialog.js",
    "mods/relevo/shortcut-help.js",
    "mods/relevo/panelbar.js",
    "mods/relevo/settings.js",
    "mods/relevo-files/actions.js",
    "mods/relevo-spaces/main.js",
  ];
  for (const rel of files) {
    const lines = readFileSync(`${REPO_ROOT}${rel}`, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!/\.release(?:\?\.)?\(\)/.test(line)) continue;
      if (/\bthis\.(h|focus)\??\.release(?:\?\.)?\(\)/.test(line) && !/\b(input|search|words|queryInput|issueRef|model|field|s|f)\??\.release(?:\?\.)?\(\)/.test(line)) continue;
      const windowText = `${lines[i - 1] ?? ""}\n${line}`;
      assert.match(windowText, /\.blur\?\.\(\)/, `${rel}:${i + 1} calls .release() without .blur?.()`);
    }
  }
});
