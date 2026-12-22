import { setImmediate } from "node:timers";

// Elements that record what a mod builds: any style call is accepted and ignored.
export function element(kind = "div") {
  const node = { kind, key: null, items: [], handlers: {}, tip: null, fill: null, stroke: null, ink: null, box: {} };
  const el = new Proxy(node, {
    get(target, name) {
      if (name in target) return target[name];
      if (typeof name === "symbol" || name === "then") return undefined;
      return (...args) => {
        if (name === "id") target.key = args[0];
        else if (name === "child") target.items.push(args[0]);
        else if (name === "children") target.items.push(...args[0]);
        else if (name === "tooltip") target.tip = args[0];
        else if (name === "accessibility_label") target.accessibleLabel = args[0];
        else if (name === "disabled") target.isDisabled = args[0];
        else if (name === "selected") target.isSelected = args[0];
        else if (name === "tab_stop") target.tabStop = args[0];
        else if (name === "tab_index") target.tabIndex = args[0];
        else if (name === "focus") target.hasFocusStyle = true;
        else if (name === "spin") target.spinning = true;
        else if (name === "bg") target.fill = args[0];
        else if (name === "w" || name === "h" || name === "px") target.box[name] = args[0];
        else if (name === "size") target.box = { w: args[0], h: args[0] };
        else if (name === "border_color") target.stroke = args[0];
        else if (name === "text_color") target.ink = args[0];
        else if (name === "when") { if (args[0]) args[1](el); }
        else if (name === "map") return args[0](el);
        else if (name === "hover" || name === "active") args[0](element());
        else if (name.startsWith("on_")) target.handlers[typeof args[0] === "string" ? `${name}:${args[0]}` : name] = args.at(-1);
        return el;
      };
    },
  });
  return el;
}

const kids = (node) => (node && typeof node === "object" ? node.items ?? [] : []);

export function find(root, id) {
  if (root?.key === id) return root;
  for (const child of kids(root)) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

export const spinners = (node) => (node?.spinning === true ? 1 : 0) + kids(node).reduce((sum, child) => sum + spinners(child), 0);

export const text = (node) => (typeof node === "string" || typeof node === "number"
  ? String(node)
  : kids(node).map(text).filter(Boolean).join(" "));

function cancelledTask() {
  const p = new Promise(() => {});
  p.cancel = () => {};
  p.is_done = () => true;
  return p;
}

export function fakeCx() {
  const timers = [];
  const spawns = [];
  const makeTimer = (ms, fn, once = false) => {
    const entry = {
      ms,
      fn,
      ...(once ? { once: true } : {}),
      cancelled: false,
      done: false,
      cancel() { entry.cancelled = true; },
      is_done() { return entry.cancelled || entry.done; },
    };
    timers.push(entry);
    return entry;
  };
  const cx = {
    timers,
    spawns,
    disposed: false,
    notified: 0,
    slept: [],
    dispose() { cx.disposed = true; },
    notify() { cx.notified += 1; },
    stop_propagation() {},
    spawn(body, opts) {
      const entry = {
        opts,
        cancelled: false,
        done: false,
        cancel() { entry.cancelled = true; },
        is_done() { return entry.cancelled || entry.done; },
      };
      spawns.push(entry);
      const detached = opts?.owner === null;
      const alive = () => {
        if (cx.disposed && !detached) throw Error("view closed");
      };
      const taskCx = Object.create(cx, {
        notify: {
          value: () => {
            if (entry.cancelled) return;
            alive();
            cx.notify();
          },
        },
        sleep: {
          value: (ms) => {
            if (entry.cancelled) return new Promise(() => {});
            try { alive(); } catch (err) { return Promise.reject(err); }
            return cx.sleep(ms).then((value) => {
              if (entry.cancelled) return new Promise(() => {});
              alive();
              return value;
            });
          },
        },
        spawn: { value: (nextBody, nextOpts) => (entry.cancelled ? cancelledTask() : cx.spawn(nextBody, nextOpts)) },
        timer: {
          value: {
            every: (ms, fn) => (entry.cancelled ? cancelledTask() : cx.timer.every(ms, fn)),
            after: (ms, fn) => (entry.cancelled ? cancelledTask() : cx.timer.after(ms, fn)),
          },
        },
      });
      const run = Promise.resolve().then(() => {
        if (entry.cancelled) return new Promise(() => {});
        return body(taskCx);
      });
      // Mirrors QuickJS Task.cancel(): cancelled tasks never settle their outer promise.
      const settled = new Promise((resolve, reject) => {
        run.then(
          (value) => {
            if (entry.cancelled) return;
            entry.done = true;
            resolve(value);
          },
          (err) => {
            if (entry.cancelled) return;
            entry.done = true;
            reject(err);
          },
        );
      });
      settled.cancel = entry.cancel;
      settled.is_done = entry.is_done;
      entry.promise = settled;
      return settled;
    },
    sleep: async (ms) => { cx.slept.push(ms); },
    focus_handle: () => ({ focus() {}, is_focused: () => false, release() {} }),
    timer: {
      every: (ms, fn) => makeTimer(ms, fn, false),
      after: (ms, fn) => makeTimer(ms, fn, true),
    },
    // Runs active repeating timers of that period.
    fire: (ms) => timers.filter((t) => t.ms === ms && !t.once && !t.cancelled && !t.done).forEach((t) => t.fn(cx)),
    // Runs active one-shot timers (optionally filtered by delay).
    fireAfter: (ms) => timers
      .filter((t) => t.once && !t.cancelled && !t.done && (ms === undefined || t.ms === ms))
      .forEach((t) => { t.done = true; t.fn(cx); }),
  };
  return cx;
}

export const click = (node, cx) => node.handlers.on_click({}, cx);

// Lets every spawned task run until it finishes or waits on something a test controls.
export async function flush() {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
}
