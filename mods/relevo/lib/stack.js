// Stacked PR detection and rebase-onto planning. Pure.

export const PERMANENT_BRANCHES = new Set(["main", "master", "develop", "dev", "staging", "production", "prod", "release"]);
export const STACK_CACHE_MS = 5 * 60000;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const SHA = /^[0-9a-f]{40}$/;

export function isValidRefName(ref) {
  return typeof ref === "string" && SAFE_REF.test(ref) && !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".lock");
}

export function isPermanentBranch(branch) {
  if (typeof branch !== "string" || !branch) return false;
  const low = branch.toLowerCase();
  return PERMANENT_BRANCHES.has(low) || low.startsWith("release/");
}

// True when a PR targets a non-default, non-permanent feature branch in the same repository.
export function isStackedPR(pr, defaultBranch = "main") {
  if (!pr || pr.isDraft || pr.isCrossRepository) return false;
  const base = pr.baseRefName;
  if (!isValidRefName(base)) return false;
  if (base === defaultBranch || isPermanentBranch(base)) return false;
  return base !== pr.headRefName;
}

// Returns { from, into, tip, prNumber } when a stacked PR's newest base PR merged and its branch was deleted on origin.
export function detectMergedBase({ pr, basePRs = [], remoteBaseExists = false, defaultBranch = "main" }) {
  if (!isStackedPR(pr, defaultBranch) || remoteBaseExists) return null;
  const base = pr.baseRefName;
  const mine = (basePRs ?? []).filter((x) => x && !x.isCrossRepository && (!x.headRefName || x.headRefName === base));
  if (!mine.length || mine.some((x) => x.state === "OPEN")) return null;
  // Only match when the newest PR for that head branch actually merged (not closed-unmerged after a reused branch name).
  const newest = mine[0];
  if (newest.state !== "MERGED" || !isValidRefName(newest.baseRefName) || newest.baseRefName === base) return null;
  return {
    from: base,
    into: newest.baseRefName,
    tip: SHA.test(newest.headRefOid ?? "") ? newest.headRefOid : null,
    prNumber: Number.isInteger(newest.number) ? newest.number : null,
  };
}

// Builds exact git rebase --onto argv; requires a known 40-char forkPoint so squash-merged parent commits are never replayed.
export function rebasePlan({ targetRef, forkPoint = null }) {
  if (!isValidRefName(targetRef)) throw Error("Invalid rebase target branch");
  if (!forkPoint || !SHA.test(forkPoint)) return null;
  return {
    argv: ["rebase", "--onto", targetRef, forkPoint],
    command: `git rebase --onto ${targetRef} ${forkPoint}`,
  };
}
