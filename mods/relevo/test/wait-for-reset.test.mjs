// End-to-end coverage for "wait-for-reset" quota strategy, Wait action on alerts/cards, and wait lifecycle.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, setFakeCap } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";
import * as timeMod from "../lib/time.js";
import * as routingMod from "../lib/quota-routing.js";
import { limitQuota, limitResetAt, limitWait } from "../lib/limit-wait.js";

const { accountOf, pickAccount, withRoom, toggleRoutingPause } = await import("../accounts.js");
const { quotaAlerts, AgentWatch, resetAlertsForTest } = await import("../alerts.js");
const { deepReviewers, startDeepReview } = await import("../deep-review.js");
const { DeepReviewDialog } = await import("../deep-review-dialog.js");
const { runAccountsFor } = await import("../workflow-runs.js");
const { Sidebar } = await import("../sidebar.js");
const { AccountStatus } = await import("../account-status.js");
const handoffMod = await import("../handoff.js");
const { Inbox } = await import("../inbox.js");
const { accountFor } = await import("../context.js");
const { ACCOUNTS, FALLBACK } = await import("../config.js");

const repo = "someone/app", own = accountFor(repo), other = FALLBACK.find((k) => k !== own);

beforeEach(() => {
  resetFake();
  resetAlertsForTest();
  localStorage.removeItem("since");
  localStorage.removeItem("launched");
  fake.focused = { pane: "p1", cwd: "/home/test/code/app" };
  fake.panes = [{ pane: "p1", terminal: "t1", cwd: "/home/test/code/app", branch: "feat/x" }];
});

test("time helpers: clock formats same-day, weekday, 6d+/same-weekday DST-safely; resumesLabel tells <=24h from >24h", () => {
  const { clock, resumesLabel, fromClaude } = timeMod;
  assert.equal(typeof resumesLabel, "function");
  assert.equal(typeof fromClaude, "function");

  const ref = new Date(2026, 2, 1, 12, 0, 0).getTime() / 1000; // Sun Mar 1 2026 12:00 local
  const sameDay = new Date(2026, 2, 1, 15, 40, 0).getTime() / 1000;
  const nextDayEarly = new Date(2026, 2, 2, 0, 10, 0).getTime() / 1000; // Mon Mar 2 00:10 (<24h)
  const threeDays = new Date(2026, 2, 4, 15, 40, 0).getTime() / 1000; // Wed Mar 4 15:40 (>24h)
  const sevenDaysDst = new Date(2026, 2, 8, 15, 40, 0).getTime() / 1000; // Sun Mar 8 15:40 (DST jump: 6d 23h in US)

  assert.equal(clock(sameDay, ref), "15:40");
  assert.equal(clock(nextDayEarly, ref), "Mon 00:10");
  assert.equal(clock(threeDays, ref), "Wed 15:40");
  assert.equal(clock(sevenDaysDst, ref), "Mar 8 15:40");

  assert.equal(resumesLabel(sameDay, ref), "resumes at 15:40");
  assert.equal(resumesLabel(nextDayEarly, ref), "resumes Mon 00:10");
  assert.equal(resumesLabel(threeDays, ref), "resets Wed 15:40 · needs you then");
  assert.equal(resumesLabel(sevenDaysDst, ref), "resets Mar 8 15:40 · needs you then");

  const parsed = fromClaude({
    updated: ref - 60,
    rate_limits: {
      five_hour: { used_percentage: 98, resets_at: ref + 1200 },
      seven_day: { used_percentage: 42, resets_at: ref + 3 * 86400 },
    },
  }, ref);
  assert.equal(parsed.h5.pct, 98);
  assert.equal(parsed.h5.resets, ref + 1200);
  assert.equal(parsed.d7.pct, 42);
});

test("routing helpers: wait-for-reset strategy, limitResetAt, shouldPreferWait, and limitWait", () => {
  const {
    QUOTA_STRATEGIES, NEAR_RESET_MINUTES, AUTO_RESUME_MAX_SECONDS,
    isResetNear, shouldPreferWait, rankAlternates, bestAlternate,
  } = routingMod;

  assert.deepEqual(QUOTA_STRATEGIES, ["least-used", "expiring-first", "wait-for-reset"]);
  assert.equal(NEAR_RESET_MINUTES, 30);
  assert.equal(AUTO_RESUME_MAX_SECONDS, 24 * 3600);

  const now = 1_700_000_000;
  // Both 5h (20m) and 7d (3d) at 100%: uses latest (3d), not 20m.
  assert.equal(limitResetAt({
    h5: { pct: 100, resets: now + 20 * 60 },
    d7: { pct: 100, resets: now + 3 * 86400 },
  }, now), now + 3 * 86400);

  // Only 5h at 100%: uses 5h.
  assert.equal(limitResetAt({
    h5: { pct: 100, resets: now + 20 * 60 },
    d7: { pct: 40, resets: now + 3 * 86400 },
  }, now), now + 20 * 60);

  // Both at 96%: prefers 5h when within 24h.
  assert.equal(limitResetAt({
    h5: { pct: 96, resets: now + 45 * 60 },
    d7: { pct: 96, resets: now + 3 * 86400 },
  }, now), now + 45 * 60);

  // No window near its limit: no reset to wait for.
  assert.equal(limitResetAt({
    h5: { pct: 40, resets: now + 45 * 60 },
    d7: { pct: 20, resets: now + 3 * 86400 },
  }, now), null);

  assert.equal(isResetNear(now + 20 * 60, now), true);
  assert.equal(isResetNear(now + 45 * 60, now), false);
  assert.equal(shouldPreferWait({ strategy: "least-used", resetsAt: now + 20 * 60, now }), true);
  assert.equal(shouldPreferWait({ strategy: "least-used", resetsAt: now + 3 * 86400, now }), false);
  assert.equal(shouldPreferWait({ strategy: "least-used", resetsAt: null, now }), false);
  assert.equal(shouldPreferWait({ strategy: "wait-for-reset", resetsAt: now + 3 * 86400, now }), true);
  assert.equal(shouldPreferWait({ strategy: "wait-for-reset", resetsAt: null, now }), false);
  assert.equal(shouldPreferWait({ strategy: "wait-for-reset", resetsAt: now - 1, now }), false);

  // rankAlternates / bestAlternate return empty / null for wait-for-reset.
  const quotas = { a: { h5: { pct: 99 } }, b: { h5: { pct: 10 } } };
  assert.deepEqual(rankAlternates("a", ["b"], quotas, { strategy: "wait-for-reset", now }), []);
  assert.equal(bestAlternate("a", ["b"], quotas, { strategy: "wait-for-reset", now }), null);

  // A wait is over a minute after its reset, on the next turn, and without a reset at all.
  const waits = (wait, at = {}, labels = {}) => limitWait({ "agent.stop": "rate_limit", "relevo.wait-reset": wait, ...labels }, { status: "done", turn: 3, now, ...at });
  assert.equal(waits(`0:${now}:3`).kind, "over");
  const known = `${now + 600}:${now - 60}:3`;
  assert.deepEqual([waits(known).kind, waits(known).label], ["waiting", known]);
  assert.equal(waits(known, { now: now + 660 }).kind, "over");
  assert.equal(waits(known, { turn: 4 }).kind, "over");
  assert.equal(waits(known, { status: "working" }).kind, "over");
  assert.equal(waits(known, { status: "blocked" }).kind, "asks");
  // The hook ends a wait when Claude can't go on by itself, so a label beside that note is a newer choice.
  assert.match(waits(known, {}, { "agent.resume": "disabled" }).says, /needs you then$/);

  // A window that filled after the wait began says when it ends; seconds of drift are no change.
  const fills = (resets, pct = 100) => waits(known, { quota: { h5: { pct: 97, resets: now + 600 }, d7: { pct, resets } } }).resetsAt;
  assert.equal(fills(now + 86400), now + 86400);
  assert.equal(fills(now + 86400, 96), now + 600);
  assert.equal(fills(now + 630), now + 600);

  // An agent that went on keeps the Fable note until its next stop.
  const fable = { resets: now + 86400 }, q = { h5: { pct: 96, resets: now + 600 } };
  assert.equal(limitResetAt(limitQuota({ "agent.fable": "1", "agent.stop": "rate_limit" }, q, fable), now), now + 86400);
  assert.equal(limitQuota({ "agent.fable": "1", "agent.stop": "" }, q, fable), q);
});

test("wait-for-reset never reroutes any automatic launch caller, while explicit Pause and manual Handoff still work", () => {
  const now = Date.now() / 1000;
  const fullQ = { h5: { pct: 98, resets: now + 3600 }, d7: { pct: 40, resets: now + 3 * 86400 } };
  const roomyQ = { h5: { pct: 10, resets: now + 3600 }, d7: { pct: 10, resets: now + 3 * 86400 } };
  const quotas = { [own]: fullQ, [other]: roomyQ, codex: fullQ };

  // withRoom & pickAccount stay on own account.
  assert.deepEqual(withRoom(own, quotas, { strategy: "wait-for-reset" }), { key: own, note: null });
  assert.deepEqual(pickAccount(repo, quotas, { strategy: "wait-for-reset" }), { key: own, note: null });

  // Paused account under wait-for-reset still routes via least-used to an open alternate.
  toggleRoutingPause(own);
  const pausedPick = withRoom(own, quotas, { strategy: "wait-for-reset" });
  assert.equal(pausedPick.key, other);
  assert.match(pausedPick.note, /routing paused — using/);
  toggleRoutingPause(own);

  // deepReviewers keeps own account.
  const revs = deepReviewers(repo, quotas, [{ account: "repo", model: "opus", effort: "high" }], { strategy: "wait-for-reset" });
  assert.deepEqual(revs.map((r) => r.key), [own]);

  // runAccountsFor skips quotaRisk for both saved and unsaved defaults.
  fake.stored["relevo.runs.accounts"] = { executor: own, reviewer: other };
  assert.deepEqual(runAccountsFor("/home/test/code/app", quotas, { strategy: "wait-for-reset" }), { executor: own, reviewer: other });
  fake.stored["relevo.runs.accounts"] = {};
  const defaults = runAccountsFor("/home/test/code/app", { [own]: fullQ, [other]: roomyQ, codex: fullQ }, { strategy: "wait-for-reset" });
  assert.equal(defaults.executor, own);
  assert.notEqual(defaults.reviewer, own);

  // Sidebar.best stays on own (or all[0]) with "Wait for reset · <used>" copy.
  const sidebar = Object.assign(Object.create(Sidebar.prototype), { quota: quotas });
  assert.equal(sidebar.best("/home/test/code/app", { strategy: "wait-for-reset" }), own);
  assert.match(fake.notices.at(-1).body, /^Wait for reset · 5h 98%/);
  assert.equal(sidebar.best("/nowhere", { strategy: "wait-for-reset" }), ACCOUNTS[0].key);

  // DeepReviewDialog.quotaAdvice suggests no alternate under wait-for-reset.
  const dlg = Object.assign(Object.create(DeepReviewDialog.prototype), {
    pr: { repo }, quotas, rows: [{ account: "repo", model: { value: () => "opus" }, effort: "high", speed: "standard" }],
  });
  const advice = dlg.quotaAdvice({ strategy: "wait-for-reset" });
  assert.equal(advice.length, 1);
  assert.equal(advice[0].alt, null);

  // Manual Handoff popup Enter still picks an open alternate under wait-for-reset.
  fake.props = { role: "handoff", overlay: "ho", terminal: "t1", cwd: "/home/test/code/app", from: own, strategy: "wait-for-reset" };
  const h = new handoffMod.Handoff();
  h.quotas = quotas;
  let picked = null;
  h.go = (to) => { picked = to; };
  h.key({ key: "enter", modifiers: {} }, fakeCx());
  assert.equal(picked, other);
});

test("quotaAlerts: 20m reset prefers Wait, 3d reset under least-used prefers Continue with…, and both 5h+7d full uses 7d", () => {
  const now = new Date(2026, 2, 1, 15, 20, 0).getTime() / 1000;
  const in20m = now + 20 * 60;
  const in3d = now + 3 * 86400;
  const roomy = { h5: { pct: 10, resets: now + 3600 }, d7: { pct: 10, resets: in3d } };

  fake.agents = [{ address: "t1", status: "done" }];
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.account": own, "agent.stop": "rate_limit" } }];

  // 20m reset under least-used -> Wait action with reset time.
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ [own]: { h5: { pct: 96, resets: in20m }, d7: { pct: 40, resets: in3d } }, [other]: roomy }, { now, strategy: "least-used" });
  let notice = fake.notices.at(-1);
  assert.equal(notice.action.name, `relevo.wait-from-${own}`);
  assert.match(notice.body, /Resets 15:40 · Click to wait/);
  assert.doesNotMatch(notice.body, /Reviews/);

  // 3d reset under least-used -> Continue with… action with reset time.
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ [own]: { h5: { pct: 40, resets: in20m }, d7: { pct: 96, resets: in3d } }, [other]: roomy }, { now, strategy: "least-used" });
  notice = fake.notices.at(-1);
  assert.equal(notice.action.name, `relevo.handoff-from-${own}`);
  assert.match(notice.body, /Resets Wed 15:20 · Click to continue on/);

  // Both 5h (20m) and 7d (3d) at 100% under least-used -> uses 3d reset, NOT 20m!
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ [own]: { h5: { pct: 100, resets: in20m }, d7: { pct: 100, resets: in3d } }, [other]: roomy }, { now, strategy: "least-used" });
  notice = fake.notices.at(-1);
  assert.equal(notice.action.name, `relevo.handoff-from-${own}`);
  assert.match(notice.body, /Resets Wed 15:20/);

  // 3d reset under wait-for-reset -> Wait action.
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ [own]: { h5: { pct: 40, resets: in20m }, d7: { pct: 96, resets: in3d } }, [other]: roomy }, { now, strategy: "wait-for-reset" });
  notice = fake.notices.at(-1);
  assert.equal(notice.action.name, `relevo.wait-from-${own}`);
  assert.match(notice.body, /Resets Wed 15:20 · Click to wait/);

  // No agent has stopped yet: nothing can wait. The alert offers another account, or only the reset when that is awaited.
  fake.agents[0].status = "working";
  fake.terminals[0].labels["agent.stop"] = "";
  for (const strategy of ["least-used", "wait-for-reset"]) {
    fake.stored["relevo.alerted"] = {};
    quotaAlerts({ [own]: { h5: { pct: 96, resets: in20m }, d7: { pct: 40, resets: in3d } }, [other]: roomy }, { now, strategy });
    const waits = strategy === "wait-for-reset";
    assert.equal(fake.notices.at(-1).action.name, waits ? "relevo.account-usage" : `relevo.handoff-from-${own}`);
    assert.match(fake.notices.at(-1).body, waits ? /^Resets 15:40$/ : /^Resets 15:40 · Click to continue/);
  }
});

test("waiting for the reset, the 95% alert comes again with Wait once the limit stops an agent, and goes when it waits", () => {
  const now = Date.now() / 1000, sent = [], gone = [];
  fake.window = { active: false };
  setFakeCap("systemNotify", (n) => { sent.push(n.tag); });
  setFakeCap("withdrawSystemNotification", (tag) => { gone.push(tag); });
  fake.stored["relevo.alerted"] = {};
  const agent = (status, labels = {}) => {
    fake.agents = [{ address: "t1", status, pane: "p1" }];
    fake.terminals = [{ address: "t1", state: "live", turn: 1, labels: { "agent.account": own, ...labels } }];
  };
  const at = (pct) => quotaAlerts({ [own]: { h5: { pct, resets: now + 7200 } } }, { now, strategy: "wait-for-reset" }), watch = new AgentWatch();
  agent("working"); watch.tick(null, now); at(96); at(100);
  assert.deepEqual(sent, [`quota-usage:${own}.5h`]);

  agent("done", { "agent.stop": "rate_limit" });
  assert.equal(watch.tick(null, now), true, "the sidebar alerts at once");
  at(100); at(100);
  assert.deepEqual(sent.filter((tag) => tag.startsWith("quota")), [`quota-usage:${own}.5h`, `quota-wait:${own}.5h`]);
  assert.equal(fake.notices.at(-1).action.name, `relevo.wait-from-${own}`);
  assert.deepEqual(gone, [`quota-usage:${own}.5h`]);

  agent("done", { "agent.stop": "rate_limit", "relevo.wait-reset": `${Math.round(now) + 7200}:${Math.round(now)}:1` });
  assert.equal(watch.tick(null, now), false);
  assert.deepEqual(gone.slice(1).sort(), ["agent:t1", `quota-wait:${own}.5h`]);
  at(100);
  assert.equal(sent.filter((tag) => tag.startsWith("quota")).length, 2);
});

test("a blocked account waits for no reset: new work moves, and its alert offers another account", () => {
  const now = Date.now() / 1000, blocked = { h5: { pct: 100, resets: now + 600 }, blocked: { reason: "workspace out of credits" } };
  const quotas = { [own]: blocked, [other]: { h5: { pct: 10 } } }, strategy = "wait-for-reset";
  fake.agents = [{ address: "t1", status: "done" }];
  fake.terminals = [{ address: "t1", state: "live", labels: { "agent.account": own, "agent.stop": "rate_limit" } }];
  assert.equal(limitResetAt(blocked, now), null);
  assert.equal(withRoom(own, quotas, { strategy }).key, other);
  assert.equal(Object.assign(Object.create(Sidebar.prototype), { quota: quotas }).best("/home/test/code/app", { strategy }), other);
  assert.notEqual(runAccountsFor("/home/test/code/app", quotas, { strategy }).executor, own);
  fake.stored["relevo.alerted"] = {};
  quotaAlerts(quotas, { now, strategy });
  assert.equal(fake.notices.at(-1).action.name, `relevo.handoff-from-${own}`);
  assert.match(fake.notices.at(-1).body, /^Click to continue on/);
  const all = Object.fromEntries(ACCOUNTS.map((a) => [a.key, blocked]));
  assert.deepEqual(deepReviewers(repo, all, [{ account: "repo", model: "opus" }], { strategy }), []);
});

test("waitFrom finds an unfocused agent the limit stopped, leaves one at work, never types, and AccountStatus dispatches before dismiss", async () => {
  const now = Math.floor(Date.now() / 1000);
  const in20m = now + 20 * 60;
  const quotas = { [own]: { updated: now, h5: { pct: 100, resets: in20m }, d7: { pct: 30, resets: now + 3 * 86400 } } };

  // Unfocused done rate-limited agent.
  fake.agents = [{ address: "t1", status: "done", focused: false, pane: "p1", space: "sp1", tab_name: "app" }];
  fake.terminals = [{ address: "t1", state: "live", turn: 4, labels: { "agent.account": own, "agent.stop": "rate_limit" } }];
  assert.deepEqual(handoffMod.waitTargets(own).map((k) => k.address), ["t1"]);

  await handoffMod.waitFrom(own, quotas);
  assert.ok(fake.execs.some((cmd) => cmd.startsWith(`hc label t1 relevo.wait-reset=${in20m}:`) && cmd.endsWith(":4")), fake.execs.join("\n"));
  assert.equal(fake.execs.some((cmd) => /^hc (send|keys)\b/.test(cmd)), false, "never types into terminal");

  // No reset ahead: nothing to wait for.
  fake.execs.length = 0;
  await handoffMod.waitFrom(own, { [own]: { h5: null, d7: { pct: 30, resets: now + 3 * 86400 } } });
  fake.agents = [{ address: "t2", status: "working", focused: false, pane: "p2", space: "sp1", tab_name: "app" }];
  fake.terminals = [{ address: "t2", state: "live", turn: 2, labels: { "agent.account": own } }];
  await handoffMod.waitFrom(own, quotas);
  assert.deepEqual(fake.execs.filter((c) => c.startsWith("hc ")), []);

  // AccountStatus dispatches relevo.wait-from-<key> BEFORE dismiss().
  fake.agents = [{ address: "t1", status: "done", focused: false, pane: "p1", space: "sp1", tab_name: "app" }];
  fake.terminals = [{ address: "t1", state: "live", turn: 4, labels: { "agent.account": own, "agent.stop": "rate_limit" } }];
  fake.props = { overlay: "account-popup" };
  const view = new AccountStatus();
  view.detail = true;
  view.quota = quotas;
  const order = [];
  const origDismiss = view.dismiss.bind(view);
  view.dismiss = () => { order.push("dismiss"); origDismiss(); };
  const tree = view.render();
  assert.equal(text(find(tree, `acct-action-${own}`)), "1 Wait");
  fake.runs.length = 0;
  click(find(tree, `acct-action-${own}`), fakeCx());
  assert.deepEqual(fake.runs.map(([name]) => name), [`relevo.wait-from-${own}`]);
  assert.deepEqual(order, ["dismiss"]);
  assert.deepEqual(fake.closedOverlays, ["account-popup"]);
});

test("AgentWatch suppresses finished/needs-you banners while an agent waits, and alerts when its wait passes", async () => {
  fake.window = { active: false };
  fake.exec = (cmd) => (cmd === "sh" ? { code: 0, stdout: "/usr/bin/terminal-notifier\n/usr/bin/herdr-app\n" } : { code: 0, stdout: "" });
  const now = 1_700_000_000;
  const watch = new AgentWatch();

  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "api" }];
  fake.terminals = [{ address: "t1", state: "live", turn: 3, labels: {} }];
  watch.tick(null, now);
  await flush();

  fake.agents = [{ address: "t1", status: "done", pane: "p1", tab_name: "api" }];
  fake.terminals = [{ address: "t1", state: "live", turn: 3, labels: { "agent.stop": "rate_limit", "relevo.wait-reset": `${now + 600}:${now}:3` } }];
  watch.tick(null, now + 20);
  await flush();
  assert.equal(fake.execs.some((c) => c.includes("terminal-notifier") && c.includes("-title")), false);

  watch.tick(null, now + 700);
  await flush();
  assert.ok(fake.execs.some((c) => c.includes("terminal-notifier") && c.includes("api needs you")), fake.execs.join("\n"));
});

// Runs the labels Reviews and the alerts set, and answers its git questions.
const labelling = (cmd, args) => {
  const line = args.join(" ");
  if (cmd === "git" && line.includes("--show-toplevel")) return { code: 0, stdout: "/home/test/code/app\n" };
  if (cmd === "git" && line.includes("remote get-url origin")) return { code: 0, stdout: "https://github.com/someone/app.git\n" };
  if (cmd === "git" && line.includes("--shortstat")) return { code: 0, stdout: "" };
  if (cmd === "hc" && args[0] === "label") {
    const term = fake.terminals.find((k) => k.address === args[1]);
    if (term) {
      term.labels ??= {};
      for (const pair of args.slice(2)) {
        const i = pair.indexOf("=");
        const k = pair.slice(0, i), v = pair.slice(i + 1);
        if (v) term.labels[k] = v;
        else delete term.labels[k];
      }
    }
    return { code: 0, stdout: "" };
  }
  return { code: 0, stdout: "" };
};

test("Inbox: Wait action, PR-tab wait, expiry, and Stop waiting", async () => {
  const now = Math.floor(Date.now() / 1000);
  const in20m = now + 20 * 60;
  const in3d = now + 3 * 86400;

  fake.exec = labelling;

  fake.agents = [
    { address: "t1", status: "done", pane: "p1", tab: "tb1", tab_name: "app", space: "sp1", space_name: "app" },
    { address: "t2", status: "done", pane: "p2", tab: "tb2", tab_name: "other", space: "sp2", space_name: "other" },
  ];
  fake.panes = [
    { pane: "p1", terminal: "t1", cwd: "/home/test/code/app", branch: "feat/a" },
    { pane: "p2", terminal: "t2", cwd: "/home/test/code/other", branch: "feat/b" },
  ];
  fake.terminals = [
    { address: "t1", state: "live", turn: 3, labels: { "agent.account": own, "agent.stop": "rate_limit" } },
    { address: "t2", state: "live", turn: 4, labels: { "agent.account": other, "agent.stop": "rate_limit" } },
  ];
  fake.stored["relevo.quota.api"] = {
    [own]: { updated: now, rate_limits: { five_hour: { used_percentage: 100, resets_at: in20m }, seven_day: { used_percentage: 20, resets_at: in3d } } },
    [other]: { updated: now, rate_limits: { five_hour: { used_percentage: 20, resets_at: in20m }, seven_day: { used_percentage: 100, resets_at: in3d } } },
  };

  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  inbox.scanLocal(cx);
  await flush();

  let tree = inbox.render(cx);
  // t1 (20m reset) has Wait primary; t2 (3d reset) has Continue with… primary and Wait secondary when selected.
  assert.ok(find(tree, "wait-t1"), "20m reset makes Wait primary");
  assert.ok(find(tree, "handoff-t2"), "3d reset keeps Continue with… primary");
  inbox.sel = "in-t2";
  tree = inbox.render(cx);
  assert.ok(find(tree, "wait-t2"), "3d reset offers Wait alongside Continue with…");

  // Click Wait on t1 -> moves to In flight, clears relevo.reasons, never types.
  inbox.sel = "in-t1";
  click(find(inbox.render(cx), "wait-t1"), cx);
  await flush();
  tree = inbox.render(cx);
  assert.equal(text(find(tree, "leg-me")), "NEEDS ME 1");
  assert.equal(text(find(tree, "leg-flight")), "IN FLIGHT 1");
  assert.equal(fake.stored["relevo.reasons"]?.t1, undefined);
  const saysOf = (address) => inbox.local.find((i) => i.agent.address === address)?.reason ?? "";
  assert.match(saysOf("t1"), /^resumes /);
  assert.equal(fake.execs.some((c) => /^hc (send|keys)\b/.test(c)), false);

  // Stop waiting returns t1 to Needs me.
  inbox.sel = "in-t1";
  click(find(inbox.render(cx), "stop-wait-t1"), cx);
  await flush();
  tree = inbox.render(cx);
  assert.equal(text(find(tree, "leg-me")), "NEEDS ME 2");

  fake.terminals[0].labels["relevo.wait-reset"] = `${in20m}:${now}:3`;
  // PR-tab agent with active wait keeps its card, so the wait can be stopped.
  fake.stored["relevo.launched"] = { "https://github.com/someone/app/pull/1": { tab: "app", at: now - 10 } };
  inbox.scanLocal(cx);
  await flush();
  assert.equal(inbox.local.find((i) => i.agent.address === "t1")?.kind, "waiting-reset");
  inbox.sel = "in-t1";
  assert.ok(find(inbox.render(cx), "stop-wait-t1"));
  assert.ok(find(inbox.render(cx), "handoff-t1"));
  delete fake.stored["relevo.launched"];

  // Expired wait wakes watchLive, clears label, returns card to Needs me.
  fake.terminals[0].labels["relevo.wait-reset"] = `${now - 120}:${now - 600}:3`;
  cx.fire(1500);
  await flush();
  assert.equal(fake.terminals[0].labels["relevo.wait-reset"], undefined);
  assert.equal(inbox.local.find((i) => i.agent.address === "t1")?.kind, "stopped");
  inbox.close();
});

// One agent per entry, each in its own tab and folder, all on the repo's account.
function stage(list, limits = null) {
  const now = Math.floor(Date.now() / 1000);
  fake.exec = labelling;
  fake.agents = list.map(({ address, status = "done" }) => ({ address, status, pane: `p-${address}`, tab: `tb-${address}`, tab_name: address, space: "sp1", space_name: "app" }));
  fake.panes = list.map(({ address }) => ({ pane: `p-${address}`, terminal: address, cwd: `/home/test/code/${address}`, branch: "feat/a" }));
  fake.terminals = list.map(({ address, labels }) => ({ address, state: "live", turn: 1, labels: { "agent.account": own, "agent.stop": "rate_limit", ...labels } }));
  if (limits) fake.stored["relevo.quota.api"] = { [own]: { updated: now, rate_limits: limits(now) } };
  return now;
}
async function reviews() {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  const scan = async () => { inbox.scanLocal(cx); await flush(); };
  await scan();
  const card = (address) => inbox.local.find((i) => i.agent.address === address);
  return { inbox, cx, scan, card, labels: (address) => fake.terminals.find((k) => k.address === address).labels };
}
const window5h = (pct, minutes) => (now) => ({ five_hour: { used_percentage: pct, resets_at: now + minutes * 60 } });

test("Wait holds after auto-resume was off, and says the agent needs you at the reset", async () => {
  stage([{ address: "t1", labels: { "agent.resume": "disabled" } }], window5h(100, 20));
  const { inbox, cx, scan, card } = await reviews();
  inbox.setWaitReset(card("t1"), true, cx);
  await flush(); await scan(); await scan();
  assert.equal(card("t1").kind, "waiting-reset");
  assert.match(card("t1").reason, /needs you then$/);
  inbox.close();
});

test("a stopped card names no reset when no window is near its limit", async () => {
  stage([{ address: "t1" }], (now) => ({ five_hour: { used_percentage: 100, resets_at: now - 120 }, seven_day: { used_percentage: 40, resets_at: now + 3 * 86400 } }));
  const { inbox, card } = await reviews();
  assert.equal(card("t1").resetsAt, null);
  assert.doesNotMatch(card("t1").reason, /resets/);
  inbox.close();
});

test("another machine's waiting agent keeps its card", async () => {
  fake.machines = [{ name: "vps", state: "connected" }];
  const now = stage([{ address: "vps/t7" }], window5h(100, 20));
  fake.terminals[0].labels["relevo.wait-reset"] = `${now + 1200}:${now}:1`;
  const { inbox, card } = await reviews();
  assert.equal(card("vps/t7")?.kind, "waiting-reset");
  inbox.close();
});

test("once its reset passed, a stopped agent offers no Wait", async () => {
  const now = stage([{ address: "t1" }], (at) => ({ five_hour: { used_percentage: 100, resets_at: at - 120 }, seven_day: { used_percentage: 40, resets_at: at + 3 * 86400 } }));
  fake.terminals[0].labels["relevo.wait-reset"] = `${now - 120}:${now - 600}:1`;
  const { inbox, card, scan } = await reviews();
  await scan();
  assert.equal(card("t1").kind, "stopped");
  for (const [strategy, first] of [["least-used", "handoff-t1"], ["wait-for-reset", "go-t1"]]) {
    const { main, actions } = inbox.localActions(card("t1"), false, { strategy });
    assert.equal(main.id, first);
    assert.equal(actions.some((a) => a.id === "wait-t1"), false);
  }
  inbox.close();
});

test("a stopped reviewer's card offers Wait and its tab, not another account", async () => {
  stage([{ address: "t1", labels: { "relevo.reviewer-session": "11111111-2222-4333-8444-555555555555" } }], window5h(100, 20));
  const { inbox, cx, scan, card } = await reviews();
  const offers = () => { const { main, actions } = inbox.localActions(card("t1"), false, { strategy: "least-used" }); return [main.id, actions.map((a) => a.id)]; };
  assert.deepEqual(offers(), ["wait-t1", ["wait-t1", "go-t1"]]);
  inbox.setWaitReset(card("t1"), true, cx);
  await flush(); await scan();
  assert.deepEqual(offers(), ["go-t1", ["go-t1", "stop-wait-t1"]]);
  inbox.close();
});

test("a wait takes the window that fills after it began", async () => {
  const limits = (weekly) => (at) => ({ five_hour: { used_percentage: 97, resets_at: at + 1200 }, seven_day: { used_percentage: weekly, resets_at: at + 3 * 86400 } });
  const now = stage([{ address: "t1" }], limits(90));
  const { inbox, cx, scan, card, labels } = await reviews();
  inbox.setWaitReset(card("t1"), true, cx);
  await flush(); await scan();
  assert.equal(card("t1").resetsAt, now + 1200);
  fake.stored["relevo.quota.api"][own].rate_limits = limits(100)(now);
  inbox.loadQuotas(cx);
  await flush(); await scan(); await scan();
  assert.equal(card("t1").resetsAt, now + 3 * 86400);
  assert.ok(labels("t1")["relevo.wait-reset"].startsWith(`${now + 3 * 86400}:`));
  inbox.close();
});

test("an agent that asks something alerts while it has a wait", async () => {
  fake.window = { active: false };
  const now = 1_700_000_000, banners = () => fake.execs.filter((c) => c.includes("terminal-notifier") && c.includes("-title"));
  stage([{ address: "t1", status: "working", labels: { "agent.stop": "" } }]);
  fake.exec = (cmd) => (cmd === "sh" ? { code: 0, stdout: "/usr/bin/terminal-notifier\n/usr/bin/herdr-app\n" } : { code: 0, stdout: "" });
  const watch = new AgentWatch();
  watch.tick(null, now);
  Object.assign(fake.terminals[0].labels, { "agent.stop": "rate_limit", "relevo.wait-reset": `${now + 600}:${now}:1` });
  fake.agents[0].status = "blocked";
  watch.tick(null, now + 1);
  await flush();
  assert.match(banners().join("\n"), /t1 needs you/);
});

test("Wait marks every agent the limit stopped, once, and only agents whose hook reports a stop", async () => {
  const now = stage([{ address: "t1" }, { address: "t2" }, { address: "t3", status: "working", labels: { "agent.stop": "" } }]);
  const quotas = { [own]: { h5: { pct: 100, resets: now + 1200 } } }, marked = () => fake.execs.filter((c) => c.startsWith("hc label")).map((c) => c.split(" ")[2]);
  await handoffMod.waitFrom(own, quotas);
  assert.deepEqual(marked(), ["t1", "t2"]);
  fake.execs.length = 0;
  await handoffMod.waitFrom(own, quotas);
  assert.deepEqual(marked(), []);

  fake.agents = [{ address: "t9", status: "working" }];
  fake.terminals = [{ address: "t9", agent: "codex", state: "live", labels: {} }];
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ codex: { h5: { pct: 96, resets: now + 600 } } }, { now, strategy: "wait-for-reset" });
  assert.equal(fake.notices.at(-1).action.name, "relevo.account-usage");
});

test("a Deep review names the reviewer its limit leaves out, and under wait-for-reset does not start", async () => {
  const at = Math.floor(Date.now() / 1000) + 3 * 86400, pr = { repo, number: 7, url: "https://github.com/someone/app/pull/7", title: "Fix" };
  const window = (pct) => ({ rate_limits: { seven_day: { used_percentage: pct, resets_at: at } } });
  const start = (setup, strategy) => startDeepReview(pr, "/work/app", fakeCx(), setup, { strategy });
  const mine = { account: "repo", model: "opus", effort: "high" }, theirs = { ...mine, account: other };
  fake.stored["relevo.quota.api"] = { [own]: window(100), [other]: window(10) };
  const said = `${accountOf(own).label} is at its limit until ${timeMod.clock(at)}. Quota routing waits for the reset.`;
  await assert.rejects(start([mine, theirs], "wait-for-reset"), { message: said });

  // Elsewhere the rest goes on, and the notice says who is missing.
  fake.stored["relevo.quota.api"] = Object.fromEntries(ACCOUNTS.map((a) => [a.key, window(a.key === other ? 85 : 100)]));
  toggleRoutingPause(other);
  await start([mine, theirs], "least-used").catch(() => {});
  assert.ok(fake.notices.some((n) => n.body === `Without ${accountOf(own).label} is at its limit until ${timeMod.clock(at)}`), JSON.stringify(fake.notices));
  toggleRoutingPause(other);

  // A provider with one account is named too.
  const codex = { account: "codex", model: "", effort: "high" };
  fake.stored["relevo.quota.api"] = { codex: window(95) };
  await assert.rejects(start([codex], "least-used"), /^Error: No reviewer can start: Codex is at 95% /);
  fake.stored["relevo.quota.api"] = { codex: window(100) };
  await assert.rejects(start([codex], "wait-for-reset"), /^Error: Codex is at its limit until .* waits for the reset\.$/);
});

test("in place of a paused account, waiting for the reset picks one with room", () => {
  const fullQ = { h5: { pct: 100, resets: Date.now() / 1000 + 3600 } }, roomyQ = { h5: { pct: 10 } }, third = ACCOUNTS.map((a) => a.key).find((k) => k !== own && k !== other);
  const quotas = Object.fromEntries([...ACCOUNTS.map((a) => a.key), "codex"].map((k) => [k, k === other ? roomyQ : fullQ]));
  toggleRoutingPause(own);
  const sidebar = Object.assign(Object.create(Sidebar.prototype), { quota: quotas });
  assert.equal(sidebar.best("/home/test/code/app", { strategy: "wait-for-reset" }), other);
  fake.stored["relevo.runs.accounts"] = { executor: "codex", reviewer: own };
  assert.deepEqual(runAccountsFor("/home/test/code/app", { ...quotas, ...(third ? { [third]: fullQ } : {}) }, { strategy: "wait-for-reset" }), { executor: "codex", reviewer: other });
  toggleRoutingPause(own);
});
