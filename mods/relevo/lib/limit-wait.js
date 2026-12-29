// Whether an agent waits for its plan limit to reset, and until when. Reviews, Agents, alerts and Runs all ask here.
import { resumesLabel } from "./time.js";

// `relevo.wait-reset`, on a stopped agent: "<reset, 0 when unknown>:<when it was marked>:<turn>", in seconds.
// `relevo.wait-armed`, on one still working: "<reset, or 0>".
export const WAIT_RESET_LABEL = "relevo.wait-reset";
export const WAIT_ARMED_LABEL = "relevo.wait-armed";
export const WAIT_GRACE_SECONDS = 60;
const LIMIT_NEAR = 95;

const seconds = (n) => Math.max(0, Math.round(Number(n) || 0));
export const waitResetValue = (resetsAt, markedAt, turn = 0) => `${seconds(resetsAt)}:${seconds(markedAt)}:${seconds(turn)}`;

export function parseWaitReset(raw) {
  const m = /^(\d+):(\d+):(\d+)$/.exec(raw ?? "");
  return m && Number(m[2]) ? { resetsAt: Number(m[1]), markedAt: Number(m[2]), turn: Number(m[3]) } : null;
}

// The labels that start a wait; an agent still working only gets it armed.
export const waitLabels = ({ stopped, resetsAt, turn, now }) => [
  `${WAIT_RESET_LABEL}=${stopped ? waitResetValue(resetsAt, now, turn) : ""}`,
  `${WAIT_ARMED_LABEL}=${stopped ? "" : seconds(resetsAt)}`,
];

// When an account at its limit has room again, in seconds, or null: a window at 100% decides, the last one to reset when
// both are; below that, the 5-hour one if it is near its limit too.
export function limitResetAt(q, now = Date.now() / 1000, minPct = LIMIT_NEAR) {
  const near = [q?.h5, q?.d7].filter((w) => w?.pct >= minPct && w.resets > now);
  const full = near.filter((w) => w.pct >= 100);
  return full.length ? Math.max(...full.map((w) => w.resets)) : near[0]?.resets ?? null;
}

// Fable's own limit shows in no window, so its guessed reset stands in for the account's.
export const limitQuota = (labels, q, fable) => (labels?.["agent.fable"] && fable ? { d7: { pct: 100, resets: fable.resets } } : q ?? null);

// `kind`: "none"; "armed", it will wait once it stops; "waiting", with `resetsAt` (0 when unknown), the `label` it should
// have and what to say; "asks", it needs an answer first; "over", its labels no longer mean anything.
export function limitWait(labels, { status = null, turn = 0, quota = null, now = Date.now() / 1000 } = {}) {
  if (!labels?.[WAIT_RESET_LABEL] && !labels?.[WAIT_ARMED_LABEL]) return { kind: "none" };
  const wait = parseWaitReset(labels[WAIT_RESET_LABEL]), armed = /^\d+$/.test(labels[WAIT_ARMED_LABEL] ?? "") ? Number(labels[WAIT_ARMED_LABEL]) : null;
  const passed = (at) => at > 0 && now >= at + WAIT_GRACE_SECONDS;
  // The stop can be labelled a moment before the agent's status changes.
  if (labels["agent.stop"] !== "rate_limit" || (status === "working" && !wait)) return { kind: armed != null && !passed(armed) ? "armed" : "over" };
  if (status === "blocked" || labels["agent.mcp"]) return { kind: "asks" };
  if (wait ? status === "working" || turn > wait.turn : armed == null) return { kind: "over" };
  // An armed reset is the alert's guess: the window that filled in the end says better.
  const resetsAt = (wait ? wait.resetsAt : limitResetAt(quota, now, 100) || armed) || limitResetAt(quota, now) || 0;
  if (passed(resetsAt)) return { kind: "over" };
  return {
    kind: "waiting", resetsAt, markedAt: wait?.markedAt ?? 0,
    label: waitResetValue(resetsAt, wait?.markedAt ?? now, wait?.turn ?? turn),
    says: resumesLabel(resetsAt, now, !labels["agent.resume"]),
  };
}
