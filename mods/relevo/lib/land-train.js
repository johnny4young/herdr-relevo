// A Land Train: several ready PRs of one base branch, merged in the order a person confirmed. Pure, for the tests.
import { checksCut, checksOf, unresolved } from "./github.js";
import { prMoves } from "./land.js";

export const TRAINS_FILE = "relevo-workflow/trains.json";
// The runner writes at least this often. Past it, it is gone or the computer slept, and its train is over either way: readers
// say it stopped, and a runner that wakes later stops too.
export const STALLED_AFTER = 300;

// The PRs that could land one after another: two or more ready ones on the same base, oldest first. A base with a
// merge queue orders its own, and a PR whose checks or comments don't all fit in one read can't be watched.
export function trainGroups(prs) {
  const groups = new Map();
  for (const pr of prs) {
    if (!pr.id || !pr.headRefOid || pr.isMergeQueueEnabled || !prMoves(pr).land || !REVIEWED(pr) || !seenWhole(pr)) continue;
    const key = `${pr.repo}:${pr.baseRefName}`;
    if (!groups.has(key)) groups.set(key, { repo: pr.repo, base: pr.baseRefName, prs: [] });
    groups.get(key).prs.push(pr);
  }
  return [...groups.values()].filter((g) => g.prs.length > 1).map((g) => ({ ...g, prs: g.prs.sort((a, b) => a.number - b.number) }));
}

export function moveCar(cars, index, delta) {
  const to = index + delta, next = [...cars];
  if (!cars[index] || !cars[to]) return cars;
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

// The commit GitHub's own Update branch makes: signed by GitHub, a merge of the base (its second parent, read apart) into
// the head the person confirmed. A conflict resolved on GitHub's page looks the same, so what it changes is compared too.
export const isBranchUpdate = (commit, head) => commit?.parents?.length === 2 && commit.parents[0] === head
  && commit.committer === "web-flow" && commit.verified === true;

// Two diffs that make the same change: only line numbers and blob names may differ. A binary file keeps its blob names,
// all its diff says.
const change = (diff) => diff.split(/^(?=diff --git )/m).map((file) => (/^(?:Binary files |GIT binary patch)/m.test(file) ? file : file.replace(/^index .*\n/m, ""))
  .replace(/^@@ .*$/gm, "@@")).join("");
export const sameChange = (a, b) => typeof a === "string" && typeof b === "string" && change(a) === change(b);

// The checks a head has, once per check: two workflows can each have a "test".
export const checkNames = (pr) => checksOf(pr).map((c) => c.name);
// The confirmed checks that haven't passed, and those of them that aren't even there. Some run only when a PR opens or
// is edited, so an update never starts them again.
export function openChecks(pr, expected) {
  const all = checksOf(pr), names = [...new Set(expected)], count = (list, name) => list.filter((n) => n === name).length, ok = all.filter((c) => c.state === "ok");
  const short = (list) => names.filter((name) => count(list.map((c) => c.name), name) < count(expected, name));
  return { waiting: short(ok), missing: short(all), running: all.some((c) => c.state === "run") };
}

const seenWhole = (pr) => !checksCut(pr) && !checkNodes(pr).includes(null) && !pr.reviewThreads?.pageInfo?.hasNextPage;
const checkNodes = (pr) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];

// GitHub can answer in part. Without every field the merge depends on, the answer counts as none.
export function readWhole(pr) {
  if (pr?.state !== "OPEN") return Boolean(pr?.state);
  const commit = pr.commits?.nodes?.[0]?.commit, rollup = commit?.statusCheckRollup, lists = [pr.reviewThreads, pr.comments, pr.said, ...(rollup ? [rollup.contexts] : [])];
  return [pr.headRefOid, pr.baseRefName, pr.mergeable, pr.mergeStateStatus].every((x) => typeof x === "string") && [pr.isDraft, pr.isMergeQueueEnabled].every((x) => typeof x === "boolean")
    && pr.reviewDecision !== undefined && Boolean(commit) && rollup !== undefined && lists.every((l) => Array.isArray(l?.nodes) && !l.nodes.includes(null));
}

// Something others said after `seen`, when the PR on screen was last updated. An approval asks for nothing.
function answered(pr, seen) {
  const after = (at) => !(Date.parse(at) <= Date.parse(seen));
  return pr.comments.nodes.some((c) => !c.viewerDidAuthor && after(c.createdAt))
    || pr.said.nodes.some((r) => !r.viewerDidAuthor && r.state !== "APPROVED" && r.state !== "DISMISSED" && after(r.submittedAt));
}

const REVIEWED = (pr) => pr.reviewDecision !== "REVIEW_REQUIRED" && pr.reviewDecision !== "CHANGES_REQUESTED";

// How a PR of the sheet differs from what the scan reads now, or null: the person confirms what they see.
export function changedSince(asked, now) {
  if (!now) return "Not ready now";
  if (now.headRefOid !== asked.headRefOid) return "New commits";
  return JSON.stringify(checkNames(now).sort()) === JSON.stringify(checkNames(asked).sort()) ? null : "Its checks changed";
}

// What the runner does next with a PR at a head it accepts: { do: "merge" | "wait" | "landed" } or { stop: why }.
// `expected`: the checks of the head the person confirmed. A new head has none for a moment, which GitHub calls clean.
// `seen`: when the PR they confirmed was last updated.
export function nextStep(pr, { base, expected, seen }) {
  if (pr.state === "MERGED") return { do: "landed" };
  if (pr.state !== "OPEN") return { stop: "Closed without merging" };
  if (pr.isDraft) return { stop: "Turned into a draft" };
  if (pr.baseRefName !== base) return { stop: `Now targets ${pr.baseRefName}` };
  if (pr.isMergeQueueEnabled) return { stop: `${base} has a merge queue: add it there` };
  if (!REVIEWED(pr)) return { stop: pr.reviewDecision === "REVIEW_REQUIRED" ? "Needs a review" : "Changes requested" };
  if (unresolved(pr)) return { stop: "Has unresolved comments" };
  if (answered(pr, seen)) return { stop: "Has a new comment or review" };
  if (!seenWhole(pr)) return { stop: "Has more checks or comments than Relevo reads" };
  const moves = prMoves(pr);
  if (moves.conflict) return { stop: `Conflicts with ${base}` };
  if (moves.rerun) return { stop: "Its checks failed" };
  // GitHub says UNKNOWN while it works a merge out; Land asks again by hand, a train waits.
  const clean = pr.mergeStateStatus === "CLEAN" || pr.mergeStateStatus === "HAS_HOOKS";
  return { do: moves.land && clean && !openChecks(pr, expected).waiting.length ? "merge" : "wait" };
}

export const stalled = (train, now = Date.now() / 1000) => train.status === "running" && now - train.updatedAt > STALLED_AFTER;

const DOING = { checking: "checking", updating: "updating", ci: "waiting for checks on", merging: "merging" };
export function trainLine(train, now) {
  const total = train.cars.length, landed = train.cars.filter((c) => c.status === "landed").length;
  if (landed === total) return `Landed all ${total}`;
  const count = `${landed} of ${total} landed`;
  const paused = train.cars.find((c) => c.status === "paused"), active = train.cars.find((c) => DOING[c.status]);
  // GitHub may still finish the merge it was asked for.
  if (stalled(train, now)) return active?.status === "merging" ? `Stopped while merging #${active.number}: look at it on GitHub · ${count}` : `Stopped: no sign of it for 5 minutes · ${count}`;
  if (paused) return `Stopped at #${paused.number}: ${[paused.note, paused.detail].filter(Boolean).join(": ")} · ${count}`;
  return active ? `${count} · ${DOING[active.status]} #${active.number}` : count;
}
