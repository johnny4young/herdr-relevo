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
const q = (h5, d7 = 0) => ({ h5: { pct: h5 }, d7: { pct: d7, resets: Date.now() / 1000 + 86400 } });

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
  assert.deepEqual(QUOTA_STRATEGIES, ["least-used", "expiring-first"]);
  assert.equal(quotaStrategy(undefined), "least-used");
  assert.equal(quotaStrategy({}), "least-used");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "invalid" }), "least-used");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "least-used" }), "least-used");
  assert.equal(quotaStrategy({ QUOTA_STRATEGY: "expiring-first" }), "expiring-first");
});

test("expiring-first prefers an account whose weekly quota resets soon over a lower-used one resetting in days", () => {
  const now = 1_700_000_000;
  const quotas = {
    full: { h5: { pct: 100 }, d7: { pct: 80, resets: now + 2 * 86400 } },
    a: { h5: { pct: 20 }, d7: { pct: 60, resets: now + 3 * 3600 } },
    b: { h5: { pct: 10 }, d7: { pct: 30, resets: now + 6 * 86400 } },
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
    [other]: { h5: { pct: 20 }, d7: { pct: 60, resets: liveNow + 3 * 3600 } },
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

test("model-specific weekly exhaustion routes Fable away while keeping Opus on the marked account", async () => {
  const { quotaRisk, MODEL_LIMITS, setModelLimit } = await import("../lib/quota-routing.js");
  const { hasRoom, markModelExhausted } = await import("../accounts.js");
  const now = Date.now() / 1000;
  const reset = now + 2 * 86400;
  const modelLimit = { account: own, family: "fable", label: "Fable", at: now - 30, resets: reset };

  // quotaRisk reports model before tight/near and even on null quota, but after 100% full.
  assert.equal(quotaRisk(null, { now, modelLimit }).level, "model");
  assert.equal(quotaRisk({ h5: { pct: 95, resets: now + 600, pace: 0.9 } }, { now, modelLimit }).level, "model");
  assert.equal(quotaRisk({ h5: { pct: 100, resets: now + 600 } }, { now, modelLimit }).level, "full");
  assert.equal(hasRoom(q(40), { now, modelLimit }), false);
  assert.equal(hasRoom(null, { now, modelLimit }), false);

  // rankAlternates and bestAlternate skip accounts with an active Fable mark for Fable, not Opus.
  const limits = setModelLimit(null, own, "fable", { d7: { pct: 40, resets: reset } }, { stopAt: now - 30, now });
  const quotas = { [own]: { updated: now - 10, ...q(40, 40) }, [other]: { updated: now - 10, ...q(45, 45) } };
  assert.deepEqual(rankAlternates("x", [own, other], quotas, { model: "fable", modelLimits: limits, now }).map((r) => r.key), [other]);
  assert.deepEqual(rankAlternates("x", [own, other], quotas, { model: "opus", modelLimits: limits, now }).map((r) => r.key), [own, other]);
  assert.equal(bestAlternate(own, [own, other], quotas, { model: "fable", modelLimits: limits, now }).key, other);

  // withRoom and pickAccount read shared MODEL_LIMITS.
  assert.equal(markModelExhausted(own, "claude-fable-1-0", quotas[own], now - 30, { limitKind: "model", now }), true);
  assert.ok(fake.stored[MODEL_LIMITS]?.[own]?.fable);
  const fablePick = pickAccount(repo, quotas, { model: "fable", now });
  assert.equal(fablePick.key, other);
  assert.match(fablePick.note, /Fable limit reached — using/);
  assert.deepEqual(pickAccount(repo, quotas, { model: "opus", now }), { key: own, note: null });
  assert.equal(withRoom(own, quotas, { model: "claude-fable-1-0", now }).key, other);
});
