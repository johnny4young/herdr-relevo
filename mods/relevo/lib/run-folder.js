// Where a run's worktree lives and how it is named; the coordinator makes the path and the token scanner recognizes it.
export const WORKTREES = [".herdr", "worktrees"];
export const RUN_SLUG = /^[a-z0-9][a-z0-9-]*-[0-9a-f]{6}$/;

// The run worktree a folder is in (itself or above it), or null.
export function runFolder(cwd) {
  const mark = `/${WORKTREES.join("/")}/`, at = (cwd ?? "").indexOf(mark);
  if (at < 0) return null;
  const [repo, slug] = cwd.slice(at + mark.length).split("/");
  return repo && RUN_SLUG.test(slug ?? "") ? `${cwd.slice(0, at + mark.length)}${repo}/${slug}` : null;
}

const FINISHED = new Set(["accepted", "cancelled"]);

// A second opinion reads a snapshot, but its folder is where the work goes on.
const worksIn = (task, folder) => !task.worktree?.removed && [task.worktree?.path, task.root, task.reviewSource].includes(folder);
// The task still open in a folder, or null.
export const openTaskIn = (tasks, folder) => (tasks ?? []).find((task) => !FINISHED.has(task.state) && worksIn(task, folder)) ?? null;
// The task a worktree belongs to: one still open there, or the finished run it was made for. An adopted worktree is
// free again once its run ends.
export const worktreeOwner = (tasks, folder) => openTaskIn(tasks, folder) ??
  (tasks ?? []).find((task) => task.worktree && !task.worktree.adopted && worksIn(task, folder)) ?? null;
