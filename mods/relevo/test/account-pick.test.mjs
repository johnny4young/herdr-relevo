// Which account a PR skill starts on: the repo's, unless it is nearly out of quota or paused.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { QUOTA_STRATEGIES, bestAlternate, expiringReason, quotaStrategy, rankAlternates } from "../lib/quota-routing.js";

const { pickAccount, withRoom, NEAR_FULL, ROUTING_PAUSED, isRoutingPaused, toggleRoutingPause } = await import("../accounts.js");
const { quotaAlerts } = await import("../alerts.js");
const { deepReviewers } = await import("../deep-review.js");
const { runAccountsFor } = await import("../workflow-runs.js");
const { Sidebar } = await import("../sidebar.js");
const { accountFor } = await import("../context.js");
const { FALLBACK } = await import("../config.js");

const repo = "someone/app", own = accountFor(repo), other = FALLBACK.find((k) => k !== own);
const q = (h5, d7 = 0) => ({ updated: Date.now() / 1000, h5: { pct: h5 }, d7: { pct: d7, resets: Date.now() / 1000 + 86400 } });

beforeEach(resetFake);

test("the repo's own account until it is nearly full", () => {
  assert.deepEqual(pickAccount(repo, { [own]: q(NEAR_FULL - 1) }), { key: own, note: null });
  assert.deepEqual(pickAccount(repo, {}), { key: own, note: null });
});

test("at 98% it moves to the account with the most left, and says why", () => {
  const pick = pickAccount(repo, { [own]: q(98), [other]: q(20) });
  assert.equal(pick.key, other);
  assert.match(pick.note, /is at 98% \(5h\) — using/);
  assert.equal(pickAccount(repo, { [own]: q(10, 95), [other]: q(5) }).key, other, "the weekly window counts too");
});

test("with every other account nearly full too, it stays", () => {
  assert.equal(pickAccount(repo, { [own]: q(98), [other]: q(93) }).key, own);
});

test("quotaStrategy defaults to least-used when unset or invalid", () => {
  assert.deepEqual(QUOTA_STRATEGIES, ["least-used", "expiring-first", "wait-for-reset"]);
  assert.equal(quotaStrategy(undefined), "least-used");
  assert.equal(quotaStrategy({}), "least-used");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "invalid" }), "least-used");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "least-used" }), "least-used");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "expiring-first" }), "expiring-first");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "wait-for-reset" }), "wait-for-reset");
});

test("an account whose windows all ended is unknown, so it never beats a known one", () => {
  const now = 1_700_000_000, ended = { updated: now - 86400, h5: null, d7: null };
  const quotas = { ended, busy: { updated: now, h5: { pct: 60 }, d7: { pct: 50, resets: now + 6 * 86400 } } };
  for (const strategy of ["least-used", "expiring-first"]) {
    assert.equal(bestAlternate("x", ["ended", "busy"], quotas, { strategy, now }).key, "busy");
  }
  assert.deepEqual(bestAlternate("x", ["ended"], quotas, { now }), { key: "ended", room: null });
});

test("expiring-first prefers an account whose weekly quota resets soon over a lower-used one resetting in days", () => {
  const now = 1_700_000_000;
  const quotas = {
    full: { h5: { pct: 100 }, d7: { pct: 80, resets: now + 2 * 86400 } },
    a: { updated: now, h5: { pct: 20 }, d7: { pct: 60, resets: now + 3 * 3600 } },
    b: { updated: now, h5: { pct: 10 }, d7: { pct: 30, resets: now + 6 * 86400 } },
  };
  assert.deepEqual(bestAlternate("full", ["a", "b"], quotas, { now }), { key: "b", room: 70 });
  assert.deepEqual(bestAlternate("full", ["a", "b"], quotas, { strategy: "least-used", now }), { key: "b", room: 70 });
  assert.deepEqual(bestAlternate("full", ["a", "b"], quotas, { strategy: "expiring-first", now }), {
    key: "a", room: 40, reason: "resets in 3h",
  });
});

test("expiringReason formats hours and minutes and stays null when not expiring soon or nearly full", () => {
  const now = 1_700_000_000;
  assert.equal(expiringReason({ d7: { pct: 60, resets: now + 3 * 3600 } }, now), "resets in 3h");
  assert.equal(expiringReason({ d7: { pct: 50, resets: now + 45 * 60 } }, now), "resets in 45m");
  assert.equal(expiringReason({ d7: { pct: 50, resets: now + 59.8 * 60 } }, now), "resets in 1h");
  assert.equal(expiringReason({ d7: { pct: 30, resets: now + 6 * 86400 } }, now), null);
  assert.equal(expiringReason({ d7: { pct: 95, resets: now + 2 * 3600 } }, now), null);
  assert.equal(expiringReason({ d7: { pct: 40, resets: now - 60 } }, now), null);
  assert.equal(expiringReason({ h5: { pct: 20 } }, now), null);
  assert.equal(expiringReason(null, now), null);
});

test("expiring-first handles ties, missing or expired resets, risky accounts, and unknown quota", () => {
  const now = 1_700_000_000;
  // Equal urgency score (40/4 === 80/8 === 10): breaks ties by lowest usage.
  const tied = {
    a: { h5: { pct: 10 }, d7: { pct: 60, resets: now + 4 * 3600 } },
    b: { h5: { pct: 10 }, d7: { pct: 20, resets: now + 8 * 3600 } },
  };
  assert.equal(bestAlternate("x", ["a", "b"], tied, { strategy: "expiring-first", now }).key, "b");

  // Accounts without reset info or with expired resets fall back to lowest usage, ahead of unknown quota.
  const fallback = {
    expired: { h5: { pct: 50 }, d7: { pct: 50, resets: now - 120 } },
    noReset: { h5: { pct: 25 } },
    unknown: null,
  };
  assert.deepEqual(
    rankAlternates("x", ["unknown", "expired", "noReset"], fallback, { strategy: "expiring-first", now }).map((r) => r.key),
    ["noReset", "expired", "unknown"],
  );

  // Risky/full accounts are skipped even if they reset soon.
  const risky = {
    nearFull: { h5: { pct: 10 }, d7: { pct: 92, resets: now + 3600 } },
    ok: { h5: { pct: 30 }, d7: { pct: 40, resets: now + 5 * 86400 } },
  };
  assert.equal(bestAlternate("x", ["nearFull", "ok"], risky, { strategy: "expiring-first", now }).key, "ok");
});

test("temporarily disabled accounts are excluded from bestAlternate, withRoom and quotaAlerts", () => {
  const now = 1_700_000_000;
  const quotas = {
    a: { h5: { pct: 10 }, d7: { pct: 10, resets: now + 3 * 3600 } },
    b: { h5: { pct: 40 }, d7: { pct: 40, resets: now + 5 * 86400 } },
  };
  assert.equal(bestAlternate("x", ["a", "b"], quotas, { disabled: new Set(["a"]), now }).key, "b");
  assert.equal(bestAlternate("x", ["a", "b"], quotas, { disabled: ["a"], now }).key, "b");
  assert.equal(bestAlternate("x", ["a", "b"], quotas, { disabled: ["a", "b"], now }), null);

  // Pausing via shared state routes away from the paused account without editing config.js.
  assert.equal(isRoutingPaused(own), false);
  assert.equal(toggleRoutingPause(own), true);
  assert.deepEqual(fake.stored[ROUTING_PAUSED], [own]);
  assert.equal(isRoutingPaused(own), true);

  const liveNow = Date.now() / 1000;
  const liveQuotas = {
    [own]: { h5: { pct: 15 }, d7: { pct: 15, resets: liveNow + 5 * 86400 } },
    [other]: { updated: liveNow, h5: { pct: 20 }, d7: { pct: 60, resets: liveNow + 3 * 3600 } },
  };
  const routed = withRoom(own, liveQuotas, { strategy: "expiring-first", now: liveNow });
  assert.equal(routed.key, other);
  assert.match(routed.note, /routing paused — using .* \(resets in 3h\)/);

  // Pausing both keeps the primary with a clear note explaining why no alternate could be picked.
  toggleRoutingPause(other);
  const pausedNoAlt = withRoom(own, { [own]: q(15), [other]: q(10) });
  assert.equal(pausedNoAlt.key, own);
  assert.match(pausedNoAlt.note, /routing paused — no alternate with room/);

  // Unpausing primary while fallback stays paused keeps primary when full with no note.
  toggleRoutingPause(own);
  assert.equal(withRoom(own, { [own]: q(98), [other]: q(10) }).key, own);

  // quotaAlerts respects strategy and disabled accounts.
  fake.stored["relevo.alerted"] = {};
  quotaAlerts(
    { [own]: { h5: { pct: 96, resets: liveNow + 3600 } }, [other]: { h5: { pct: 20 }, d7: { pct: 60, resets: liveNow + 3 * 3600 } } },
    { strategy: "expiring-first", disabled: [], now: liveNow },
  );
  assert.match(fake.notices.at(-1).body, /40% room · resets in 3h/);
});

test("neither the 95% alert nor the blocked one names an account out of Fable for a Fable agent", async () => {
  const { FABLE_LIMITS } = await import("../lib/quota-routing.js");
  const now = Date.now() / 1000;
  fake.stored[FABLE_LIMITS] = { [other]: { at: now - 60, resets: now + 86400 } };
  fake.agents = [{ address: "t1", status: "working" }];
  const nearFull = { h5: { pct: 96, resets: now + 3600 } }, blocked = { ...q(20), blocked: { reason: "usage not allowed" } };
  const alert = (model, reading) => {
    fake.stored["relevo.alerted"] = {};
    fake.terminals = [{ address: "t1", agent: "claude", state: "live", labels: { "agent.account": own, "agent.model": model } }];
    quotaAlerts({ [own]: reading, [other]: q(20) }, { disabled: FALLBACK.filter((k) => k !== other) });
    return fake.notices.at(-1).body;
  };
  for (const reading of [nearFull, blocked]) {
    assert.match(alert("opus", reading), /Click to continue on .*80% room/);
    assert.match(alert("fable", reading), /Click to continue its agent with another account$/);
  }
});

test("a pause demotes an account below those with room, never past a full one or the user's own pick", () => {
  const roomy = q(20), fullQ = { h5: { pct: 100 } };
  toggleRoutingPause("work");
  // A reviewer named in the Deep review setup keeps its account.
  assert.deepEqual(deepReviewers("me/app", { work: roomy, personal: roomy }, [{ account: "work", model: "opus" }]).map((r) => r.key), ["work"]);
  // The account picked in the Runs picker keeps the writer role.
  fake.stored["relevo.runs.accounts"] = { executor: "work" };
  assert.equal(runAccountsFor("/w/app", { work: roomy, personal: roomy, codex: roomy }).executor, "work");
  // With every other account full, the paused one still takes new work.
  fake.stored["relevo.runs.accounts"] = {};
  assert.equal(runAccountsFor("/w/app", { work: roomy, personal: fullQ, codex: fullQ }).executor, "work");
  const sidebar = Object.assign(Object.create(Sidebar.prototype), { quota: { work: roomy, personal: fullQ } });
  assert.equal(sidebar.best("/nowhere"), "work");
});

test("blocked accounts at low usage are skipped everywhere, guard run launches, and notify on fallback", async () => {
  const { full, hasRoom } = await import("../accounts.js");
  const { quotaRisk } = await import("../lib/quota-routing.js");
  const { opinionAccount } = await import("../second-opinion.js");
  const { launchRun } = await import("../run-launcher.js");
  const { KeyNav } = await import("../inbox-keys.js");
  const { respondPR } = await import("../commands.js");
  const { fakeCx } = await import("./fake/ui.mjs");

  const blockedLow = { updated: Date.now() / 1000, h5: { pct: 20 }, d7: { pct: 10 }, blocked: { reason: "workspace out of credits" } };
  const noticeWindowless = { updated: Date.now() / 1000, h5: null, d7: null, notice: "usage limit reported" };
  const roomy = q(15);

  // Core predicates treat blocked-at-20% as unavailable.
  assert.equal(full(blockedLow), "workspace out of credits");
  assert.equal(hasRoom(blockedLow), false);
  assert.equal(quotaRisk(blockedLow)?.level, "blocked");
  assert.match(quotaRisk(blockedLow)?.reason ?? "", /is blocked \(workspace out of credits\)/);

  // Routing skips blocked accounts at 20%.
  assert.equal(pickAccount(repo, { [own]: blockedLow, [other]: roomy }).key, other);
  assert.match(pickAccount(repo, { [own]: blockedLow, [other]: roomy }).note, /is blocked \(workspace out of credits\) — using/);
  assert.equal(bestAlternate("x", ["codex", other], { codex: blockedLow, [other]: roomy }).key, other);
  assert.deepEqual(rankAlternates("x", ["codex", other], { codex: blockedLow, [other]: roomy }).map((r) => r.key), [other]);

  // withRoom returns a block-specific note when no alternate has room.
  const noAlt = withRoom(own, { [own]: blockedLow, [other]: blockedLow });
  assert.equal(noAlt.key, own);
  assert.match(noAlt.note ?? "", /is blocked \(workspace out of credits\) — no alternate with room/);

  // Windowless notice-only quota ranks as unknown (rank 100, room null) and does not beat a healthy 15% account.
  const rankedNotice = rankAlternates("x", ["noticeAcct", other], { noticeAcct: noticeWindowless, [other]: roomy });
  assert.deepEqual(rankedNotice.map((r) => [r.key, r.room]), [[other, 85], ["noticeAcct", null]]);
  const rankedExpiring = rankAlternates("x", ["noticeAcct", other], { noticeAcct: noticeWindowless, [other]: roomy }, { strategy: "expiring-first" });
  assert.equal(rankedExpiring[0].key, other);

  // A notice on an account that can be used doesn't cost it its place.
  for (const strategy of ["least-used", "expiring-first"]) {
    assert.deepEqual(rankAlternates("x", ["codex", other], { codex: { ...roomy, h5: { pct: 10 }, notice: "workspace out of credits" }, [other]: roomy }, { strategy }).map((r) => [r.key, r.room]), [["codex", 90], [other, 85]]);
  }

  // Runs, Deep review, and Second opinion skip blocked Codex at 20%.
  const runPick = runAccountsFor("/w/app", { codex: blockedLow, work: roomy, personal: roomy });
  assert.notEqual(runPick.executor, "codex");
  assert.notEqual(runPick.reviewer, "codex");
  assert.deepEqual(
    deepReviewers("me/app", { work: roomy, personal: roomy, codex: blockedLow }, [{ account: "work", model: "opus" }, { account: "codex", model: "" }]).map((r) => r.key),
    ["work"],
  );
  assert.notEqual(opinionAccount("work", { work: roomy, personal: roomy, codex: blockedLow }), "codex");

  // launchRun aborts before creating a worktree when an assigned account is blocked (all-blocked and two-account cases).
  const execCalls = [];
  fake.exec = (cmd, args) => { execCalls.push([cmd, ...(args ?? [])].join(" ")); return { code: 0, stdout: "{}" }; };
  fake.stored["relevo.quota.api"] = {
    work: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
    personal: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
    codex: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
  };
  await assert.rejects(
    launchRun({ goalId: "g1", title: "Fix bug", root: "/work/app", criteria: "done" }, null, fakeCx()),
    /is blocked \(workspace out of credits\)/,
  );
  assert.equal(execCalls.some((c) => c.includes("prepare-worktree") || c.includes("adopt-worktree")), false);

  // Two-account case: one account healthy, all other runnable accounts blocked -> reviewer falls back to blocked and launchRun aborts.
  fake.stored["relevo.quota.api"] = {
    work: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 10 } } },
    personal: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
    codex: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
  };
  await assert.rejects(
    launchRun({ goalId: "g2", title: "Fix bug", root: "/work/app", criteria: "done" }, null, fakeCx()),
    /Reviewer .* is blocked \(workspace out of credits\)/,
  );
  assert.equal(execCalls.some((c) => c.includes("prepare-worktree") || c.includes("adopt-worktree")), false);

  // A window that is only used up doesn't stop a run: it comes back by itself.
  const { refuseBlockedRun } = await import("../workflow-runs.js");
  const usedUp = q(100);
  fake.notices.length = 0;
  const chosen = { executor: "work", reviewer: "codex" };
  refuseBlockedRun(chosen, { work: roomy, codex: usedUp });
  assert.equal(fake.notices.length, 0);

  // Nor does a kept block whose last read failed, which only warns; one that was just read still refuses.
  const stored = (error) => { fake.stored["relevo.quota.api"].codex = { updated: 1, ...(error ? { error } : {}), rate_limits: { blocked: blockedLow.blocked } }; };
  stored("codex app-server timed out");
  refuseBlockedRun(chosen, { work: roomy, codex: blockedLow });
  assert.deepEqual(fake.notices.map((n) => [n.level, n.title, n.body]),
    [["warning", "Reviewer (Codex) is blocked (workspace out of credits)", "Starting anyway: the last read failed · codex app-server timed out"]]);
  fake.notices.length = 0;
  assert.throws(() => refuseBlockedRun({ executor: "codex", reviewer: "work" }, { codex: blockedLow, work: blockedLow }), /Reviewer .* is blocked/);
  assert.equal(fake.notices.length, 0, "a refused run doesn't say it starts");
  // Second opinion and Deep review take it too, after any account with a good reading.
  const setup = [{ account: "codex", model: "" }], onlyCodex = { work: q(100), personal: q(100), codex: blockedLow };
  assert.equal(opinionAccount("work", onlyCodex), "codex");
  assert.equal(opinionAccount("work", { ...onlyCodex, personal: roomy }), "personal");
  const [doubtful] = deepReviewers("me/app", onlyCodex, setup);
  assert.equal(doubtful.note, "Codex was blocked (workspace out of credits), but the last read failed: codex app-server timed out");
  stored(null);
  assert.equal(opinionAccount("work", onlyCodex), null);
  assert.deepEqual(deepReviewers("me/app", onlyCodex, setup), []);
  assert.throws(() => refuseBlockedRun(chosen, { work: roomy, codex: blockedLow }), /Reviewer \(Codex\) is blocked/);

  // inbox-keys.js notifies on blocked fallback.
  fake.notices.length = 0;
  const nav = Object.assign(Object.create(KeyNav.prototype), {
    prAgents: {},
    clones: { [repo]: "/work/app" },
    quotas: { [own]: blockedLow, [other]: blockedLow },
    publish() {},
  });
  nav.runPR({ url: "https://github.com/someone/app/pull/1", repo, number: 1, skills: ["review"] });
  assert.ok(fake.notices.some((n) => n.level === "warning" && /is blocked \(workspace out of credits\) — no alternate with room/.test(n.title)));

  // commands.js respondPR notifies on blocked fallback.
  fake.notices.length = 0;
  fake.stored["relevo.quota.api"] = {
    work: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
    personal: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
    codex: { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blockedLow.blocked } },
  };
  fake.focused = { pane: "p1", cwd: "/work/app" };
  fake.panes = [{ pane: "p1", cwd: "/work/app" }];
  fake.exec = (cmd, args) => {
    if (cmd === "gh" && args[0] === "pr") {
      return {
        code: 0,
        stdout: JSON.stringify({
          number: 9, url: "https://github.com/someone/app/pull/9", title: "T", updatedAt: "",
          author: { login: "alice" }, headRepository: { name: "app" }, headRepositoryOwner: { login: "someone" }, statusCheckRollup: [],
        }),
      };
    }
    if (cmd === "git") return { code: 0, stdout: "/work/app\n" };
    if (cmd === "gh" && args[0] === "api") return { code: 0, stdout: "bob\n" };
    return { code: 0, stdout: "" };
  };
  await respondPR();
  assert.ok(fake.notices.some((n) => n.level === "warning" && /is blocked \(workspace out of credits\) — no alternate with room/.test(n.title)));

  // inbox-prs.js skillButton click and prActions run notify on blocked fallback.
  const { Inbox } = await import("../inbox.js");
  const { theme } = await import("./fake/herdr.mjs");
  const { click, find } = await import("./fake/ui.mjs");
  const prObj = {
    url: "https://github.com/someone/app/pull/12",
    repo,
    number: 12,
    title: "PR",
    skills: ["review"],
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: "a".repeat(40),
  };
  const inbox = Object.assign(Object.create(Inbox.prototype), {
    clones: { [repo]: "/work/app" },
    quotas: { [own]: blockedLow, [other]: blockedLow },
    prAgents: {},
    baseAgents: {},
    sourceContextAction: () => null,
    publish() {},
  });
  fake.notices.length = 0;
  const btn = inbox.skillButton(theme(), prObj, "review", true);
  click(find(btn, `run-review-${prObj.url}`), fakeCx());
  assert.ok(fake.notices.some((n) => n.level === "warning" && /is blocked \(workspace out of credits\) — no alternate with room/.test(n.title)));

  fake.notices.length = 0;
  const actions = inbox.prActions(theme(), prObj, { seen: false, requested: false, reviewed: false, busy: false });
  actions.allActions.find((a) => a.id === `skill-review-${prObj.url}`).run();
  assert.ok(fake.notices.some((n) => n.level === "warning" && /is blocked \(workspace out of credits\) — no alternate with room/.test(n.title)));
});
