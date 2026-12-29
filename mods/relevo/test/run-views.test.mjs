// Pure unit tests for Runs view helpers; runs without fake Herdr or GPUI shims.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import {
  OPENING_MS,
  isLeadTask,
  collectMergedUrls,
  linkedMergedUrls,
  orderRunTasks,
  buildRunTree,
  decideNotice,
  decisionLeavesTask,
  reviewOpenAskKey,
  toggleFindingPicks,
  taskDiffKey,
  isSafeDocRelPath,
  firstDocPreviewFile,
  archiveMonthFiles,
  fixesOfReviews,
  acceptButton,
  acceptEffectText,
} from "../lib/run-views.js";

test("OPENING_MS matches the 6-minute reviewer opening timeout", () => {
  assert.equal(OPENING_MS, 360000);
});

test("isLeadTask keeps non-PR tasks and picks only the review lead among sibling PR reviewers", () => {
  const plain = { id: "t1", state: "running" };
  const prUrl = "https://github.com/acme/app/pull/42";
  const done = { id: "r1", state: "accepted", pr: { url: prUrl } };
  const waiting = { id: "r2", state: "needs_you", pr: { url: prUrl } };
  const running = { id: "r3", state: "running", pr: { url: prUrl } };
  const tasks = [plain, done, running, waiting];

  assert.equal(isLeadTask(tasks, plain), true);
  assert.equal(isLeadTask(tasks, waiting), true);
  assert.equal(isLeadTask(tasks, done), false);
  assert.equal(isLeadTask(tasks, running), false);
});

test("collectMergedUrls and linkedMergedUrls merge remembered, landing, and landed train cars", () => {
  const remembered = { "https://github.com/acme/app/pull/1": true };
  const landing = {
    "https://github.com/acme/app/pull/2": { phase: "landed" },
    "https://github.com/acme/app/pull/3": { phase: "open" },
    "https://github.com/acme/app/pull/4": { phase: "done", mergedAt: 1700000000 },
  };
  const trains = {
    main: {
      cars: [
        { url: "https://github.com/acme/app/pull/5", status: "landed" },
        { url: "https://github.com/acme/app/pull/6", status: "queued" },
      ],
    },
  };

  const merged = collectMergedUrls(remembered, landing, trains);
  assert.deepEqual(merged, {
    "https://github.com/acme/app/pull/1": true,
    "https://github.com/acme/app/pull/2": true,
    "https://github.com/acme/app/pull/4": true,
    "https://github.com/acme/app/pull/5": true,
  });

  const goals = [
    { id: "g1", sources: ["pr:https://github.com/acme/app/pull/5", "issue:1", "pr:https://github.com/acme/app/pull/3"] },
    { id: "g2" }, // omits sources
  ];
  const tasks = [
    { id: "t1", worktree: { pr: "https://github.com/acme/app/pull/2" } },
    { id: "t2", worktree: { pr: "https://github.com/acme/app/pull/6" } },
  ];

  const linked = linkedMergedUrls(goals, tasks, merged);
  assert.deepEqual(Object.keys(linked), [
    "https://github.com/acme/app/pull/2",
    "https://github.com/acme/app/pull/5",
  ]);
  assert.deepEqual(linked, {
    "https://github.com/acme/app/pull/2": true,
    "https://github.com/acme/app/pull/5": true,
  });
});

test("orderRunTasks orders TASK_GROUPS, appends open and done only when requested, and deduplicates PR siblings", () => {
  const prUrl = "https://github.com/acme/app/pull/9";
  const lead = { id: "me-lead", state: "needs_you", pr: { url: prUrl } };
  const sibling = { id: "flight-sib", state: "running", pr: { url: prUrl } };
  const stuck = { id: "stuck-1", state: "blocked" };
  const flight = { id: "flight-1", state: "running" };
  const open = { id: "open-1", state: "ready" };
  const done = { id: "done-1", state: "accepted" };
  const bucket = {
    me: [lead],
    stuck: [stuck],
    flight: [sibling, flight],
    open: [open],
    done: [done],
    all: [lead, stuck, sibling, flight, open, done],
  };

  assert.deepEqual(orderRunTasks(bucket, false).map((t) => t.id), ["me-lead", "stuck-1", "flight-1"]);
  assert.deepEqual(orderRunTasks(bucket, true).map((t) => t.id), ["me-lead", "stuck-1", "flight-1", "open-1", "done-1"]);
});

test("buildRunTree sorts ready and closed newest-first and nests children by parent state", () => {
  const openParent = { goal: { id: "p-open" }, group: "me", closed: false, finishedAt: 0 };
  const openChildOfOpen = { goal: { id: "c-open", from: "p-open" }, group: "flight", closed: false, finishedAt: 100 };
  const closedChildOfOpen = { goal: { id: "c-closed", from: "p-open" }, group: "ready", closed: true, finishedAt: 200 };

  const readyOld = { goal: { id: "r-old" }, group: "ready", closed: false, finishedAt: 10 };
  const readyNew = { goal: { id: "r-new" }, group: "ready", closed: false, finishedAt: 50 };

  const closedParentOld = { goal: { id: "p-closed-old" }, group: "ready", closed: true, finishedAt: 300 };
  const closedParentNew = { goal: { id: "p-closed-new" }, group: "ready", closed: true, finishedAt: 400 };
  const closedChildOfClosed = { goal: { id: "c-of-closed", from: "p-closed-new" }, group: "ready", closed: true, finishedAt: 350 };
  const openChildOfClosed = { goal: { id: "open-of-closed", from: "p-closed-new" }, group: "flight", closed: false, finishedAt: 0 };

  const runs = [
    openParent,
    openChildOfOpen,
    closedChildOfOpen,
    readyOld,
    readyNew,
    closedParentOld,
    closedParentNew,
    closedChildOfClosed,
    openChildOfClosed,
  ];

  const tree = buildRunTree(runs, () => []);
  const byGroup = Object.fromEntries(tree.open.map((g) => [g.group, g.rows.map((r) => [r.entry.goal.id, r.depth])]));

  assert.deepEqual(byGroup.me, [
    ["p-open", 0],
    ["c-closed", 1],
    ["c-open", 1],
  ]);
  assert.deepEqual(byGroup.flight, [["open-of-closed", 0]]);
  assert.deepEqual(byGroup.ready, [
    ["r-new", 0],
    ["r-old", 0],
  ]);
  assert.deepEqual(
    tree.closed.map((r) => [r.entry.goal.id, r.depth]),
    [
      ["p-closed-new", 0],
      ["c-of-closed", 1],
      ["p-closed-old", 0],
    ],
  );
});

test("decideNotice formats every decision outcome and preserves commitWarning precedence over pushed", () => {
  const plainTask = { id: "t1" };
  const wtTask = { id: "t2", worktree: { branch: "relevo/t2" } };
  const adoptedTask = { id: "t3", worktree: { branch: "feat/x", adopted: true } };
  const prHeadTask = { id: "t4", worktree: { branch: "relevo/t4", prHead: "fix/login" } };

  assert.equal(decideNotice(wtTask, "changes", {}), "Feedback saved. The next result will return for your review.");
  assert.equal(decideNotice(plainTask, "accept", {}), "Acceptance saved.");
  assert.equal(decideNotice(wtTask, "accept", { commitError: "hook failed" }), "Accepted, but not committed: hook failed");
  assert.equal(decideNotice(wtTask, "accept", { commitWarning: "Run git status." }), "Accepted and committed, with one step left. Run git status.");
  assert.equal(
    decideNotice(prHeadTask, "accept", { pushed: "abc123" }),
    "Pushed to fix/login. The pull request's checks run again on GitHub.",
  );
  assert.equal(
    decideNotice(prHeadTask, "accept", {}),
    "Accepted and committed. Push to fix/login adds it to the pull request.",
  );
  assert.equal(
    decideNotice(wtTask, "accept", { prHead: "feat/remote" }),
    "Accepted and committed. Push to feat/remote adds it to the pull request.",
  );
  assert.equal(
    decideNotice(wtTask, "accept", { pr: "https://github.com/acme/app/pull/77" }),
    "Accepted, and the draft pull request is open: https://github.com/acme/app/pull/77",
  );
  assert.equal(
    decideNotice(wtTask, "accept", { prError: "gh auth expired" }),
    "Accepted and committed; the draft pull request didn't open: gh auth expired",
  );
  assert.equal(decideNotice(adoptedTask, "accept", {}), "Accepted and committed to its branch.");
  assert.equal(decideNotice(wtTask, "accept", {}), "Accepted and committed to its run branch.");
  assert.equal(
    decideNotice(prHeadTask, "accept", { commitWarning: "Index left dirty.", pushed: "abc123" }),
    "Accepted and committed, with one step left. Index left dirty.",
  );
});

test("decisionLeavesTask stays on task only for worktree accept without a PR or push", () => {
  const plain = { id: "t1" };
  const wt = { id: "t2", worktree: { branch: "relevo/t2" } };

  assert.equal(decisionLeavesTask(wt, "changes", {}), true);
  assert.equal(decisionLeavesTask(plain, "accept", {}), true);
  assert.equal(decisionLeavesTask(wt, "accept", { pr: "https://github.com/acme/app/pull/1" }), true);
  assert.equal(decisionLeavesTask(wt, "accept", { pushed: "deadbeef" }), true);
  assert.equal(decisionLeavesTask(wt, "accept", {}), false);
  assert.equal(decisionLeavesTask(wt, "accept", null), false);
});

test("reviewOpenAskKey tracks opening token, mark, and timeout boundary against OPENING_MS", () => {
  const baseAt = 1_000_000;
  const taskWithoutOpening = { id: "t1" };
  const taskWithOpening = { id: "t2", reviewerOpening: { mark: "m1", at: baseAt } };

  assert.equal(reviewOpenAskKey(taskWithoutOpening, "a1:0", baseAt), "a1:0  ");
  assert.equal(reviewOpenAskKey(taskWithOpening, "a1:0", baseAt + OPENING_MS), "a1:0 m1 false");
  assert.equal(reviewOpenAskKey(taskWithOpening, "a1:0", baseAt + OPENING_MS + 1), "a1:0 m1 true");
  assert.notEqual(
    reviewOpenAskKey(taskWithOpening, "a1:1", baseAt),
    reviewOpenAskKey(taskWithOpening, "a1:0", baseAt),
  );
});

test("toggleFindingPicks adds, completes, and removes picks without mutating the input Map", () => {
  const f1 = { level: "major", where: "a.js:1", issue: "first" };
  const f2 = { level: "minor", where: "b.js:2", issue: "second" };

  const initial = new Map();
  const one = toggleFindingPicks(initial, [f1]);
  assert.equal(initial.size, 0);
  assert.equal(one.size, 1);

  const both = toggleFindingPicks(one, [f1, f2]);
  assert.equal(one.size, 1);
  assert.equal(both.size, 2);

  const cleared = toggleFindingPicks(both, [f1, f2]);
  assert.equal(both.size, 2);
  assert.equal(cleared.size, 0);
});

test("taskDiffKey prefers commit over reviewedTree over latest snapshot commit", () => {
  assert.equal(taskDiffKey({ id: "t0", attempts: [] }), null);
  assert.equal(taskDiffKey({ id: "t1", worktree: {}, attempts: [] }), null);
  assert.equal(
    taskDiffKey({
      id: "t2",
      worktree: { commit: "c-final", reviewedTree: "c-rev" },
      attempts: [{ snapshot: { commit: "c-snap" } }],
    }),
    "t2:c-final",
  );
  assert.equal(
    taskDiffKey({
      id: "t3",
      worktree: { reviewedTree: "c-rev" },
      attempts: [{ snapshot: { commit: "c-snap" } }],
    }),
    "t3:c-rev",
  );
  assert.equal(
    taskDiffKey({
      id: "t4",
      worktree: {},
      attempts: [{ snapshot: { commit: "c-old" } }, { snapshot: { commit: "c-new" } }],
    }),
    "t4:c-new",
  );
});

test("isSafeDocRelPath rejects empty, absolute, and traversal paths and accepts relative paths", () => {
  assert.equal(isSafeDocRelPath(""), false);
  assert.equal(isSafeDocRelPath(null), false);
  assert.equal(isSafeDocRelPath("/etc/passwd"), false);
  assert.equal(isSafeDocRelPath(".."), false);
  assert.equal(isSafeDocRelPath("a/../b.md"), false);
  assert.equal(isSafeDocRelPath("docs/guide.md"), true);
});

test("firstDocPreviewFile returns the first markdown path only for complete docs-only worktree changes", () => {
  const wtTask = { id: "t1", worktree: { branch: "relevo/t1" } };
  const mdFiles = { list: [{ path: "notes.txt" }, { path: "docs/README.MD" }, { path: "docs/other.mdx" }], more: 0 };

  assert.equal(firstDocPreviewFile({ id: "t0" }, mdFiles), null);
  assert.equal(firstDocPreviewFile(wtTask, { ...mdFiles, more: 1 }), null);
  assert.equal(firstDocPreviewFile(wtTask, { list: [{ path: "docs/README.md" }, { path: "src/app.js" }], more: 0 }), null);
  assert.equal(firstDocPreviewFile(wtTask, { list: [{ path: "notes.txt" }], more: 0 }), null);
  assert.equal(firstDocPreviewFile(wtTask, mdFiles), "docs/README.MD");
});

test("archiveMonthFiles filters strictly to YYYY-MM.jsonl and sorts newest-first", () => {
  const stdout = "\n2025-11.jsonl\nnotes.txt\n2026-02.jsonl\n2026-01.jsonl.bak\n2026-01.jsonl\n2026-1.jsonl\n";
  assert.deepEqual(archiveMonthFiles(stdout), ["2026-02.jsonl", "2026-01.jsonl", "2025-11.jsonl"]);
});

test("fixesOfReviews returns the latest task per goal matching the reviewed PR URL", () => {
  const url = "https://github.com/acme/app/pull/55";
  const reviews = [{ id: "rev-1", pr: { url } }];
  const tasks = [
    { id: "t1", goalId: "g1", worktree: { prUrl: url } },
    { id: "t2", goalId: "g2", worktree: { prUrl: "https://github.com/acme/app/pull/99" } },
    { id: "t3", goalId: "g1", worktree: { prUrl: url } },
    { id: "t4", goalId: "g3", worktree: { prUrl: url } },
  ];

  assert.deepEqual(fixesOfReviews([], tasks), []);
  assert.deepEqual(fixesOfReviews([{ id: "rev-no-pr" }], tasks), []);
  assert.deepEqual(fixesOfReviews(reviews, tasks).map((t) => t.id), ["t3", "t4"]);
});

test("acceptButton and acceptEffectText require explicit draftEnabled === true and format all variants", () => {
  const engine = { enabled: true };
  const plain = { id: "t1", state: "needs_you" };
  const wt = { id: "t2", state: "needs_you", worktree: { branch: "relevo/t2" } };
  const adopted = { id: "t3", state: "needs_you", worktree: { branch: "feat/custom", adopted: true } };
  const prHead = { id: "t4", state: "needs_you", worktree: { branch: "relevo/t4", prHead: "fix/bug" } };
  const followUp = { id: "t5", state: "ready", dependsOn: ["t2"] };

  assert.deepEqual(acceptButton(wt, true, true), { cap: "enter", label: "Confirm accept" });
  assert.deepEqual(acceptButton(prHead, false, true), { cap: "a", label: "Accept and push to fix/bug" });
  assert.deepEqual(acceptButton(wt, false, true), { cap: "a", label: "Accept and open draft PR" });
  assert.deepEqual(acceptButton(wt, false, false), { cap: "a", label: "Accept" });
  assert.deepEqual(acceptButton(wt, false, undefined), { cap: "a", label: "Accept" });
  assert.deepEqual(acceptButton(wt, false), { cap: "a", label: "Accept" });
  assert.deepEqual(acceptButton(plain, false, true), { cap: "a", label: "Accept" });

  assert.equal(
    acceptEffectText(prHead, [prHead], engine, true),
    "Commits to run branch → pushes to fix/bug · Accepting finishes this task. No follow-up task is defined.",
  );
  assert.equal(
    acceptEffectText(wt, [wt, followUp], engine, true),
    "Commits to run branch → opens draft PR · 1 follow-up task will continue automatically when their agents are available.",
  );
  assert.equal(
    acceptEffectText(wt, [wt], engine, false),
    "Keeps worktree · commits to run branch · Accepting finishes this task. No follow-up task is defined.",
  );
  assert.equal(
    acceptEffectText(wt, [wt], engine, undefined),
    "Keeps worktree · commits to run branch · Accepting finishes this task. No follow-up task is defined.",
  );
  assert.equal(
    acceptEffectText(wt, [wt], engine),
    "Keeps worktree · commits to run branch · Accepting finishes this task. No follow-up task is defined.",
  );
  assert.equal(
    acceptEffectText(adopted, [adopted], engine, false),
    "Keeps worktree · commits to feat/custom · Accepting finishes this task. No follow-up task is defined.",
  );
  assert.equal(
    acceptEffectText(plain, [plain], engine, true),
    "Accepting finishes this task. No follow-up task is defined.",
  );
});

test("lib/run-views.js stays pure with zero Herdr, GPUI, config, or inbox imports", () => {
  const source = readFileSync(new URL("../lib/run-views.js", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  for (const spec of imports) {
    assert.ok(!["herdr", "gpui-kit", "gpui-base"].includes(spec), `forbidden runtime import: ${spec}`);
    assert.ok(!spec.includes("config.js"), `forbidden config import: ${spec}`);
    assert.ok(!/(?:^|\/)inbox[^/]*\.js$/.test(spec), `forbidden inbox import: ${spec}`);
  }
});
