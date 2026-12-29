// Which number an account's quota bars show when its sources disagree.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";

const { ACCOUNTS, API_QUOTAS, currentWindow, loadClaudeQuotas } = await import("../accounts.js");
const NOW = Date.now() / 1000, SOON = NOW + 3600, LATER = NOW + 7200, GONE = NOW - 60;
const key = ACCOUNTS[0].key, FILE = `/home/test/.cache/herdr-relevo/quota-${key}.json`;
const window = (used_percentage, resets_at) => ({ used_percentage, resets_at });
const snapshot = (rate_limits, updated = NOW) => JSON.stringify({ updated, rate_limits });
const api = (rate_limits, updated) => { fake.stored[API_QUOTAS] = { [key]: { updated, rate_limits } }; };
const quota = async () => (await loadClaudeQuotas())[key];

beforeEach(resetFake);

test("currentWindow: the first source with a live window, else what's known", () => {
  const source = (five_hour) => ({ rate_limits: { five_hour } });
  assert.equal(currentWindow([source(window(5, LATER)), source(window(98, SOON))], "five_hour", NOW).used_percentage, 5);
  assert.equal(currentWindow([source(undefined), source(window(98, SOON))], "five_hour", NOW).used_percentage, 98);
  assert.equal(currentWindow([source(window(98, GONE)), source(window(5, LATER))], "five_hour", NOW).used_percentage, 5);
  assert.equal(currentWindow([source(window(98, GONE))], "five_hour", NOW).resets_at, GONE);
  assert.equal(currentWindow([source(undefined)], "five_hour", NOW), undefined);
});

test("a newer source missing a window doesn't empty that bar", async () => {
  fake.files[FILE] = snapshot({ seven_day: window(77, LATER) }, NOW + 15);
  api({ five_hour: window(38, SOON), seven_day: window(85, LATER) }, NOW);
  const q = await quota();
  assert.equal(q.h5.pct, 38);
  assert.equal(q.d7.pct, 77);
});

test("a value can come down: an early reset, a new login or a new plan", async () => {
  fake.files[FILE] = snapshot({ seven_day: window(100, LATER) }, NOW);
  assert.equal((await quota()).d7.pct, 100);
  api({ seven_day: window(2, NOW + 90000) }, NOW + 30);
  assert.equal((await quota()).d7.pct, 2);
  fake.files[FILE] = snapshot({ seven_day: window(30, LATER) }, NOW + 60);
  assert.equal((await quota()).d7.pct, 30);
});

test("a window that ended is unknown unless another source has the new one", async () => {
  fake.files[FILE] = snapshot({ five_hour: window(99, GONE) });
  assert.equal((await quota()).h5, null);
  api({ five_hour: window(3, LATER) }, NOW - 300);
  assert.equal((await quota()).h5.pct, 3);
});

test("an account with nothing known stays empty", async () => {
  assert.equal((await quota()), null);
});

test("Codex rate limits from parseCodexRateLimits load into h5 and d7 windows", async () => {
  const { parseCodexRateLimits } = await import("../lib/providers.js");
  const rate_limits = parseCodexRateLimits({
    id: 2,
    result: {
      rateLimits: {
        primary: { usedPercent: 24, windowDurationMins: 300, resetsAt: SOON },
        secondary: { usedPercent: 55, windowDurationMins: 43200, resetsAt: NOW + 86400 * 15 },
      },
    },
  });
  fake.stored[API_QUOTAS] = { codex: { updated: Math.floor(NOW), rate_limits } };
  const q = (await loadClaudeQuotas()).codex;
  assert.equal(q.h5.pct, 24);
  assert.equal(q.d7.pct, 55);
  assert.equal(q.d7.span, 43200 * 60);
});

test("mergeApiQuotas and loadClaudeQuotas preserve and clear blocked state across errors, scoped nulls, and resets", async () => {
  const { full, mergeApiQuotas } = await import("../accounts.js");
  const { quotaRisk } = await import("../lib/quota-routing.js");
  const { quotaAlerts } = await import("../alerts.js");
  const wsBlock = { reason: "workspace out of credits", denied: { ordinary: "workspace out of credits" } };
  const spendBlock = { reason: "spending limit reached", denied: { spend: "spending limit reached" } };
  const prevWs = { codex: { updated: Math.floor(NOW) - 60, rate_limits: { five_hour: window(20, SOON), blocked: wsBlock } } };

  // Blocked -> transient RPC timeout ({ error }) retains prior blocked rate_limits and attaches error.
  const afterTimeout = mergeApiQuotas(prevWs, { codex: { error: "codex app-server timed out" } });
  assert.deepEqual(afterTimeout.codex.rate_limits.blocked, wsBlock);
  assert.equal(afterTimeout.codex.updated, prevWs.codex.updated);
  assert.equal(afterTimeout.codex.error, "codex app-server timed out");
  fake.stored[API_QUOTAS] = afterTimeout;
  assert.deepEqual((await loadClaudeQuotas()).codex.blocked, wsBlock);

  // Deduplicated blocked alert does not re-fire across a failed poll.
  fake.stored["relevo.alerted"] = {};
  quotaAlerts(await loadClaudeQuotas());
  assert.equal(fake.notices.length, 1);
  quotaAlerts(await loadClaudeQuotas());
  assert.equal(fake.notices.length, 1);

  // Gateway spend block -> { ordinaryUsageAllowed: null, spendControlReached: false } clears spend block (with windows and windowless).
  const prevSpend = { codex: { updated: Math.floor(NOW) - 60, rate_limits: { blocked: spendBlock } } };
  const clearedWithWin = mergeApiQuotas(prevSpend, { codex: { updated: Math.floor(NOW), rate_limits: { five_hour: window(20, SOON), block_unknown: { ordinary: true } } } });
  assert.equal(clearedWithWin.codex.rate_limits.blocked, undefined);
  assert.equal(clearedWithWin.codex.rate_limits.block_unknown, undefined);

  const clearedWindowless = mergeApiQuotas(prevSpend, { codex: { updated: Math.floor(NOW), rate_limits: { block_clear: true, block_unknown: { ordinary: true } } } });
  assert.equal(clearedWindowless.codex.rate_limits.blocked, undefined);
  assert.equal(clearedWindowless.codex.rate_limits.block_clear, undefined);
  fake.stored[API_QUOTAS] = clearedWindowless;
  assert.equal((await loadClaudeQuotas()).codex, null, "windowless cleared entry loads as null");

  // Workspace block -> { ordinaryUsageAllowed: null, spendControlReached: false } stays blocked.
  const stillWs = mergeApiQuotas(prevWs, { codex: { updated: Math.floor(NOW), rate_limits: { block_clear: true, block_unknown: { ordinary: true } } } });
  assert.deepEqual(stillWs.codex.rate_limits.blocked, wsBlock);

  // Spend block -> { ordinaryUsageAllowed: null, spendControlReached: null } stays blocked.
  const stillSpend = mergeApiQuotas(prevSpend, { codex: { updated: Math.floor(NOW), rate_limits: { five_hour: window(15, SOON), block_unknown: { ordinary: true, spend: true } } } });
  assert.deepEqual(stillSpend.codex.rate_limits.blocked, spendBlock);

  // Blocked -> window resets_at passes -> the window is unknown but blocked stays active.
  fake.stored[API_QUOTAS] = { codex: { updated: Math.floor(NOW) - 120, rate_limits: { five_hour: window(20, GONE), blocked: wsBlock } } };
  const afterReset = (await loadClaudeQuotas()).codex;
  assert.equal(afterReset.h5, null);
  assert.equal(full(afterReset), "workspace out of credits");
  assert.equal(quotaRisk(afterReset)?.level, "blocked");
  assert.deepEqual(afterReset.blocked, wsBlock);

  // Blocked -> explicit non-blocked read -> unblocked and selectable again.
  const recovered = mergeApiQuotas(prevWs, { codex: { updated: Math.floor(NOW), rate_limits: { five_hour: window(20, SOON) } } });
  assert.equal(recovered.codex.rate_limits.blocked, undefined);
  fake.stored[API_QUOTAS] = recovered;
  assert.equal((await loadClaudeQuotas()).codex.blocked, undefined);

  // Unblocked -> windowless empty rate_limits stays null.
  fake.stored[API_QUOTAS] = mergeApiQuotas({}, { codex: { updated: Math.floor(NOW), rate_limits: { block_clear: true } } });
  assert.equal((await loadClaudeQuotas()).codex, null);

  // Sidebar.collect() preserves an active block across a failed Codex poll.
  const { Sidebar } = await import("../sidebar.js");
  const { CLI_FOUND } = await import("../accounts.js");
  const { resetQuotaCaches } = await import("../quota.js");
  const { fakeCx, flush } = await import("./fake/ui.mjs");
  resetQuotaCaches();
  fake.stored[CLI_FOUND] = { codex: true };
  fake.stored[API_QUOTAS] = prevWs;
  fake.exec = () => ({ code: 124, stdout: "", stderr: "" });
  const sb = Object.assign(Object.create(Sidebar.prototype), { quota: {} });
  sb.collect(fakeCx());
  await flush();
  assert.deepEqual(fake.stored[API_QUOTAS].codex?.rate_limits?.blocked, wsBlock);
  assert.deepEqual(sb.quota.codex?.blocked, wsBlock);

  // Empty rate_limits: {} (e.g. unparseable direct fallback) never wipes an active block.
  const afterEmpty = mergeApiQuotas(prevWs, { codex: { updated: Math.floor(NOW), rate_limits: {} } });
  assert.deepEqual(afterEmpty.codex.rate_limits.blocked, wsBlock);
  assert.equal(afterEmpty.codex.updated, prevWs.codex.updated);

  // Partial windowless clear with omitted sibling field only clears its own channel.
  const { parseCodexRateLimits } = await import("../lib/providers.js");
  const spendOnlyClear = parseCodexRateLimits({ id: 2, result: { rateLimits: { primary: null, secondary: null, spendControlReached: false } } });
  assert.deepEqual(mergeApiQuotas(prevWs, { codex: { updated: Math.floor(NOW), rate_limits: spendOnlyClear } }).codex.rate_limits.blocked, wsBlock);
  assert.equal(mergeApiQuotas(prevSpend, { codex: { updated: Math.floor(NOW), rate_limits: spendOnlyClear } }).codex.rate_limits.blocked, undefined);

  const ordinaryOnlyClear = parseCodexRateLimits({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { primary: null, secondary: null } } });
  assert.equal(mergeApiQuotas(prevSpend, { codex: { updated: Math.floor(NOW), rate_limits: ordinaryOnlyClear } }).codex.rate_limits.blocked, undefined, "allowed usage lifts every block");
  assert.equal(mergeApiQuotas(prevWs, { codex: { updated: Math.floor(NOW), rate_limits: ordinaryOnlyClear } }).codex.rate_limits.blocked, undefined);
});

// One Codex answer: ordinaryUsageAllowed, spendControlReached, rateLimitReachedType and the used share of its window.
const codexRead = async () => {
  const { mergeApiQuotas } = await import("../accounts.js");
  const { parseCodexRateLimits } = await import("../lib/providers.js");
  return (prev, read) => {
    const [ordinaryUsageAllowed, spendControlReached, usedPercent = null, rateLimitReachedType = null] = read ?? [];
    const limits = read && parseCodexRateLimits({ id: 2, result: { ordinaryUsageAllowed, rateLimits: {
      primary: usedPercent === null ? null : { usedPercent, windowDurationMins: 300, resetsAt: SOON }, spendControlReached, rateLimitReachedType } } });
    return mergeApiQuotas(prev, { codex: limits ? { updated: NOW, rate_limits: limits } : { error: "timed out" } });
  };
};

test("a block lasts until a read answers for each signal that denied use, and no longer", async () => {
  const next = await codexRead(), FAILED = null;
  const after = (...reads) => reads.reduce(next, {}).codex.rate_limits?.blocked?.reason;
  // Two signals: lifting one leaves the other, whatever the reads between them say.
  assert.equal(after([false, true, 20], [null, false, 20]), "usage not allowed");
  assert.equal(after([false, true, 20], [null, true, 20], [null, false, 20]), "usage not allowed");
  assert.equal(after([false, true, 20], [null, null, 20]), "spending limit reached");
  for (const spend of [null, true]) assert.equal(after([false, true, 20], [true, spend, 20]), undefined);
  // A window that is used up is no block, so it ends at its reset, by a new read or without one.
  assert.equal(after([false, null, 100, "rate_limit_reached"]), undefined);
  assert.equal(after([false, null, 100, "rate_limit_reached"], [null, null, 2]), undefined);
  assert.equal(after([false, null, 100, "rate_limit_reached"], FAILED), undefined);
  assert.equal(after([false, null, 99, "rate_limit_reached"]), "rate limit reached");
  assert.equal(after([false, null, 99, "rate_limit_reached"], FAILED), undefined);
  // Nor does it hide or lift a denial that came before.
  assert.equal(after([false, true, 20], [false, null, 100]), "spending limit reached");
  assert.equal(after([false, null, 20], [false, null, 100], [null, null, 2]), "usage not allowed");
});

test("every order of Codex answers and failed reads leaves the block its open denials call for", async () => {
  const next = await codexRead(), WS = "workspace_member_credits_depleted", RL = "rate_limit_reached";
  const reads = [null, ...[true, false, null].flatMap((ordinary) => [true, false, null].flatMap((spend) =>
    [null, RL, WS].flatMap((type) => [null, 20, 100].map((used) => [ordinary, spend, used, type]))))];
  // The same rules written apart from the code: the denials still open, and whether a block outlives a failed read.
  const expected = (was, read) => {
    const [ordinary, spend, used, type] = read ?? [];
    if (!read || (used === null && type === null && ordinary === null && spend === null)) return { open: was.open, type: was.type === "workspace" ? was.type : null };
    if (ordinary === true) return { open: "", type: null };
    const open = new Set(was.open.split(",").filter(Boolean));
    if (ordinary === false && used !== 100 && type !== RL) open.add("ordinary");
    if (spend === true) open.add("spend");
    if (spend === false) open.delete("spend");
    return { open: [...open].sort().join(","), type: type === WS ? "workspace" : type === RL && used !== 100 ? "limit" : null };
  };
  // Every state the reads can reach, so orders of any length are covered.
  const states = [{ stored: {}, want: { open: "", type: null } }], seen = new Set([JSON.stringify(states[0])]);
  for (const { stored, want } of states) {
    for (const read of reads) {
      const state = { stored: next(stored, read), want: expected(want, read) }, limits = state.stored.codex.rate_limits;
      const says = `${JSON.stringify(stored.codex?.rate_limits ?? null)} then ${JSON.stringify(read)}`;
      const { open, type } = state.want, block = limits?.blocked;
      assert.equal(Boolean(block), Boolean(open || type), says);
      assert.deepEqual(Object.keys(block?.denied ?? {}).sort().join(","), open, says);
      const reasons = type === "workspace" ? ["workspace out of credits"] : open ? Object.values(block.denied) : ["rate limit reached"];
      if (block) assert.ok(reasons.includes(block.reason), says);
      if (read?.[2] != null) assert.equal(limits.five_hour.used_percentage, read[2], says);
      assert.equal(limits && ("block_unknown" in limits || "block_clear" in limits), limits && false, says);
      const id = JSON.stringify(state);
      if (!seen.has(id)) { seen.add(id); states.push(state); }
    }
  }
  assert.ok(states.length > 20, `${states.length} states`);
});
