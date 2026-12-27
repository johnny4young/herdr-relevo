// Pure state-machine tests for the landing page's interactive relay demo, run in a browser-free VM context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import vm from "node:vm";

const demoPath = join(fileURLToPath(new URL("../../site/", import.meta.url)), "demo.js");
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadDemo() {
  const code = readFileSync(demoPath, "utf8");
  const windowObj = {};
  const documentObj = {
    getElementById: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const sandbox = {
    window: windowObj,
    document: documentObj,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  windowObj.window = windowObj;
  windowObj.document = documentObj;
  windowObj.addEventListener = () => {};
  vm.runInNewContext(code, sandbox, { filename: "site/demo.js" });
  assert.ok(windowObj.RelevoDemo, "demo.js attaches window.RelevoDemo");
  return windowObj.RelevoDemo;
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

test("rendered .demo__legend sets role=group alongside aria-label", () => {
  const code = readFileSync(demoPath, "utf8");
  function makeNode(tag) {
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      children: [],
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren(...nodes) { this.children = nodes; },
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      contains() { return false; },
    };
    return node;
  }
  const appEl = makeNode("div");
  const stageEl = makeNode("div");
  const liveEl = makeNode("p");
  const windowObj = { addEventListener() {} };
  const documentObj = {
    createElement: makeNode,
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: (id) => (id === "demo-app" ? appEl : id === "demo-stage" ? stageEl : id === "demo-live" ? liveEl : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  windowObj.window = windowObj;
  windowObj.document = documentObj;
  vm.runInNewContext(code, {
    window: windowObj,
    document: documentObj,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  }, { filename: "site/demo.js" });

  const legend = stageEl.children.find((n) => n.className === "demo__legend");
  assert.ok(legend, "legend element rendered");
  assert.equal(legend.getAttribute("aria-label"), "Keyboard shortcuts");
  assert.equal(legend.getAttribute("role"), "group");
});

test("clicking Inspect diff while Accept is armed focuses toggle-diff even if activeElement does not move on click", () => {
  const code = readFileSync(demoPath, "utf8");
  const handlers = new Map();
  let focusedNode = null;

  function findByFocusId(root, id) {
    if (root.getAttribute && root.getAttribute("data-focus-id") === id) return root;
    for (const child of root.children ?? []) {
      const found = findByFocusId(child, id);
      if (found) return found;
    }
    return null;
  }

  function makeNode(tag) {
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      children: [],
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren(...nodes) { this.children = nodes; },
      addEventListener(type, fn) { handlers.set(type, fn); },
      closest(sel) { return sel === "button[data-action]" && this.getAttribute("data-action") ? this : null; },
      focus() { focusedNode = this; documentObj.activeElement = this; },
      querySelector(sel) {
        const m = sel.match(/^\[data-focus-id="([^"]+)"\]$/);
        return m ? findByFocusId(this, m[1]) : null;
      },
      querySelectorAll() { return []; },
      contains() { return true; },
    };
    return node;
  }

  const appEl = makeNode("div");
  const stageEl = makeNode("div");
  const liveEl = makeNode("p");
  const windowObj = { addEventListener() {} };
  const documentObj = {
    activeElement: null,
    createElement: makeNode,
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: (id) => (id === "demo-app" ? appEl : id === "demo-stage" ? stageEl : id === "demo-live" ? liveEl : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  windowObj.window = windowObj;
  windowObj.document = documentObj;
  vm.runInNewContext(code, {
    window: windowObj,
    document: documentObj,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  }, { filename: "site/demo.js" });

  const click = handlers.get("click");
  // Select run-result and arm Accept.
  click({ target: findByFocusId(stageEl, "row-run-result") });
  click({ target: findByFocusId(stageEl, "arm-accept") });
  assert.equal(focusedNode?.getAttribute("data-focus-id"), "confirm-accept");

  // Click Inspect diff without browser moving document.activeElement (Safari/Firefox macOS).
  const diffBtn = findByFocusId(stageEl, "toggle-diff");
  assert.ok(diffBtn);
  click({ target: diffBtn });
  assert.equal(focusedNode?.getAttribute("data-focus-id"), "toggle-diff");
});
