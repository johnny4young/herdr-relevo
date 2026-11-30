import { test } from "node:test";
import assert from "node:assert/strict";

import {
  HOLD_TTL_MS,
  applySystemicHolds,
  baseCheckVerdict,
  baseKey,
  failingCheckNames,
  isCoveredByBase,
  isMergeQueueCollateral,
  onlyFailingCI,
} from "../lib/systemic-ci.js";
import { prReason, prTurn } from "../lib/lanes.js";

function makePR({ number = 1, repo = "acme/app", base = "main", checks = [], reasons = ["CI failing"], threads = 0, mergeable = "MERGEABLE", reviewDecision = null, hasNextPage = false } = {}) {
  return {
    number,
    repo,
    url: `https://github.com/${repo}/pull/${number}`,
    baseRefName: base,
    updatedAt: new Date().toISOString(),
    reasons,
    threads,
    mergeable,
    reviewDecision,
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            state: checks.some((c) => c.conclusion === "FAILURE") ? "FAILURE" : "SUCCESS",
            contexts: { pageInfo: { hasNextPage }, nodes: checks },
          },
        },
      }],
    },
  };
}

test("failingCheckNames keeps only bad latest checks and excludes cancelled ones", () => {
  const pr = makePR({
    checks: [
      { name: "lint", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z" },
      { name: "lint", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:05:00Z" },
      { name: "test", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-01T00:01:00Z" },
      { name: "e2e", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-01-01T00:01:00Z" },
    ],
  });
  assert.deepEqual(failingCheckNames(pr), ["test"]);
});

test("baseCheckVerdict evaluates newest run per check name", () => {
  const verdict = baseCheckVerdict({
    check_runs: [
      { name: "build", status: "COMPLETED", conclusion: "failure", started_at: "2026-01-01T00:00:00Z", html_url: "https://github.com/acme/app/runs/1" },
      { name: "build", status: "COMPLETED", conclusion: "success", started_at: "2026-01-01T00:10:00Z", html_url: "https://github.com/acme/app/runs/2" },
      { name: "lint", status: "COMPLETED", conclusion: "failure", started_at: "2026-01-01T00:05:00Z", html_url: "https://github.com/acme/app/runs/3" },
    ],
  });
  assert.equal(verdict.red, true);
  assert.deepEqual(verdict.failing, ["lint"]);
  assert.equal(verdict.url, "https://github.com/acme/app/runs/3");
});

test("isCoveredByBase requires every failing PR check to be red on base and rollup untruncated", () => {
  const base = { red: true, failing: ["lint", "test"] };
  const covered = makePR({ checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] });
  const extraFailure = makePR({
    checks: [
      { name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
      { name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
    ],
  });
  const truncated = makePR({ checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }], hasNextPage: true });
  assert.equal(isCoveredByBase(covered, base), true);
  assert.equal(isCoveredByBase(extraFailure, base), false);
  assert.equal(isCoveredByBase(truncated, base), false);
});

test("onlyFailingCI keeps PRs with review comments or conflicts actionable", () => {
  assert.equal(onlyFailingCI(makePR({ reasons: ["CI failing"] })), true);
  assert.equal(onlyFailingCI(makePR({ reasons: ["CI failing"], threads: 1 })), false);
  assert.equal(onlyFailingCI(makePR({ reasons: ["CI failing"], mergeable: "CONFLICTING" })), false);
  assert.equal(onlyFailingCI(makePR({ reasons: ["CI failing", "review from alice"] })), false);
});

test("applySystemicHolds demotes base-covered PRs, emits one summary per base, and expires after HOLD_TTL_MS", () => {
  const pr1 = makePR({ number: 10, checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] });
  const pr2 = makePR({ number: 12, checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] });
  const prWithComments = makePR({ number: 15, threads: 2, checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] });
  const key = baseKey("acme/app", "main");
  const statuses = { [key]: { red: true, failing: ["lint"], url: "https://github.com/acme/app/runs/9" } };

  const t0 = 1_700_000_000_000;
  const res = applySystemicHolds([pr1, pr2, prWithComments], statuses, { now: t0 });
  assert.equal(res.byUrl.has(pr1.url), true);
  assert.equal(res.byUrl.has(pr2.url), true);
  assert.equal(res.byUrl.has(prWithComments.url), false);
  assert.equal(res.summaries.length, 1);
  assert.deepEqual(res.summaries[0].prs, [10, 12]);
  assert.deepEqual(res.summaries[0].checks, ["lint"]);

  // Lane demotion + reason wording
  const hold = res.byUrl.get(pr1.url);
  assert.equal(prTurn(pr1, { systemic: hold }), "flight");
  assert.equal(prReason(pr1, { systemic: hold }), "base main failing (lint)");

  // After HOLD_TTL_MS, holds expire and stay expired on subsequent polls while base stays red.
  const expired = applySystemicHolds([pr1, pr2], statuses, { now: t0 + HOLD_TTL_MS + 1000, priorHolds: res.holds });
  assert.equal(expired.byUrl.size, 0);
  assert.equal(expired.summaries.length, 0);
  assert.equal(expired.holds[key]?.expired, true);

  const nextPoll = applySystemicHolds([pr1, pr2], statuses, { now: t0 + HOLD_TTL_MS + 180000, priorHolds: expired.holds });
  assert.equal(nextPoll.byUrl.size, 0, "expired hold must not reset and re-suppress on next scan");

  // Once base turns green, expired hold is dropped.
  const green = applySystemicHolds([pr1, pr2], { [key]: { red: false, failing: [] } }, { now: t0 + HOLD_TTL_MS + 240000, priorHolds: nextPoll.holds });
  assert.equal(green.holds[key], undefined);
});

test("isMergeQueueCollateral distinguishes collateral drops from own PR defects", () => {
  const cleanPr = makePR({ number: 20, checks: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] });
  const collateralByOther = isMergeQueueCollateral(cleanPr, [
    { sha: "aaa", base: "main", prs: [20, 21], checks: ["e2e"], droppedPrs: [20, 21] },
  ]);
  assert.equal(collateralByOther.collateral, true);
  assert.equal(collateralByOther.reason, "other-pr-in-group");

  const sharedGroup = isMergeQueueCollateral(
    makePR({ number: 30, checks: [{ name: "flake", status: "COMPLETED", conclusion: "FAILURE" }] }),
    [
      { sha: "g1", base: "main", prs: [30], checks: ["flake"], droppedPrs: [30] },
      { sha: "g2", base: "main", prs: [40], checks: ["flake"], droppedPrs: [40] },
    ],
  );
  assert.equal(sharedGroup.collateral, true);
  assert.equal(sharedGroup.reason, "shared-group-check");

  const ownDefect = isMergeQueueCollateral(
    makePR({ number: 50, checks: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }] }),
    [{ sha: "g3", base: "main", prs: [50], checks: ["unit"], droppedPrs: [50] }],
  );
  assert.equal(ownDefect.collateral, false);
});
