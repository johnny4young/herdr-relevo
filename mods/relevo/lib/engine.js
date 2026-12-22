// A Stop ended the checks of a finished agent's work: nothing of this attempt runs until the checks start again.
export const checksStopped = (task) => task.attempts?.at(-1)?.state === "running" && task.attempts.at(-1).checksRun === "stopped";

// A task waiting on a lazily opened reviewer whose launch failed waits for a human retry, not the coordinator.
export const reviewerOpenFailed = (task) =>
  Boolean(task && task.state === "needs_review" && task.reviewLater && !task.reviewer && task.reviewerOpenError);

// Tasks that need the run coordinator alive: an attempt still out, or work it should start or deliver.
export const needsEngine = (tasks = []) => tasks.some((task) => !["accepted", "cancelled"].includes(task.state) && !reviewerOpenFailed(task) && !(task.paused && checksStopped(task)) &&
  (task.attempts?.at(-1)?.state === "running" || task.state === "running" || (!task.paused &&
    (["ready", "needs_review"].includes(task.state) || task.messages?.some((message) => message.status === "queued")))));
