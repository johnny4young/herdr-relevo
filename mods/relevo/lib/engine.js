// A Stop ended the checks of a finished agent's work: nothing of this attempt runs until the checks start again.
export const checksStopped = (task) => task.attempts?.at(-1)?.state === "running" && task.attempts.at(-1).checksRun === "stopped";

// Its reviewer was to open after the writing and did not: it waits for a person, not the coordinator.
export const reviewerOpenFailed = (task) =>
  Boolean(task?.state === "needs_review" && task.reviewLater && !task.reviewer && task.reviewerOpenError);

// The state to show: a task whose reviewer did not open is stuck.
export const shownState = (task) => (reviewerOpenFailed(task) ? "blocked" : task?.state);

// Which opening a reviewer belongs to; new written work and each retry start another.
export const reviewerOpening = (task) => `${task.attempts?.at(-1)?.id ?? ""}:${task.reviewerRetries ?? 0}`;

// Tasks that need the run coordinator alive: an attempt still out, or work it should start or deliver.
export const needsEngine = (tasks = []) => tasks.some((task) => !["accepted", "cancelled"].includes(task.state) && !reviewerOpenFailed(task) && !(task.paused && checksStopped(task)) &&
  (task.attempts?.at(-1)?.state === "running" || task.state === "running" || (!task.paused &&
    (["ready", "needs_review"].includes(task.state) || task.messages?.some((message) => message.status === "queued")))));
