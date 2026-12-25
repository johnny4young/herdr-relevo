// A Land Train: several ready PRs of one base branch, merged in the order a person confirmed. Pure, for the tests.
import { checksCut, checksOf, unresolved } from "./github.js";
import { prMoves } from "./land.js";

export const TRAINS_FILE = "relevo-workflow/trains.json";
// The runner writes at least this often while it lives; past it, its process is gone.
export const STALLED_AFTER = 300;

// The PRs that could land one after another: two or more ready ones on the same base, oldest first. A base with a
// merge queue orders its own, and a PR whose checks don't all fit in one read can't be watched.
export function trainGroups(prs) {
  const groups = new Map();
  for (const pr of prs) {
    if (!pr.id || !pr.headRefOid || pr.isMergeQueueEnabled || !prMoves(pr).land || !REVIEWED(pr) || checksCut(pr)) continue;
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
function allPassed(pr, expected) {
  const passed = checksOf(pr).filter((c) => c.state === "ok").map((c) => c.name), count = (list, name) => list.filter((n) => n === name).length;
  return expected.every((name) => count(passed, name) >= count(expected, name));
}

const REVIEWED = (pr) => pr.reviewDecision !== "REVIEW_REQUIRED" && pr.reviewDecision !== "CHANGES_REQUESTED";

// What the runner does next with a PR at a head it accepts: { do: "merge" | "wait" | "landed" } or { stop: why }.
// `expected`: the checks of the head the person confirmed. A new head has none for a moment, which GitHub calls clean.
export function nextStep(pr, { base, expected }) {
  if (pr.state === "MERGED") return { do: "landed" };
  if (pr.state !== "OPEN") return { stop: "Closed without merging" };
  if (pr.isDraft) return { stop: "Turned into a draft" };
  if (pr.baseRefName !== base) return { stop: `Now targets ${pr.baseRefName}` };
  if (pr.isMergeQueueEnabled) return { stop: `${base} has a merge queue: add it there` };
  if (!REVIEWED(pr)) return { stop: pr.reviewDecision === "REVIEW_REQUIRED" ? "Needs a review" : "Changes requested" };
  if (unresolved(pr)) return { stop: "Has unresolved comments" };
  const moves = prMoves(pr);
  if (moves.conflict) return { stop: `Conflicts with ${base}` };
  if (moves.rerun) return { stop: "Its checks failed" };
  // GitHub says UNKNOWN while it works a merge out; Land asks again by hand, a train waits.
  const clean = pr.mergeStateStatus === "CLEAN" || pr.mergeStateStatus === "HAS_HOOKS";
  return { do: moves.land && clean && allPassed(pr, expected) ? "merge" : "wait" };
}

export const stalled = (train, now = Date.now() / 1000) => train.status === "running" && now - train.updatedAt > STALLED_AFTER;

const DOING = { checking: "checking", updating: "updating", ci: "waiting for checks on", merging: "merging" };
export function trainLine(train, now) {
  const total = train.cars.length, landed = train.cars.filter((c) => c.status === "landed").length;
  if (landed === total) return `Landed all ${total}`;
  const count = `${landed} of ${total} landed`;
  if (stalled(train, now)) return `Stopped: its process ended · ${count}`;
  const paused = train.cars.find((c) => c.status === "paused"), active = train.cars.find((c) => DOING[c.status]);
  if (paused) return `Stopped at #${paused.number}: ${paused.note} · ${count}`;
  return active ? `${count} · ${DOING[active.status]} #${active.number}` : count;
}
