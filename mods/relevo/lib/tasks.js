const BAGS = new WeakMap();

export class TaskBag {
  constructor() {
    this.closed = false;
    this.list = [];
    this.keyed = new Map();
  }

  track(task) {
    if (!task || typeof task.cancel !== "function") return task;
    if (this.closed) {
      try { task.cancel(); } catch { /* ignore */ }
      return task;
    }
    this.list = this.list.filter((t) => t.is_done?.() !== true);
    if (task.is_done?.() !== true) this.list.push(task);
    return task;
  }

  replace(key, task) {
    if (this.closed) {
      if (task && typeof task.cancel === "function") {
        try { task.cancel(); } catch { /* ignore */ }
      }
      return task;
    }
    const prev = this.keyed.get(key);
    if (prev && prev !== task && prev.is_done?.() !== true) {
      try { prev.cancel?.(); } catch { /* ignore */ }
    }
    if (task && typeof task.cancel === "function" && task.is_done?.() !== true) this.keyed.set(key, task);
    else this.keyed.delete(key);
    return task;
  }

  cancelAll() {
    this.closed = true;
    const items = [...this.list, ...this.keyed.values()];
    this.list = [];
    this.keyed.clear();
    for (const t of items) {
      if (t?.is_done?.() === true) continue;
      try { t?.cancel?.(); } catch { /* ignore */ }
    }
  }
}

export function taskBag(owner) {
  let bag = BAGS.get(owner);
  if (!bag) {
    bag = new TaskBag();
    BAGS.set(owner, bag);
  }
  return bag;
}
