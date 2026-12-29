// Pure view-model, grouping, formatting, and validation helpers for the Runs panel.
import { findingKey, reviewLead } from "./deep-review.js";
import { RUN_GROUPS, TASK_GROUPS, isMerged, parentRun } from "./run-panel.js";
import { isDocsOnlyChange } from "./run-report.js";
import { commitTrouble } from "./run-words.js";
import { acceptanceEffect, draftOnAccept } from "./workflow-navigation.js";

// Each opening runs in one process that goes on if the panel closes; Herdr ends it at this limit.
export const OPENING_MS = 360000;

// A deep review is one row, whatever its reviewers are doing: the reviewer most in need of you stands for it.
export const isLeadTask = (tasks, task) => !task.pr || reviewLead(tasks.filter((x) => x.pr?.url === task.pr.url))?.id === task.id;

// URLs known to have merged: the remembered ones and what the landing list and Land Trains show now.
export function collectMergedUrls(remembered = {}, landing = {}, trains = {}) {
  const merged = { ...(remembered ?? {}) };
  for (const [url, entry] of Object.entries(landing ?? {})) if (isMerged(entry)) merged[url] = true;
  for (const train of Object.values(trains ?? {})) {
    for (const car of train?.cars ?? []) if (car.status === "landed") merged[car.url] = true;
  }
  return merged;
}

export function linkedMergedUrls(goals = [], tasks = [], merged = {}) {
  const linked = new Set([
    ...(goals ?? []).flatMap((goal) => (goal?.sources ?? []).filter((key) => key.startsWith("pr:")).map((key) => key.slice(3))),
    ...(tasks ?? []).map((task) => task?.worktree?.pr).filter(Boolean),
  ]);
  return Object.fromEntries([...linked].filter((url) => merged?.[url]).sort().map((url) => [url, true]));
}

export function orderRunTasks(bucket, includeRest = false) {
  return [...TASK_GROUPS, ...(includeRest ? ["open", "done"] : [])]
    .flatMap((turn) => bucket[turn] ?? [])
    .filter((task) => isLeadTask(bucket.all ?? [], task));
}

// The runs in list order: by turn, finished ones newest first, and a run's child runs right under it.
export function buildRunTree(runs, tasksOf) {
  const newest = (a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0);
  const parent = new Map(runs.map((e) => [e, parentRun(e, runs, tasksOf)]));
  // An open parent takes all its children; a closed one only its closed ones.
  const nested = (e) => { const p = parent.get(e); return p && (!p.closed || e.closed) ? p : null; };
  const kids = (p) => runs.filter((e) => nested(e) === p).sort(newest);
  const withKids = (list) => list.filter((e) => !nested(e)).flatMap((e) => [{ entry: e, depth: 0 }, ...kids(e).map((k) => ({ entry: k, depth: 1 }))]);
  const open = RUN_GROUPS.map(([group, label]) => ({ group, label, rows: withKids(runs.filter((e) => !e.closed && e.group === group).sort(group === "ready" ? newest : () => 0)) }));
  return { open, closed: withKids(runs.filter((e) => e.closed).sort(newest)) };
}

export function decideNotice(task, outcome, result = {}) {
  const res = result ?? {};
  const kept = outcome === "accept" && Boolean(task.worktree);
  const trouble = commitTrouble(res);
  return outcome !== "accept" ? "Feedback saved. The next result will return for your review."
    : !kept ? "Acceptance saved."
    : trouble ? trouble
    : res.pushed ? `Pushed to ${task.worktree.prHead}. The pull request's checks run again on GitHub.`
    : task.worktree.prHead || res.prHead ? `Accepted and committed. Push to ${task.worktree.prHead ?? res.prHead} adds it to the pull request.`
    : res.pr ? `Accepted, and the draft pull request is open: ${res.pr}`
    : res.prError ? `Accepted and committed; the draft pull request didn't open: ${res.prError}`
    : task.worktree.adopted ? "Accepted and committed to its branch."
    : "Accepted and committed to its run branch.";
}

// A pull request fix leaves once its push lands; a draft PR run once its PR is open.
export function decisionLeavesTask(task, outcome, result = {}) {
  const kept = outcome === "accept" && Boolean(task.worktree);
  return !kept || (outcome === "accept" && Boolean(result?.pr || result?.pushed));
}

export function reviewOpenAskKey(task, opening, now = Date.now()) {
  const by = task?.reviewerOpening;
  return `${opening} ${by?.mark ?? ""} ${by ? now - by.at > OPENING_MS : ""}`;
}

export function toggleFindingPicks(current, list) {
  const items = new Map(current), keys = list.map(findingKey);
  if (keys.every((k) => items.has(k))) keys.forEach((k) => items.delete(k));
  else list.forEach((f) => items.set(findingKey(f), f));
  return items;
}

export function taskDiffKey(task) {
  const wt = task?.worktree;
  const kept = wt && (wt.commit ?? wt.reviewedTree ?? [...(task.attempts ?? [])].reverse().find((a) => a.snapshot?.commit)?.snapshot.commit);
  return kept ? `${task.id}:${kept}` : null;
}

export function isSafeDocRelPath(relPath) {
  return Boolean(relPath) && typeof relPath === "string" && !relPath.startsWith("/") && !relPath.split("/").includes("..");
}

export function firstDocPreviewFile(task, files) {
  if (!task?.worktree || !files || files.more > 0 || !isDocsOnlyChange(files.list)) return null;
  return files.list.find((f) => /\.(md|mdx|markdown)$/i.test(f.path))?.path ?? null;
}

export function archiveMonthFiles(stdout) {
  return String(stdout ?? "").split("\n").filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort().reverse();
}

export function fixesOfReviews(reviews, workflowTasks = []) {
  const url = reviews?.[0]?.pr?.url;
  if (!url) return [];
  const byGoal = new Map();
  for (const x of workflowTasks ?? []) if (x.worktree?.prUrl === url) byGoal.set(x.goalId, x);
  return [...byGoal.values()];
}

export function acceptButton(task, confirming, draftEnabled) {
  if (confirming) return { cap: "enter", label: "Confirm accept" };
  const label = task.worktree?.prHead ? `Accept and push to ${task.worktree.prHead}`
    : draftOnAccept(task, draftEnabled === true) ? "Accept and open draft PR"
    : "Accept";
  return { cap: "a", label };
}

export function acceptEffectText(task, tasks, engine, draftEnabled) {
  const branch = task.worktree?.adopted ? task.worktree.branch : "run branch";
  return [
    task.worktree?.prHead ? `Commits to ${branch} → pushes to ${task.worktree.prHead}`
      : draftOnAccept(task, draftEnabled === true) ? `Commits to ${branch} → opens draft PR`
      : task.worktree ? `Keeps worktree · commits to ${branch}` : "",
    acceptanceEffect(task, tasks, engine),
  ].filter(Boolean).join(" · ");
}
