import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyStuck, formatStats, summarizeStuck } from "../lib/stuck-stats.js";
import { dayKey, summarize } from "../lib/usage.js";

const NOW = new Date("2026-11-30T12:00:00Z");

test("classifyStuck separates limit, delivery, timeout, reviewer rejection, test, git/ci and other", () => {
  assert.equal(classifyStuck({ stoppedBy: "limit", error: "timeout" }), "plan-limit");
  assert.equal(classifyStuck({ attempts: [{ delivery: "uncertain" }] }), "delivery-lost");
  assert.equal(classifyStuck({ error: "Attempt timed out after 20m" }), "timeout");
  assert.equal(classifyStuck({ attempts: [{ role: "reviewer", report: { status: "changes_requested" } }] }), "reviewer-rejected");
  assert.equal(classifyStuck({ error: "vitest failed: 2 assertions failed" }), "test-fail");
  assert.equal(classifyStuck({ error: "git merge conflict on main" }), "git-or-ci");
  assert.equal(classifyStuck({ error: "unexpected state" }), "other");
});

test("summarizeStuck aggregates by cause, repo and repeated reviewer findings within the window", () => {
  const state = {
    tasks: [
      {
        id: "t1", goalId: "g1", state: "blocked", root: "/me/.herdr/worktrees/dotfiles/fix-a1b2c3", worktree: { path: "/me/.herdr/worktrees/dotfiles/fix-a1b2c3", base: "/work/dotfiles" }, updatedAt: "2026-11-29T10:00:00Z",
        attempts: [{ role: "reviewer", at: "2026-11-29T10:00:00Z", report: { status: "changes_requested", findings: [{ level: "major", where: "src/a.ts", issue: "missing null guard" }] } }],
      },
      {
        id: "t2", goalId: "g1", state: "accepted", root: "/me/.herdr/worktrees/dotfiles/review-7-abc1234-first", updatedAt: "2026-11-29T11:00:00Z",
        attempts: [{ role: "reviewer", at: "2026-11-29T11:00:00Z", report: { status: "changes_requested", findings: [{ level: "major", where: "lib/a.ts", issue: "missing null guard" }] } }],
      },
      { id: "t3", goalId: "g2", state: "failed", root: "/work/portavoz", stoppedBy: "limit", updatedAt: "2026-11-28T10:00:00Z", attempts: [] },
      { id: "t-old", goalId: "g2", state: "failed", error: "timeout", updatedAt: "2026-09-01T10:00:00Z", attempts: [] },
    ],
  };
  const s = summarizeStuck(state, { days: 7, now: NOW });
  assert.equal(s.totalTasks, 3);
  assert.equal(s.stuckCount, 2);
  assert.equal(s.retriedCount, 2);
  assert.deepEqual(s.byCause, [{ cause: "plan-limit", count: 1 }, { cause: "reviewer-rejected", count: 1 }]);
  assert.deepEqual(s.byRepo, [
    { repo: "dotfiles", total: 2, stuck: 1, rejected: 2 },
    { repo: "portavoz", total: 1, stuck: 1, rejected: 0 },
  ]);
  assert.deepEqual(s.topFindings, [{ label: "a.ts: missing null guard", count: 2 }]);
});

test("formatStats renders cache ratios, lowest-cache projects and stuck breakdown", () => {
  const today = dayKey(NOW);
  const usage = summarize({
    rows: [
      { day: today, account: "personal", surface: "terminal", project: "dotfiles", kind: "main", model: "m", input: 1000, write: 9000, read: 90000, output: 2000, msgs: 10, pause_write: 4000, pauses: 1 },
      { day: today, account: "personal", surface: "agy", project: "portavoz", kind: "main", model: "m", input: 0, write: 15000, read: 5000, output: 1000, msgs: 5, pause_write: 0, pauses: 0 },
    ],
  }, 7, null, NOW);
  const stuck = summarizeStuck({
    tasks: [{ id: "t1", goalId: "g1", state: "failed", root: "/work/portavoz", error: "vitest test suite failed", updatedAt: "2026-11-29T10:00:00Z" }],
  }, { days: 7, now: NOW });
  const text = formatStats({ usage, stuck, days: 7 });
  assert.match(text, /Relevo stats \(7d\)/);
  assert.match(text, /79% hit/);
  assert.match(text, /paused\s+1x/);
  assert.match(text, /portavoz\s+25% hit/);
  assert.match(text, /test-fail\s+1/);
});
