// A view's timers and reads, cancelled together when it closes. A mutation is left out: it finishes, and checks `closed`
// before it touches the view.
export class TaskBag {
  closed = false;
  tasks = new Map();

  track(task) { return this.replace(Symbol("task"), task); }

  // One task for each key: a new one cancels the last. After close, a late one is cancelled at once.
  replace(key, task) {
    this.tasks.get(key)?.cancel();
    this.tasks.delete(key);
    for (const [k, t] of this.tasks) if (t.is_done()) this.tasks.delete(k);
    if (this.closed) task?.cancel?.();
    else if (task?.cancel) this.tasks.set(key, task);
    return task;
  }

  cancelAll() {
    this.closed = true;
    for (const t of this.tasks.values()) {
      try { t.cancel(); } catch { /* the rest of the view's close still runs */ }
    }
    this.tasks.clear();
  }
}

// Kept beside the view, whose own `closed` can mean something else.
const BAGS = new WeakMap();
export function taskBag(view) {
  if (!BAGS.has(view)) BAGS.set(view, new TaskBag());
  return BAGS.get(view);
}
