// Systemic CI hold & merge-queue collateral detection: one red base branch should not flood Needs me with N PR alerts. Pure.
import { checksCut, checksOf } from "./github.js";

export const HOLD_TTL_MS = 6 * 3600000;
export const BASE_CACHE_MS = 120000;

const BAD_CONCLUSIONS = new Set(["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "BAD"]);
const CI_ONLY_REASONS = new Set(["CI failing", "CI cancelled", "behind its base"]);

export const baseKey = (repo, base) => `${repo}@${base}`;

// Sorted unique names of a PR's genuinely failed checks (cancelled checks are excluded).
export function failingCheckNames(pr) {
  return [...new Set(checksOf(pr).filter((c) => c.state === "bad").map((c) => c.name))].sort();
}

// Evaluates GitHub REST check-runs (or normalized check rows) on a base branch tip, keeping the newest run per name.
export function baseCheckVerdict(checkRuns, sha = null) {
  const list = Array.isArray(checkRuns) ? checkRuns : Array.isArray(checkRuns?.check_runs) ? checkRuns.check_runs : [];
  const newest = new Map();
  for (const run of list) {
    const name = run?.name ?? run?.context;
    if (!name) continue;
    const parsed = run.started_at ? Date.parse(run.started_at) : run.completed_at ? Date.parse(run.completed_at) : Infinity;
    const at = Number.isFinite(parsed) || parsed === Infinity ? parsed : -Infinity;
    const prev = newest.get(name);
    if (!prev || at >= prev.at) newest.set(name, { run, at });
  }
  const failing = [];
  let url = null;
  let headSha = sha;
  for (const [name, { run }] of newest) {
    headSha ??= run.head_sha ?? null;
    const status = String(run.status ?? "").toUpperCase();
    const conclusion = String(run.conclusion ?? run.state ?? "").toUpperCase();
    if (status && status !== "COMPLETED") continue;
    if (BAD_CONCLUSIONS.has(conclusion)) {
      failing.push(name);
      url ??= run.html_url ?? run.details_url ?? null;
    }
  }
  failing.sort();
  return { red: failing.length > 0, failing, url, sha: headSha };
}

// True when every failing check on the PR is already failing on its base branch (and the rollup wasn't truncated).
export function isCoveredByBase(pr, baseVerdict) {
  if (!pr || !baseVerdict?.red || !baseVerdict.failing?.length) return false;
  if (checksCut(pr)) return false;
  const names = failingCheckNames(pr);
  if (!names.length) return false;
  const onBase = new Set(baseVerdict.failing);
  return names.every((name) => onBase.has(name));
}

// A PR with review comments, requested changes, or merge conflicts still needs the author even if base CI is red.
export function onlyFailingCI(pr) {
  if (!pr) return false;
  if ((pr.threads ?? 0) > 0 || pr.mergeable === "CONFLICTING" || pr.reviewDecision === "CHANGES_REQUESTED") return false;
  const reasons = pr.reasons ?? [];
  return reasons.length > 0 && reasons.every((r) => CI_ONLY_REASONS.has(r));
}

// Detects when a PR was dropped from GitHub's merge queue as collateral rather than its own defect.
export function isMergeQueueCollateral(pr, groupRuns = []) {
  const num = pr?.number;
  if (!Number.isInteger(num) || !Array.isArray(groupRuns) || !groupRuns.length) {
    return { collateral: false, reason: null, groupSha: null, sharedChecks: [] };
  }
  const base = pr.baseRefName ?? "main";
  const sameBase = groupRuns.filter((g) => (g.base ?? "main") === base && Array.isArray(g.prs));
  const ownGroup = sameBase.find((g) => g.prs.includes(num));
  if (!ownGroup) return { collateral: false, reason: null, groupSha: null, sharedChecks: [] };
  const ownFailing = failingCheckNames(pr);
  const droppedOthers = (ownGroup.droppedPrs ?? []).filter((n) => n !== num);
  if (droppedOthers.length > 0 && ownFailing.length === 0) {
    return { collateral: true, reason: "other-pr-in-group", groupSha: ownGroup.sha ?? null, sharedChecks: ownGroup.checks ?? [] };
  }
  const ownChecks = [...new Set(ownGroup.checks ?? [])];
  if (ownChecks.length > 0) {
    const ownSet = new Set(ownGroup.prs);
    const shared = new Set();
    for (const other of sameBase) {
      if (other === ownGroup || (ownGroup.sha && other.sha === ownGroup.sha)) continue;
      if (other.prs.some((n) => ownSet.has(n))) continue;
      for (const c of other.checks ?? []) if (ownChecks.includes(c)) shared.add(c);
    }
    if (shared.size > 0 && ownChecks.every((c) => shared.has(c)) && ownFailing.every((c) => shared.has(c))) {
      return { collateral: true, reason: "shared-group-check", groupSha: ownGroup.sha ?? null, sharedChecks: [...shared].sort() };
    }
  }
  return { collateral: false, reason: null, groupSha: null, sharedChecks: [] };
}

// Computes active systemic holds across open PRs, enforcing HOLD_TTL_MS and building one summary per (repo, base).
export function applySystemicHolds(prs, baseStatuses = {}, { now = Date.now(), priorHolds = {} } = {}) {
  const holds = {};
  const byUrl = new Map();
  const groups = new Map();
  // Preserve prior holds whose base status is unknown this scan; clear only once base is confirmed green.
  for (const [key, prev] of Object.entries(priorHolds ?? {})) {
    const verdict = baseStatuses[key];
    if (verdict === undefined && prev && now - prev.since <= HOLD_TTL_MS * 2) holds[key] = prev;
    else if (verdict?.red && prev?.expired) holds[key] = prev;
  }
  for (const pr of prs ?? []) {
    if (!pr?.url || !pr.repo || !pr.baseRefName) continue;
    if (!onlyFailingCI(pr)) continue;
    const key = baseKey(pr.repo, pr.baseRefName);
    const verdict = baseStatuses[key];
    if (!isCoveredByBase(pr, verdict)) continue;
    const prev = priorHolds?.[key];
    const since = prev?.since ?? now;
    if (prev?.expired || now - since > HOLD_TTL_MS) {
      // Keep the expired marker while base stays red so the next poll does not start a fresh 6h hold.
      holds[key] = { since, checks: prev?.checks ?? failingCheckNames(pr), expired: true };
      continue;
    }
    const checks = failingCheckNames(pr);
    const hold = { key, repo: pr.repo, base: pr.baseRefName, checks, url: verdict.url ?? null, since };
    byUrl.set(pr.url, hold);
    if (!groups.has(key)) {
      groups.set(key, {
        id: `systemic-${key}`,
        key,
        repo: pr.repo,
        base: pr.baseRefName,
        checks: new Set(),
        prs: [],
        url: verdict.url ?? `https://github.com/${pr.repo}/commits/${encodeURIComponent(pr.baseRefName)}`,
        since,
      });
    }
    const g = groups.get(key);
    for (const c of checks) g.checks.add(c);
    g.prs.push(pr.number);
    holds[key] = { since, checks: [...g.checks].sort() };
  }
  const summaries = [...groups.values()].map((g) => ({
    ...g,
    checks: [...g.checks].sort(),
    prs: [...new Set(g.prs)].sort((a, b) => a - b),
  }));
  return { holds, byUrl, summaries };
}
