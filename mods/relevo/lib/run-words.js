// The words Runs show for stored states, roles and counts; the stored values never change.
export const STATES = { planned: "Planned", ready: "Ready", running: "In progress", needs_review: "Needs review", needs_you: "Needs me", accepted: "Completed", completed: "Completed", blocked: "Stuck", failed: "Stuck", cancelled: "Cancelled" };
export const taskState = (state) => STATES[state] ?? state ?? "Unknown";

export const ROLE = {
  executor: { pick: "Writes it", name: "Writer", noun: "writer", report: "Writer's report" },
  reviewer: { pick: "Reviews it", name: "Reviewer", noun: "reviewer", report: "Reviewer's report" },
};
export const role = (key) => ROLE[key === "reviewer" ? "reviewer" : "executor"];

// A reviewer's verdict on a result.
export const VERDICT = { completed: "Approved", changes_requested: "Asked for changes", blocked: STATES.blocked };
export const verdictLine = (status) => `Reviewer ${(VERDICT[status] ?? status ?? "").toLowerCase()}`;
export const reportState = (status, by = "executor") => (by === "reviewer" || status !== "completed" ? VERDICT[status] : null) ?? taskState(status);

// What an acceptance says of its commit when it did not land, or left git's index behind; null when all went well.
export const commitTrouble = (result) => (result?.commitError ? `Accepted, but not committed: ${result.commitError}`
  : result?.commitWarning ? `Accepted and committed, with one step left. ${result.commitWarning}` : null);
// The same for several results accepted at once, each by its title.
export const batchTrouble = (result) => (result?.commits ?? []).map((item) => (item.commitError ? `Not committed: ${item.title} (${item.commitError}).` : `One step left: ${item.title} (${item.commitWarning}).`)).join(" ");

export const count = (n, word) => {
  const k = n === "" || n == null ? NaN : Number(n);
  return `${Number.isFinite(k) ? k : "?"} ${k === 1 ? word : `${word}s`}`;
};
// Null before the first attempt starts, so nothing reads "attempt 0 of 2".
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
// "1st try", "2nd try (last)": which try this is, and whether another is left.
export const attemptLabel = (round, max, _options = {}) => (Number(round) > 0 ? `${ordinal(Number(round))} try${Number(round) >= Number(max ?? 2) ? " (last)" : ` of ${Number(max ?? 2)}`}` : null);

export const firstLine = (value, limit = 80) => {
  const line = String(value ?? "").trim().split("\n")[0];
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};
