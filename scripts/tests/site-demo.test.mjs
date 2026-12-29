// Pure state-machine tests for the landing page's interactive relay demo, run in a browser-free VM context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import vm from "node:vm";

const site = fileURLToPath(new URL("../../site/", import.meta.url));
const demoPath = join(site, "demo.js");
const plain = (value) => JSON.parse(JSON.stringify(value));

// Runs demo.js with only the DOM it touches. With `nodes`, the demo mounts on them.
function loadDemo(nodes = {}, document = {}) {
  const window = { addEventListener() {} };
  Object.assign(document, {
    createElement: (tag) => makeNode(tag, document),
    createTextNode: (text) => ({ textContent: String(text) }),
    getElementById: (id) => nodes[id] ?? null,
    querySelectorAll: () => [],
  });
  vm.runInNewContext(readFileSync(demoPath, "utf8"), { window, document, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }, { filename: "site/demo.js" });
  assert.ok(window.RelevoDemo, "demo.js attaches window.RelevoDemo");
  return window.RelevoDemo;
}

function makeNode(tag, document) {
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    children: [],
    handlers: {},
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...children) { this.children = children; },
    addEventListener(type, fn) { this.handlers[type] = fn; },
    closest(sel) {
      const [, name, value] = sel.match(/^button(?:\[([\w-]+)(?:="([^"]+)")?\])?$/);
      const has = !name || (value ? attrs.get(name) === value : attrs.has(name));
      return tag === "button" && has ? this : null;
    },
    contains: () => true,
    focus() { document.activeElement = this; },
    // Only the detail pane is looked up by class; it sits below the rows, as on a phone.
    querySelector(sel) { return find(this, sel === ".demo__pane--detail" ? (n) => n.className?.includes("demo__pane--detail") : byFocusId(sel.match(/"([^"]+)"/)[1])); },
    getBoundingClientRect() { return this.className.includes("demo__pane--detail") ? { top: 600 } : { bottom: 100 }; },
    scrollIntoView() { document.revealed = this; },
  };
}

const byFocusId = (id) => (node) => node.getAttribute?.("data-focus-id") === id;
function find(root, wanted) {
  if (wanted(root)) return root;
  for (const child of root.children ?? []) {
    const found = find(child, wanted);
    if (found) return found;
  }
  return null;
}

// The mounted demo: click or press a key on a control by its focus id, and read what got focus or was scrolled to.
function mountDemo() {
  const document = { activeElement: null };
  const app = makeNode("div", document), stage = makeNode("div", document);
  loadDemo({ "demo-app": app, "demo-stage": stage }, document);
  const control = (id) => {
    const target = find(stage, byFocusId(id));
    assert.ok(target, `no control ${id}`);
    return target;
  };
  return {
    stage,
    control,
    click: (id) => app.handlers.click({ target: control(id), detail: 1 }),
    // As a browser does, Enter on a button clicks it unless the page prevents it.
    press(id, key) {
      const target = control(id);
      let prevented = false;
      app.handlers.keydown({ target, key, preventDefault() { prevented = true; } });
      if (key === "Enter" && !prevented) app.handlers.click({ target, detail: 0 });
    },
    focused: () => document.activeElement?.getAttribute("data-focus-id"),
    revealed: () => document.revealed?.getAttribute("data-focus-id") ?? document.revealed?.className,
  };
}

function press(demo, state, key, overrides = {}) {
  const action = demo.keyToAction(state, {
    key,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    targetKind: "row",
    ...overrides,
  });
  return { action, state: action ? demo.applyAction(state, action) : state };
}

test("initial state has five fictional items across four lanes in visible order", () => {
  const demo = loadDemo();
  const state = demo.createInitialState();
  assert.deepEqual(
    plain(demo.visibleOrder(state).map((it) => [it.id, it.lane, it.kind])),
    [
      ["agent-question", "needs_me", "agent"],
      ["run-result", "needs_me", "run"],
      ["working-agent", "in_flight", "agent"],
      ["ready-pr", "ready", "pr"],
      ["stale-worktree", "maintenance", "worktree"],
    ],
  );
  assert.equal(state.selectedId, "agent-question");
  assert.equal(state.armedAction, null);
  assert.deepEqual(plain(state.marked), []);
  assert.equal(demo.completedCount(state), 0);
});

test("j/k and ArrowDown/ArrowUp navigate visible rows and clear armed confirmations", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();

  ({ state } = press(demo, state, "j"));
  assert.equal(state.selectedId, "run-result");
  ({ state } = press(demo, state, "a"));
  assert.equal(state.armedAction, "accept");

  ({ state } = press(demo, state, "ArrowDown"));
  assert.equal(state.selectedId, "working-agent");
  assert.equal(state.armedAction, null);

  ({ state } = press(demo, state, "k"));
  assert.equal(state.selectedId, "run-result");

  ({ state } = press(demo, state, "ArrowUp"));
  assert.equal(state.selectedId, "agent-question");

  // Clamps at top.
  ({ state } = press(demo, state, "k"));
  assert.equal(state.selectedId, "agent-question");
});

test("transition 1: answering an agent with 1-3 or Enter moves it to In flight and advances to run-result", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();

  ({ state } = press(demo, state, "2"));
  const moved = state.items.find((it) => it.id === "agent-question");
  assert.equal(moved.lane, "in_flight");
  assert.equal(moved.reason, 'Working · chose "Sliding window"');
  assert.equal(moved.age, "now");
  assert.equal(state.completed.answer, true);
  assert.equal(demo.completedCount(state), 1);
  assert.equal(state.selectedId, "run-result");
  assert.match(demo.formatAnnouncement(state), /Sliding window.*In flight.*1 of 3/i);

  // Enter on row picks choice 1 ("Token bucket").
  let fromEnter = demo.createInitialState();
  ({ state: fromEnter } = press(demo, fromEnter, "Enter"));
  assert.equal(fromEnter.items.find((it) => it.id === "agent-question").reason, 'Working · chose "Token bucket"');
});

test("transition 2: run diff toggle and two-step accept (a -> Enter) move run-result to Ready", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();
  ({ state } = press(demo, state, "1"));
  assert.equal(state.selectedId, "run-result");

  // d toggles diff and announces inline comment.
  ({ state } = press(demo, state, "d"));
  assert.equal(state.diffOpen, true);
  assert.match(demo.formatAnnouncement(state), /L4–6.*fixedClock/);

  // Uppercase A also arms accept; pressing a again does not confirm.
  ({ state } = press(demo, state, "A"));
  assert.equal(state.armedAction, "accept");
  assert.match(demo.formatAnnouncement(state), /Confirm accepting billing run/i);
  ({ state } = press(demo, state, "a"));
  assert.equal(state.armedAction, "accept");
  assert.equal(state.items.find((it) => it.id === "run-result").lane, "needs_me");

  // Enter confirms acceptance and auto-advances to ready-pr.
  ({ state } = press(demo, state, "Enter"));
  const run = state.items.find((it) => it.id === "run-result");
  assert.equal(run.lane, "ready");
  assert.equal(run.reason, "Accepted · PR #84 ready to land");
  assert.equal(state.armedAction, null);
  assert.equal(state.completed.accept, true);
  assert.equal(demo.completedCount(state), 2);
  assert.equal(state.selectedId, "ready-pr");
  assert.match(demo.formatAnnouncement(state), /Accepted.*PR #84.*2 of 3/i);
});

test("transition 3: Ready PR requires two presses (l -> l or Enter -> Enter) and becomes a non-removable landed record", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();
  ({ state } = press(demo, state, "1"));
  ({ state } = press(demo, state, "a"));
  ({ state } = press(demo, state, "Enter"));
  assert.equal(state.selectedId, "ready-pr");

  // First l arms land.
  ({ state } = press(demo, state, "L"));
  assert.equal(state.armedAction, "land");
  assert.match(demo.formatAnnouncement(state), /Confirm landing billing #81/i);

  // Second l confirms land and moves ready-pr to maintenance as kind "landed".
  ({ state } = press(demo, state, "l"));
  const pr = state.items.find((it) => it.id === "ready-pr");
  assert.equal(pr.lane, "maintenance");
  assert.equal(pr.kind, "landed");
  assert.equal(pr.reason, "Landed #81 · worktree cleaned up");
  assert.equal(state.armedAction, null);
  assert.equal(state.completed.land, true);
  assert.equal(demo.completedCount(state), 3);
  assert.match(demo.formatAnnouncement(state), /Landed billing #81.*3 of 3/i);

  // Landed record ignores x and d.
  state = demo.applyAction(state, { type: "select", id: "ready-pr" });
  const before = plain(state);
  const xAction = demo.keyToAction(state, { key: "x", targetKind: "row" });
  const dAction = demo.keyToAction(state, { key: "d", targetKind: "row" });
  assert.equal(xAction, null);
  assert.equal(dAction, null);
  assert.deepEqual(plain(state), before);
});

test("maintenance mark (x), unmarked remove (d -> Enter), and cross-lane d precedence", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();

  // Select stale-worktree and mark it with x.
  state = demo.applyAction(state, { type: "select", id: "stale-worktree" });
  ({ state } = press(demo, state, "X"));
  assert.deepEqual(plain(state.marked), ["stale-worktree"]);

  // Navigate to run-result and press d: opens diff, never deletes Maintenance marks.
  state = demo.applyAction(state, { type: "select", id: "run-result" });
  ({ state } = press(demo, state, "d"));
  assert.equal(state.diffOpen, true);
  assert.equal(state.armedAction, null);
  assert.deepEqual(plain(state.marked), ["stale-worktree"]);
  assert.ok(state.items.some((it) => it.id === "stale-worktree"));

  // Navigate back to stale-worktree: x unmarks and clears any armedAction.
  state = demo.applyAction(state, { type: "select", id: "stale-worktree" });
  ({ state } = press(demo, state, "d"));
  assert.equal(state.armedAction, "remove");
  assert.match(demo.formatAnnouncement(state), /Confirm removing 1 worktree/i);

  // Toggling mark clears armedAction.
  ({ state } = press(demo, state, "x"));
  assert.equal(state.armedAction, null);
  assert.deepEqual(plain(state.marked), []);

  // Unmarked worktree: d still arms remove for the focused worktree, Enter removes it.
  ({ state } = press(demo, state, "d"));
  assert.equal(state.armedAction, "remove");
  assert.deepEqual(plain(state.armedTargets), ["stale-worktree"]);
  ({ state } = press(demo, state, "Enter"));
  assert.equal(state.items.some((it) => it.id === "stale-worktree"), false);
  assert.equal(state.armedAction, null);
  assert.deepEqual(plain(state.marked), []);
  assert.match(demo.formatAnnouncement(state), /Removed 1 worktree/i);
});

test("Escape cascades: cancels armed action first, then collapses diff, then clears marks", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();

  // Mark worktree, open diff on run-result, arm accept.
  state = demo.applyAction(state, { type: "select", id: "stale-worktree" });
  ({ state } = press(demo, state, "x"));
  state = demo.applyAction(state, { type: "select", id: "run-result" });
  ({ state } = press(demo, state, "d"));
  ({ state } = press(demo, state, "a"));
  assert.equal(state.armedAction, "accept");
  assert.equal(state.diffOpen, true);
  assert.deepEqual(plain(state.marked), ["stale-worktree"]);

  // 1st Esc cancels armedAction only.
  ({ state } = press(demo, state, "Escape"));
  assert.equal(state.armedAction, null);
  assert.equal(state.diffOpen, true);
  assert.deepEqual(plain(state.marked), ["stale-worktree"]);

  // 2nd Esc collapses diff only.
  ({ state } = press(demo, state, "Escape"));
  assert.equal(state.diffOpen, false);
  assert.deepEqual(plain(state.marked), ["stale-worktree"]);

  // 3rd Esc clears marks.
  ({ state } = press(demo, state, "Escape"));
  assert.deepEqual(plain(state.marked), []);

  // 4th Esc is a no-op (null).
  const fourth = demo.keyToAction(state, { key: "Escape", targetKind: "row" });
  assert.equal(fourth, null);
});

test("repeat guard blocks repeated Enter/Space everywhere and ignores repeated action keys", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();
  state = demo.applyAction(state, { type: "select", id: "ready-pr" });
  ({ state } = press(demo, state, "l"));
  assert.equal(state.armedAction, "land");

  // Repeated Enter on button or row returns block_repeat and does NOT confirm land.
  const repButton = demo.keyToAction(state, { key: "Enter", repeat: true, targetKind: "button" });
  assert.equal(repButton.type, "block_repeat");
  assert.equal(demo.applyAction(state, repButton).armedAction, "land");

  const repSpace = demo.keyToAction(state, { key: " ", repeat: true, targetKind: "button" });
  assert.equal(repSpace.type, "block_repeat");

  // Repeated l does NOT confirm land.
  const repLand = demo.keyToAction(state, { key: "l", repeat: true, targetKind: "row" });
  assert.equal(repLand, null);

  // Repeated j/k/ArrowDown/ArrowUp still navigate.
  const repNav = demo.keyToAction(state, { key: "j", repeat: true, targetKind: "row" });
  assert.equal(repNav.type, "move");
});

test("non-repeated Enter/Space on inspector buttons are not hijacked, Space on row is a safe no-op, modifiers ignored", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();

  assert.equal(demo.keyToAction(state, { key: "Enter", targetKind: "button" }), null);
  assert.equal(demo.keyToAction(state, { key: " ", targetKind: "button" }), null);

  // Space on a lane row does not answer the agent.
  const spaceRow = demo.keyToAction(state, { key: " ", targetKind: "row" });
  assert.equal(spaceRow.type, "noop_handled");
  assert.equal(demo.applyAction(state, spaceRow).items[0].lane, "needs_me");

  // Modifier keys and form inputs are ignored.
  assert.equal(demo.keyToAction(state, { key: "j", metaKey: true, targetKind: "row" }), null);
  assert.equal(demo.keyToAction(state, { key: "j", ctrlKey: true, targetKind: "row" }), null);
  assert.equal(demo.keyToAction(state, { key: "j", altKey: true, targetKind: "row" }), null);
  assert.equal(demo.keyToAction(state, { key: "j", targetKind: "input" }), null);
});

test("row select clears armedAction and Reset restores initial state", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();
  state = demo.applyAction(state, { type: "select", id: "ready-pr" });
  ({ state } = press(demo, state, "l"));
  assert.equal(state.armedAction, "land");

  // Selecting another row clears armedAction.
  state = demo.applyAction(state, { type: "select", id: "agent-question" });
  assert.equal(state.armedAction, null);

  // Complete a transition, then reset.
  ({ state } = press(demo, state, "1"));
  assert.equal(demo.completedCount(state), 1);
  state = demo.applyAction(state, { type: "reset" });
  assert.equal(demo.completedCount(state), 0);
  assert.equal(state.selectedId, "agent-question");
  assert.equal(state.armedAction, null);
  assert.deepEqual(plain(state.marked), []);
  assert.equal(state.diffOpen, false);
  assert.equal(demo.formatAnnouncement(state), "Demo reset");
});

test("toggling diff while Accept is armed keeps focus on toggle-diff instead of confirm-accept", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();
  state = demo.applyAction(state, { type: "select", id: "run-result" });
  ({ state } = press(demo, state, "a"));
  assert.equal(state.armedAction, "accept");

  // Activating toggle-diff while armed must keep focus on toggle-diff (not yank to confirm-accept).
  const toggled = demo.applyAction(state, { type: "toggle_diff" });
  assert.equal(toggled.armedAction, "accept");
  assert.equal(typeof demo.computeNextFocus, "function");
  assert.equal(demo.computeNextFocus({ type: "toggle_diff" }, toggled, "toggle-diff"), "toggle-diff");
  // Arming itself still moves focus to the confirm button.
  assert.equal(demo.computeNextFocus({ type: "arm", action: "accept" }, state, "toggle-diff"), "confirm-accept");
});

test("Escape ignores invisible diffOpen when another row is selected and clears marks directly", () => {
  const demo = loadDemo();
  let state = demo.createInitialState();

  // Mark stale-worktree, open diff on run-result, then switch back to stale-worktree.
  state = demo.applyAction(state, { type: "select", id: "stale-worktree" });
  ({ state } = press(demo, state, "x"));
  state = demo.applyAction(state, { type: "select", id: "run-result" });
  ({ state } = press(demo, state, "d"));
  assert.equal(state.diffOpen, true);

  state = demo.applyAction(state, { type: "select", id: "stale-worktree" });
  const esc = demo.keyToAction(state, { key: "Escape", targetKind: "row" });
  assert.deepEqual(plain(esc), { type: "clear_marks" });
  state = demo.applyAction(state, esc);
  assert.deepEqual(plain(state.marked), []);
  assert.equal(demo.formatAnnouncement(state), "Cleared worktree selection");
});

test("the page's static copy shows the rows the script starts with", () => {
  const demo = loadDemo();
  const html = readFileSync(join(site, "index.html"), "utf8");
  const texts = (name) => [...html.matchAll(new RegExp(`<span class="demo__row-${name}">([^<]*)</span>`, "g"))].map((m) => m[1]);
  const rows = plain(demo.visibleOrder(demo.createInitialState()));
  for (const name of ["title", "age", "reason"]) {
    assert.deepEqual(texts(name), rows.map((item) => item[name]), name);
  }
});

test("an accepted run lands like any ready PR", () => {
  const { click, control } = mountDemo();
  for (const id of ["row-run-result", "arm-accept", "confirm-accept", "row-run-result", "arm-land", "confirm-land"]) click(id);
  const text = (node) => (node.textContent ?? "") + (node.children ?? []).map(text).join("");
  assert.match(text(control("row-run-result")), /Landed #84/);
  assert.doesNotMatch(text(control("row-ready-pr")), /Landed/);
});

test("the shortcut legend is a named group", () => {
  const legend = mountDemo().stage.children.find((n) => n.className === "demo__legend");
  assert.equal(legend.getAttribute("aria-label"), "Keyboard shortcuts");
  assert.equal(legend.getAttribute("role"), "group");
});

// Safari doesn't focus a button on click, so activeElement still names the previous control.
test("Inspect diff keeps focus while Accept is armed", () => {
  const { click, focused } = mountDemo();
  click("row-run-result");
  click("arm-accept");
  assert.equal(focused(), "confirm-accept");
  click("toggle-diff");
  assert.equal(focused(), "toggle-diff");
});

test("keys act on the focused row, not on another one that is selected", () => {
  const { press, focused } = mountDemo();
  press("row-ready-pr", "Enter");
  assert.equal(focused(), "row-ready-pr", "Enter selects it and answers nobody");
  press("row-stale-worktree", "d");
  assert.equal(focused(), "confirm-remove");
  press("row-run-result", "j");
  assert.equal(focused(), "row-working-agent");
});

test("a key scrolls to what it focused, a tap on a row to the detail below", () => {
  const { click, press, revealed } = mountDemo();
  click("row-run-result");
  assert.match(revealed(), /demo__pane--detail/);
  press("row-run-result", "a");
  assert.equal(revealed(), "confirm-accept");
  press("confirm-accept", "Enter");
  assert.equal(revealed(), "row-agent-question");
});
