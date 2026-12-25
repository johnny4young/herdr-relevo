// Whose turn a pull request is, and the one reason it is in the list, in plain words.
import { ciOf, recent } from "./github.js";

export const ciRunning = (ci) => ci === "PENDING" || ci === "EXPECTED";
export const prName = (pr) => `${pr.repo.split("/")[1]} #${pr.number}`;
export const CI_WORDS = { SUCCESS: "CI passed", FAILURE: "CI failing", ERROR: "CI failing", CANCELLED: "CI cancelled", PENDING: "CI running", EXPECTED: "CI running" };
const REVIEWS = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" };
// What a PR's card says beside its row, as label and value; a fact it does not have is left out.
export const prFacts = (pr) => [
  ["Author", pr.author?.login],
  ["Branch", pr.headRefName && pr.baseRefName ? `${pr.headRefName} → ${pr.baseRefName}` : pr.headRefName],
  ["Checks", CI_WORDS[pr.ci]],
  ["Review", pr.isDraft ? "draft" : REVIEWS[pr.reviewDecision]],
  ["Changes", Number.isFinite(pr.additions) ? `+${pr.additions} −${pr.deletions ?? 0}${Number.isFinite(pr.changedFiles) ? ` in ${pr.changedFiles} ${pr.changedFiles === 1 ? "file" : "files"}` : ""}` : null],
].filter(([, value]) => value);
const ANSWERS = { CHANGES_REQUESTED: "changes requested", APPROVED: "approved", COMMENTED: "you commented", DISMISSED: "review dismissed" };

// Green, but the branch's rules still ask for something: a review, another check.
const freshGreen = (pr) => Boolean(pr.fresh) && ciOf(pr) === "SUCCESS";
const ruledOut = (pr) => pr.mergeStateStatus === "BLOCKED";

// seen: you ran its skill and nothing changed since; busy: its agent is on it; ready: only the merge is left.
// systemic: its failing checks are already failing on its base branch, so it waits in flight under one base summary.
export function prTurn(pr, { requested = false, seen = false, busy = false, ready = false, systemic = null } = {}) {
  if (seen || pr.isDraft || pr.answer) return "open";
  if (busy) return "flight";
  if (!recent(pr)) return "old";
  if (requested) return "me";
  if (systemic && !pr.threads) return "flight";
  const ci = ciOf(pr);
  if (ready || freshGreen(pr)) return ruledOut(pr) ? "open" : "ready";
  if (pr.threads || (!pr.fresh && pr.reasons?.length)) return "me";
  return ciRunning(ci) ? "flight" : "open";
}

// other: an agent at work on it, or on its base branch, where it may be merging (agentOnPR).
export function prReason(pr, { requested = false, ready = false, systemic = null, other = null } = {}) {
  if (other?.on) return "an agent is on it";
  const agent = other && !requested ? `agent on ${pr.baseRefName}` : null;
  const threads = pr.threads ? `${pr.threads} ${pr.threads === 1 ? "comment" : "comments"}` : null;
  if (pr.answer) return `${ANSWERS[pr.answer] ?? "you answered"} · waiting on ${pr.author?.login ?? "its author"}`;
  if (requested) return [`${pr.author?.login ?? "someone"} ${pr.unasked ? "opened a PR" : "asks for your review"}`, threads].filter(Boolean).join(" · ");
  if (systemic) {
    const names = (systemic.checks ?? []).slice(0, 2).join(", ");
    return [`base ${systemic.base} failing${names ? ` (${names})` : ""}`, threads].filter(Boolean).join(" · ");
  }
  if ((ready || freshGreen(pr)) && ruledOut(pr)) return [pr.reviewDecision === "REVIEW_REQUIRED" ? "CI passed, waiting for a review" : "CI passed, blocked by its branch's rules", agent].filter(Boolean).join(" · ");
  if (ready) return agent ? `ready to merge · ${agent}` : "CI passed, ready to merge";
  const own = [...(pr.reasons ?? []), threads].filter(Boolean);
  return [...(own.length ? own : [CI_WORDS[ciOf(pr)] ?? "open"]), agent].filter(Boolean).join(" · ");
}
