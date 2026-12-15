// A Stop ended the checks of a finished agent's work: nothing of this attempt runs until the checks start again.
export const checksStopped = (task) => task.attempts?.at(-1)?.state === "running" && task.attempts.at(-1).checksRun === "stopped";

// Tasks that need the run coordinator alive: an attempt still out, or work it should start or deliver.
export const needsEngine = (tasks = []) => tasks.some((task) => !["accepted", "cancelled"].includes(task.state) && !(task.paused && checksStopped(task)) &&
  (task.attempts?.at(-1)?.state === "running" || task.state === "running" || (!task.paused &&
    (["ready", "needs_review"].includes(task.state) || task.messages?.some((message) => message.status === "queued")))));
