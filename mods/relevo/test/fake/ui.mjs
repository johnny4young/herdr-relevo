import { setImmediate } from "node:timers";
import { hostCall, inTask } from "./life.mjs";

// Elements that record what a mod builds: any style call is accepted and ignored.
export function element(kind = "div") {
  const node = { kind, key: null, items: [], handlers: {}, tip: null, fill: null, stroke: null, ink: null, box: {}, alpha: null, motion: null, hovered: null, pressed: null, card: null, side: null, focusHandle: null, scroll: null };
  const el = new Proxy(node, {
    get(target, name) {
      if (name in target) return target[name];
      if (typeof name === "symbol" || name === "then") return undefined;
      return (...args) => {
        if (name === "id") target.key = args[0];
        else if (name === "child") target.items.push(args[0]);
        else if (name === "children") target.items.push(...args[0]);
        else if (name === "tooltip") target.tip = args[0];
        // A hover card's trigger is on screen; its card is kept aside, as it only shows on hover.
        else if (name === "trigger") target.items.push(args[0]);
        else if (name === "content") target.card = args[0];
        else if (name === "anchor") target.side = args[0];
        else if (name === "track_scroll") target.scroll = args[0];
        else if (name === "track_focus") target.focusHandle = args[0];
        else if (name === "accessibility_label") target.accessibleLabel = args[0];
        else if (name === "disabled") target.isDisabled = args[0];
        else if (name === "selected") target.isSelected = args[0];
        else if (name === "checked") target.isChecked = args[0];
        else if (name === "loop") target.pulse = { ...target.pulse, [args[0]]: args[1] };
        else if (name === "role") target.roleName = args[0];
        else if (name === "tab_stop") target.tabStop = args[0];
        else if (name === "tab_index") target.tabIndex = args[0];
        else if (name === "focus") target.hasFocusStyle = true;
        else if (name === "spin") target.spinning = true;
        else if (name === "bg") target.fill = args[0];
        else if (name === "w" || name === "h" || name === "px" || name === "left" || name === "top") target.box[name] = args[0];
        else if (name === "opacity") target.alpha = args[0];
        else if (name === "transition") target.motion = { ...target.motion, [args[0]]: args[1] };
        else if (name === "size") target.box = { w: args[0], h: args[0] };
        else if (name === "border_color") target.stroke = args[0];
        else if (name === "text_color") target.ink = args[0];
        else if (name === "when") { if (args[0]) args[1](el); }
        else if (name === "map") return args[0](el);
        else if (name === "hover" || name === "active") {
          const state = element();
          args[0](state);
          target[name === "hover" ? "hovered" : "pressed"] = state;
        }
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

const deadTask = () => ({ cancel() {}, is_done: () => true });

// A view's context. After dispose() it is as Herdr leaves a closed view: its timers and tasks stop, `owner: null` or
// not, what they wait on never settles, so no `finally` runs, and a host call already made still does its work.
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
    clipboard: null,
    write_to_clipboard(text) { cx.clipboard = text; },
    dispose() {
      cx.disposed = true;
      for (const entry of [...timers, ...spawns]) entry.cancel();
    },
    notify() { cx.notified += 1; },
    stop_propagation() {},
    // The Task it returns can only be cancelled: awaiting one goes on at once. A test waits on `entry.promise`.
    spawn(body, opts) {
      if (cx.disposed) return deadTask();
      const entry = {
        opts,
        cancelled: false,
        done: false,
        cancel() { entry.cancelled = true; },
        is_done() { return entry.cancelled || entry.done; },
      };
      spawns.push(entry);
      const taskCx = Object.create(cx, {
        notify: { value: () => { if (!entry.cancelled) cx.notify(); } },
        sleep: { value: (ms) => hostCall((n) => cx.sleep(n))(ms) },
        spawn: { value: (nextBody, nextOpts) => (entry.cancelled ? deadTask() : cx.spawn(nextBody, nextOpts)) },
        timer: {
          value: {
            every: (ms, fn) => (entry.cancelled ? deadTask() : cx.timer.every(ms, fn)),
            after: (ms, fn) => (entry.cancelled ? deadTask() : cx.timer.after(ms, fn)),
          },
        },
      });
      const run = inTask(() => entry.cancelled, () => Promise.resolve().then(() => (entry.cancelled ? new Promise(() => {}) : body(taskCx))));
      entry.promise = new Promise((resolve, reject) => {
        run.then(
          (value) => { if (!entry.cancelled) { entry.done = true; resolve(value); } },
          (error) => { if (!entry.cancelled) { entry.done = true; reject(error); } },
        );
      });
      return { cancel: entry.cancel, is_done: entry.is_done };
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

// A checkbox reports the value a click would give it, as Herdr's does.
export const click = (node, cx) => (node.kind === "checkbox" ? node.handlers.on_change(!node.isChecked, cx) : node.handlers.on_click({}, cx));

// Lets every spawned task run until it finishes or waits on something a test controls.
export async function flush() {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
}
