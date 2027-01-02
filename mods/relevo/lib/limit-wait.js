// Whether an agent waits for its plan limit to reset, and until when. Reviews, Agents, alerts and Runs all ask here.
import { caoWait } from "./cao.js";
import { resumesLabel } from "./time.js";

// On an agent its limit stopped: "<reset>:<when it was marked>:<turn>", in seconds. Without a reset there is no wait.
export const WAIT_RESET_LABEL = "relevo.wait-reset";
export const WAIT_GRACE_SECONDS = 60;
const LIMIT_NEAR = 95;

const seconds = (n) => Math.max(0, Math.round(Number(n) || 0));
export const waitResetValue = (resetsAt, markedAt, turn = 0) => `${seconds(resetsAt)}:${seconds(markedAt)}:${seconds(turn)}`;

export function parseWaitReset(raw) {
  const m = /^(\d+):(\d+):(\d+)$/.exec(raw ?? "");
  return m && Number(m[2]) ? { resetsAt: Number(m[1]), markedAt: Number(m[2]), turn: Number(m[3]) } : null;
}

// When an account at its limit has room again, in seconds, or null (a block outlives every window): a window at 100% decides, the last one to reset when
// both are; below that, the 5-hour one if it is near its limit too.
export function limitResetAt(q, now = Date.now() / 1000, minPct = LIMIT_NEAR) {
  if (q?.blocked) return null;
  const near = [q?.h5, q?.d7].filter((w) => w?.pct >= minPct && w.resets > now);
  const full = near.filter((w) => w.pct >= 100);
  return full.length ? Math.max(...full.map((w) => w.resets)) : near[0]?.resets ?? null;
}

// A window that filled after the wait began says better when it ends; sources drift by seconds, which is no change.
export function correctedReset(resetsAt, q, now = Date.now() / 1000) {
  const filled = limitResetAt(q, now, 100);
  return filled && Math.abs(filled - resetsAt) > WAIT_GRACE_SECONDS ? filled : resetsAt;
}

// Fable's own limit shows in no window, so its guessed reset stands in for the account's. Its label outlives the stop.
export const limitQuota = (labels, q, fable) => (labels?.["agent.stop"] && labels["agent.fable"] && fable ? { d7: { pct: 100, resets: fable.resets } } : q ?? null);

// `kind`: "none"; "waiting", with `resetsAt`, the `label` it should have and what to say; "asks", it needs an answer
// first; "over", its label no longer means anything.
export function limitWait(labels, { status = null, turn = 0, quota = null, now = Date.now() / 1000 } = {}) {
  if (!labels?.[WAIT_RESET_LABEL]) return { kind: "none" };
  const wait = parseWaitReset(labels[WAIT_RESET_LABEL]);
  if (!wait || labels["agent.stop"] !== "rate_limit") return { kind: "over" };
  if (status === "blocked" || labels["agent.mcp"]) return { kind: "asks" };
  if (status === "working" || turn > wait.turn || now >= wait.resetsAt + WAIT_GRACE_SECONDS) return { kind: "over" };
  const resetsAt = correctedReset(wait.resetsAt, quota, now);
  return {
    kind: "waiting", resetsAt, markedAt: wait.markedAt, label: waitResetValue(resetsAt, wait.markedAt, wait.turn),
    says: resumesLabel(resetsAt, now, !labels["agent.resume"]),
  };
}

// What a resting agent that hasn't finished waits for, its plan limit or its CAO workers, or null. `terms`: address -> terminal.
export function waitSays(agent, terms, context = null, now = Date.now() / 1000) {
  const term = terms.get(agent.address);
  return limitWait(term?.labels, { status: agent.status, turn: term?.turn, now }).says ?? caoWait(agent, terms, context);
}
