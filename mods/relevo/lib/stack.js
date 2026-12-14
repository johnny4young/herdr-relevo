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

// Parses `git worktree list --porcelain` (or `--porcelain -z`) into `{ path, branch, detached }` entries.
export function parseWorktreeList(porcelain) {
  if (typeof porcelain !== "string") return [];
  const lines = porcelain.includes("\0") ? porcelain.split("\0") : porcelain.split(/\r?\n/);
  const entries = [];
  let cur = null;
  for (const line of lines) {
    if (!line) {
      if (cur?.path) entries.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null, detached: false };
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice(7);
    } else if (cur && line === "detached") {
      cur.detached = true;
    }
  }
  if (cur?.path) entries.push(cur);
  return entries;
}

// Finds the worktree path that has `refs/heads/<branch>` checked out in `git worktree list --porcelain`.
export function findBranchWorktree(porcelain, branch) {
  if (typeof porcelain !== "string" || !isValidRefName(branch)) return null;
  const want = `refs/heads/${branch}`;
  const hit = parseWorktreeList(porcelain).find((e) => e.branch === want);
  return hit ? hit.path : null;
}

// Formats the Reviews toast notification for a restack result.
export function restackNotice(name, move, res = {}) {
  if (res.ok) {
    const title = `Restacked ${name} onto ${move.into}`;
    const sha = res.rebased?.slice(0, 7);
    const localNote = res.localSkipped === "checked-out-elsewhere"
      ? `local branch left unchanged (checked out${res.localWorktree ? ` in ${res.localWorktree}` : " in a worktree"})`
      : res.localSkipped === "dirty"
        ? "local branch left unchanged (working tree has uncommitted changes)"
        : res.localSkipped === "local-moved"
          ? "local branch moved during restack and was left unchanged"
          : res.localSkipped
            ? "local branch left unchanged"
            : null;
    const prefix = res.pushed === false ? "Rebased" : "Rebased remotely";
    if (res.prError && localNote) {
      return { title, body: `${prefix}; ${localNote}, and PR retarget failed: ${res.prError}`, level: "warning" };
    }
    if (res.prError) {
      return { title, body: `Rebased, but: ${res.prError}`, level: "warning" };
    }
    if (localNote) {
      return { title, body: `${prefix}${sha ? ` (${sha})` : ""}; ${localNote}`, level: "warning" };
    }
    return { title, body: sha ? `Rebased cleanly (${sha})` : "Rebased cleanly", level: "success" };
  }
  if (res.conflict?.length) {
    return { title: `Restack conflict · ${name}`, body: `Aborted cleanly; conflicts in ${res.conflict.slice(0, 3).join(", ")}`, level: "warning" };
  }
  return { title: `Could not restack · ${name}`, body: res.todo || "Checkout not ready", level: "warning" };
}
