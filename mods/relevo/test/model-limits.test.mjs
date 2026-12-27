// Per-model weekly quota exhaustion inference (Fable) and live ModelLimitWatch lifecycle.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { FIVE_HOURS, WEEK } from "../lib/time.js";

const routingMod = await import("../lib/quota-routing.js");
const accountsMod = await import("../accounts.js");
const { AGENT_CONTEXT } = await import("../usage-scan.js");

beforeEach(resetFake);

const qAt = (h5Pct, d7Pct, now, { updated = now - 60, h5Resets = now + 3600, d7Resets = now + 3 * 86400 } = {}) => ({
  updated,
  h5: h5Pct == null ? null : { pct: h5Pct, resets: h5Resets },
  d7: d7Pct == null ? null : { pct: d7Pct, resets: d7Resets },
});

test("modelFamily, separateWeeklyModel and modelLimitLabel normalize Claude model ids", () => {
  const { modelFamily, separateWeeklyModel, modelLimitLabel } = routingMod;
  assert.equal(modelFamily("fable"), "fable");
  assert.equal(modelFamily("claude-fable-1-0"), "fable");
  assert.equal(modelFamily("claude-fable-5-1[1m]"), "fable");
  assert.equal(modelFamily("claude-opus-4-6[1m]"), "opus");
  assert.equal(modelFamily("claude-sonnet-4-6"), "sonnet");
  assert.equal(modelFamily("claude-haiku-4-5-20251001"), "haiku");
  assert.equal(modelFamily("<synthetic>"), null);
  assert.equal(modelFamily("ambiguous"), null);
  assert.equal(modelFamily(""), null);
  assert.equal(separateWeeklyModel("claude-fable-1-0"), "fable");
  assert.equal(separateWeeklyModel("claude-opus-4-6"), null);
  assert.equal(separateWeeklyModel("sonnet"), null);
  assert.equal(modelLimitLabel("fable"), "Fable");
});

test("shouldMarkModelLimit classifies limit kinds, passive-mode snapshots, near-full freshness and 5h rollover", () => {
  const { shouldMarkModelLimit, MAX_STOP_AGE } = routingMod;
  const now = 1_700_000_000;
  const stopAt = now - 30;

  // Never mark on session, weekly, or throttle messages.
  for (const limitKind of ["session", "weekly", "throttle"]) {
    assert.equal(shouldMarkModelLimit({ model: "fable", quota: qAt(40, 40, now), stopAt, limitKind, now }), false, limitKind);
  }
  // Never mark non-separate-weekly families.
  for (const model of ["opus", "sonnet", "haiku", "claude-opus-4-6"]) {
    assert.equal(shouldMarkModelLimit({ model, quota: qAt(40, 40, now), stopAt, limitKind: "unknown", now }), false, model);
    assert.equal(shouldMarkModelLimit({ model, quota: qAt(40, 40, now), stopAt, limitKind: "model", now }), false, `model:${model}`);
  }
  // Explicit model limit marks Fable even without a quota snapshot.
  assert.equal(shouldMarkModelLimit({ model: "claude-fable-1-0", quota: null, stopAt, limitKind: "model", now }), true);

  // Unknown limit in passive mode: accepts unchanged pre-stop snapshot below 90%.
  assert.equal(
    shouldMarkModelLimit({ model: "fable", quota: qAt(40, 40, now, { updated: stopAt - 120 }), stopAt, limitKind: "unknown", now }),
    true,
  );
  // Unknown limit at >=90% requires fresh snapshot (updated >= stopAt).
  assert.equal(
    shouldMarkModelLimit({ model: "fable", quota: qAt(94, 40, now, { updated: stopAt - 10 }), stopAt, limitKind: "unknown", now }),
    false,
  );
  assert.equal(
    shouldMarkModelLimit({ model: "fable", quota: qAt(94, 40, now, { updated: stopAt }), stopAt, limitKind: "unknown", now }),
    true,
  );
  // Unknown limit rejects 100% 5h/7d or null quota.
  assert.equal(shouldMarkModelLimit({ model: "fable", quota: null, stopAt, limitKind: "unknown", now }), false);
  assert.equal(shouldMarkModelLimit({ model: "fable", quota: qAt(100, 40, now, { updated: stopAt }), stopAt, limitKind: "unknown", now }), false);
  assert.equal(shouldMarkModelLimit({ model: "fable", quota: qAt(40, 100, now, { updated: stopAt }), stopAt, limitKind: "unknown", now }), false);
  // Unknown limit rejects stops older than MAX_STOP_AGE (1800s).
  assert.equal(
    shouldMarkModelLimit({ model: "fable", quota: qAt(40, 40, now), stopAt: now - MAX_STOP_AGE - 1, limitKind: "unknown", now }),
    false,
  );
  // Unknown limit rejects a 5h window that rolled over after stopAt, or a post-reset pct:0/resets:null stale snapshot.
  assert.equal(
    shouldMarkModelLimit({ model: "fable", quota: qAt(5, 40, now, { updated: now, h5Resets: stopAt + FIVE_HOURS + 60 }), stopAt, limitKind: "unknown", now }),
    false,
  );
  assert.equal(
    shouldMarkModelLimit({ model: "fable", quota: qAt(0, 40, now, { updated: stopAt - 10, h5Resets: null }), stopAt, limitKind: "unknown", now }),
    false,
  );
});

test("setModelLimit and pruneModelLimitsForQuotas record stopAt, tighten fallback resets and expire on early reset jump", () => {
  const { setModelLimit, pruneModelLimitsForQuotas, modelLimitFor } = routingMod;
  const now = 1_700_000_000, stopAt = now - 25;

  // Without d7.resets, falls back to now + WEEK with estimated: true and records at = stopAt.
  const est = setModelLimit(null, "personal", "claude-fable-1-0", { h5: { pct: 40 }, d7: null }, { stopAt, now });
  assert.equal(est.personal.fable.at, stopAt);
  assert.equal(est.personal.fable.resets, now + WEEK);
  assert.equal(est.personal.fable.estimated, true);

  // Tightens to an earlier finite d7.resets when quota arrives.
  const earlierReset = now + 2 * 86400;
  const tightened = pruneModelLimitsForQuotas(est, { personal: { d7: { pct: 40, resets: earlierReset } } }, now + 60);
  assert.equal(tightened.personal.fable.resets, earlierReset);
  assert.equal(Boolean(tightened.personal.fable.estimated), false);

  // Clears early when d7.resets jumps forward by > 3600s (new weekly cycle).
  const jumped = pruneModelLimitsForQuotas(tightened, { personal: { d7: { pct: 5, resets: earlierReset + 7200 } } }, now + 120);
  assert.equal(modelLimitFor(jumped, "personal", "fable", now + 120), null);

  // Expires naturally once now >= resets.
  assert.equal(modelLimitFor(tightened, "personal", "fable", earlierReset + 1), null);
});

test("ModelLimitWatch marks in passive mode, refreshes once at >=90%, respects ambiguous sentinel, deduplicates across reload and clears on recovery", async () => {
  const { ModelLimitWatch } = await import("../model-limits.js");
  const { MODEL_LIMITS, MODEL_LIMIT_SEEN, modelLimitFor } = routingMod;
  const { clearModelExhausted } = accountsMod;
  const now = 1_700_000_000;
  const term = (over = {}) => ({
    address: "t1",
    agent: "claude",
    state: "live",
    labels: { "agent.account": "personal", ...over },
  });

  // 1) Passive-mode stop below 90% marks immediately with at = stopAt.
  let refreshes = 0;
  const watch = new ModelLimitWatch({ refresh: () => { refreshes += 1; } });
  const stopAt = now - 20;
  const quotas40 = { personal: qAt(40, 45, now, { updated: stopAt - 300 }) };
  watch.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(stopAt), "agent.limit": "unknown", "agent.model": "fable" })] }, quotas40, now);
  const mark = modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now);
  assert.ok(mark, "Fable mark created in passive mode");
  assert.equal(mark.at, stopAt);
  assert.equal(refreshes, 0);

  // 2) Manual Clear holds across a second ModelLimitWatch instance (sibling AccountStatus or mod reload).
  clearModelExhausted("personal", "fable", now);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now), null);
  const reloaded = new ModelLimitWatch();
  reloaded.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(stopAt), "agent.limit": "unknown", "agent.model": "fable" })] }, quotas40, now + 3);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 3), null, "already-seen stop is not re-marked");

  // 3) Fast retry with a new agent.stop-at between 3s ticks IS processed.
  const retryStop = now + 4;
  reloaded.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(retryStop), "agent.limit": "model", "agent.model": "claude-fable-1-0" })] }, quotas40, now + 5);
  assert.ok(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 5));

  // 4) Recovery via agent.turn-at > mark.at (same minute / unfocused window) clears the mark; Opus turn does NOT.
  reloaded.tick({ termsList: [term({ "agent.model": "opus", "agent.turn-at": String(retryStop + 10) })] }, quotas40, now + 15);
  assert.ok(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 15), "Opus turn does not clear Fable mark");
  reloaded.tick({ termsList: [term({ "agent.model": "fable", "agent.turn-at": String(retryStop + 12) })] }, quotas40, now + 18);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 18), null, "Fable turn-at clears mark");

  // 5) Recovery via AGENT_CONTEXT when at > mark.at (even if another terminal succeeded during refresh).
  const stop3 = now + 20;
  reloaded.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(stop3), "agent.limit": "model", "agent.model": "fable" })] }, quotas40, now + 22);
  assert.ok(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 22));
  fake.stored[AGENT_CONTEXT] = { t2: { model: "claude-fable-1-0", at: stop3 + 2 } };
  reloaded.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(stop3), "agent.limit": "model", "agent.model": "fable" }), { address: "t2", agent: "claude", state: "live", labels: { "agent.account": "personal" } }] }, quotas40, now + 25);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 25), null);

  // 6) Near-full (>=90%) stale snapshot triggers one debounced refresh and waits for fresh reading.
  resetFake();
  refreshes = 0;
  const nearWatch = new ModelLimitWatch({ refresh: () => { refreshes += 1; } });
  const stop4 = now + 40;
  const staleNear = { personal: qAt(95, 40, now + 42, { updated: stop4 - 15 }) };
  const tNear = [term({ "agent.stop": "rate_limit", "agent.stop-at": String(stop4), "agent.limit": "unknown", "agent.model": "fable" })];
  nearWatch.tick({ termsList: tNear }, staleNear, now + 42);
  nearWatch.tick({ termsList: tNear }, staleNear, now + 45);
  assert.equal(refreshes, 1, "refreshes only once per stop signature");
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 45), null);
  // Fresh reading arrives at 100%: no false Fable mark.
  nearWatch.tick({ termsList: tNear }, { personal: qAt(100, 40, now + 48, { updated: stop4 + 6 }) }, now + 48);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 48), null);

  // 7) Ambiguous sentinel skips lastModel and AGENT_CONTEXT fallbacks and saves no mark.
  resetFake();
  const ambWatch = new ModelLimitWatch();
  ambWatch.tick({ termsList: [term({ "agent.model": "fable" })] }, quotas40, now);
  fake.stored[AGENT_CONTEXT] = { t1: { model: "claude-fable-1-0", at: now - 5 } };
  ambWatch.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(now + 2), "agent.limit": "unknown", "agent.model": "ambiguous" })] }, quotas40, now + 3);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 3), null);

  // 8) Synthetic-tail resilience: pre-stop lastModel resolves Fable when StopFailure has no agent.model label.
  resetFake();
  const synthWatch = new ModelLimitWatch();
  synthWatch.tick({ termsList: [term({ "agent.model": "claude-fable-1-0" })] }, quotas40, now);
  synthWatch.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(now + 2), "agent.limit": "unknown" })] }, quotas40, now + 3);
  assert.ok(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 3));

  // 9) quota_auto_resume_stale (agent.stop=rate_limit with no agent.stop-at) never marks.
  resetFake();
  const staleResume = new ModelLimitWatch();
  staleResume.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.model": "fable" })] }, quotas40, now);
  assert.equal(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now), null);
  assert.equal(fake.stored[MODEL_LIMIT_SEEN], undefined);
});

test("ambiguous Stop never clears an active Fable mark via lastModel or AGENT_CONTEXT fallback", async () => {
  const { ModelLimitWatch } = await import("../model-limits.js");
  const { MODEL_LIMITS, modelLimitFor } = routingMod;
  const now = 1_700_000_000;
  const watch = new ModelLimitWatch();
  const quotas40 = { personal: qAt(40, 40, now, { updated: now - 60 }) };
  const term = (labels) => ({ address: "t1", agent: "claude", state: "live", labels: { "agent.account": "personal", ...labels } });

  // Seed lastModel = fable, hit Fable cap, then complete a turn with agent.model=ambiguous while AGENT_CONTEXT still says fable.
  watch.tick({ termsList: [term({ "agent.model": "fable" })] }, quotas40, now);
  watch.tick({ termsList: [term({ "agent.stop": "rate_limit", "agent.stop-at": String(now + 1), "agent.limit": "model", "agent.model": "fable" })] }, quotas40, now + 2);
  assert.ok(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 2));

  fake.stored[AGENT_CONTEXT] = { t1: { model: "claude-fable-1-0", at: now + 10 } };
  watch.tick({ termsList: [term({ "agent.model": "ambiguous", "agent.turn-at": String(now + 10) })] }, quotas40, now + 11);
  assert.ok(modelLimitFor(fake.stored[MODEL_LIMITS], "personal", "fable", now + 11), "ambiguous Stop must not clear Fable mark");
});

test("pruneModelLimitsForQuotas retracts an inferred Fable mark when a post-stop quota shows a standard window at 100%, but keeps an explicit model mark", () => {
  const { setModelLimit, pruneModelLimitsForQuotas, modelLimitFor } = routingMod;
  const now = 1_700_000_000, stopAt = now - 20;
  const stale85 = qAt(85, 40, now, { updated: stopAt - 15 });

  // Inferred mark (limitKind: unknown) gets retracted once fresh post-stop quota shows h5=100%.
  const inferred = setModelLimit(null, "personal", "fable", stale85, { stopAt, now, inferred: true });
  assert.ok(modelLimitFor(inferred, "personal", "fable", now));
  const freshFull = { personal: qAt(100, 45, now + 10, { updated: stopAt + 5 }) };
  assert.equal(modelLimitFor(pruneModelLimitsForQuotas(inferred, freshFull, now + 10), "personal", "fable", now + 10), null);

  // Explicit model mark (limitKind: model) is NOT retracted when h5 later reaches 100%.
  const explicit = setModelLimit(null, "personal", "fable", stale85, { stopAt, now, inferred: false });
  assert.ok(modelLimitFor(pruneModelLimitsForQuotas(explicit, freshFull, now + 10), "personal", "fable", now + 10));

  // Bounded retraction: an inferred mark is NOT wiped 48h later when another turn hits h5=100%,
  // and is confirmed (inferred cleared) once a post-stop <100% reading arrives.
  const later48h = now + 48 * 3600;
  const full48h = { personal: qAt(100, 70, later48h, { updated: later48h, d7Resets: now + 3 * 86400 }) };
  const keptAfter48h = pruneModelLimitsForQuotas(inferred, full48h, later48h);
  assert.ok(modelLimitFor(keptAfter48h, "personal", "fable", later48h), "48h-later h5=100% must not wipe an inferred Fable mark");
  assert.equal(modelLimitFor(keptAfter48h, "personal", "fable", later48h).inferred, false);

  const postStop40 = { personal: qAt(40, 45, now + 15, { updated: stopAt + 10, d7Resets: now + 3 * 86400 }) };
  const confirmed = pruneModelLimitsForQuotas(inferred, postStop40, now + 15);
  assert.equal(modelLimitFor(confirmed, "personal", "fable", now + 15).inferred, false, "post-stop <100% confirms the mark");
  const fullSoonAfter = { personal: qAt(100, 50, now + 60, { updated: stopAt + 55, d7Resets: now + 3 * 86400 }) };
  assert.ok(modelLimitFor(pruneModelLimitsForQuotas(confirmed, fullSoonAfter, now + 60), "personal", "fable", now + 60), "confirmed mark survives later h5=100%");
});
