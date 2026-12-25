// Land Train state machine: merges >=2 ready PRs in order per repo, updating each next branch and verifying its
// update commit before merging; pure for tests.
import { mergeFlag, prMoves } from "./land.js";

export const TRAINS = "relevo.trains";
export const TRAINS_FILE = "relevo-workflow/trains.json";

export const usesNativeMergeQueue = (pr) => Boolean(pr?.mergeQueueEntry || pr?.repository?.mergeQueue);

// Groups ready-to-land PRs by repository, returning repos with >=2 eligible PRs (oldest first).
export function trainEligible(prs) {
  const byRepo = new Map();
  for (const pr of prs ?? []) {
    if (!pr?.repo || !pr?.url || usesNativeMergeQueue(pr)) continue;
    if (!prMoves(pr).land) continue;
    const list = byRepo.get(pr.repo) ?? [];
    list.push(pr);
    byRepo.set(pr.repo, list);
  }
  const out = [];
  for (const [repo, list] of byRepo) {
    if (list.length < 2) continue;
    const ordered = [...list].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    out.push({ repo, base: ordered[0].baseRefName || "main", prs: ordered });
  }
  return out;
}

export function createTrain({ id, repo, base = "main", prs, now = Math.round(Date.now() / 1000) }) {
  return {
    id, repo, base, status: "running", index: 0, at: now, updatedAt: now,
    cars: prs.map((pr) => ({
      number: pr.number, url: pr.url, title: pr.title ?? `PR #${pr.number}`,
      branch: pr.headRefName ?? null, headRefOid: pr.headRefOid ?? null,
      mergeFlag: mergeFlag(pr.repository), status: "queued", note: null,
    })),
  };
}

// Moves the car at `index` up (-1) or down (+1) in the confirmation sheet.
export function reorderCars(cars, index, delta) {
  const next = index + delta;
  if (index < 0 || next < 0 || index >= cars.length || next >= cars.length) return cars;
  const copy = [...cars];
  const [moved] = copy.splice(index, 1);
  copy.splice(next, 0, moved);
  return copy;
}

// Verifies that `gh pr update-branch` produced a pure merge/update commit from the reviewed head + new base tip,
// refusing unexpected external commits pushed while the train was advancing.
export function verifyUpdateCommit({ newHead, parents = [], expectedOldHead, expectedBaseTip = null }) {
  if (!newHead || !expectedOldHead) return { ok: false, reason: "Missing commit SHA to verify" };
  if (newHead === expectedOldHead) return { ok: true };
  const list = (parents ?? []).filter(Boolean);
  if (!list.length) return { ok: false, reason: "Could not read parent commits of updated branch" };
  if (!list.includes(expectedOldHead)) {
    return { ok: false, reason: "External commits pushed — review before landing" };
  }
  if (list.length === 1) return { ok: true };
  if (list.length === 2 && (!expectedBaseTip || list.includes(expectedBaseTip))) return { ok: true };
  return { ok: false, reason: "Unexpected merge parents after branch update" };
}

export function trainSummary(train) {
  if (!train?.cars?.length) return "Empty train";
  const total = train.cars.length;
  const landed = train.cars.filter((c) => c.status === "landed").length;
  const paused = train.cars.find((c) => c.status === "paused");
  if (train.status === "landed" || landed === total) return `Landed all ${total} PRs`;
  if (train.status === "cancelled") return `Cancelled (${landed} of ${total} landed)`;
  if (paused) return `Paused on #${paused.number}: ${paused.note || "needs attention"}`;
  const active = train.cars.find((c) => ["merging", "updating", "ci"].includes(c.status));
  const verb = { merging: "merging", updating: "updating", ci: "waiting on CI for" }[active?.status];
  return active ? `${landed} of ${total} landed · ${verb} #${active.number}` : `${landed} of ${total} landed`;
}
