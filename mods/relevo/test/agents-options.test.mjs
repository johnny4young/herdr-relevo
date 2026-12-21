// Unit and render tests for relevo-agents native AgentInfo.since, helper folding, and layoutOptions() across sidebars.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, setFakeCap } from "./fake/herdr.mjs";
import { fakeCx, find, flush } from "./fake/ui.mjs";
import { agentSince, isHelperFolded, syncHelperFoldOption, toggleHelperFold, trackAgentChanges } from "../../relevo-agents/lib/state.js";

const { default: Agents } = await import("../../relevo-agents/main.js");
const { default: Spaces } = await import("../../relevo-spaces/main.js");

beforeEach(() => {
  resetFake();
  for (const k of ["changed", "pins", "closed", "seen"]) localStorage.removeItem(k);
});

test("relevo-agents state: native AgentInfo.since clamps skew and backfills persisted poll timestamps", () => {
  const now = 1_700_000_000_000;
  const changed = {
    t1: { s: "idle", at: now - 5_000 },
    goneOld: { s: "idle", at: now - 31 * 86400_000 },
  };
  const dirty = trackAgentChanges(changed, [
    { address: "t1", status: "done", since: now - 120_000 },
    { address: "t2", status: "working", since: now + 60_000 },
    { address: "t3", status: "blocked", since: null },
  ], now);
  assert.equal(dirty, true);
  assert.equal(changed.t1.at, now - 120_000, "backfills native since even when done/idle status did not change");
  assert.equal(changed.t2.at, now, "clamps future clock skew to now");
  assert.equal(changed.t3.at, now, "falls back to now when since is null");
  assert.equal(changed.goneOld, undefined, "prunes stale departed agents");
  assert.equal(agentSince(changed, { address: "t1", since: now - 90_000 }, now), now - 90_000);
  assert.equal(agentSince(changed, { address: "t3", since: null }, now), now);
  assert.equal(trackAgentChanges(changed, [{ address: "t2", status: "working", since: now + 60_000 }], now + 5_000), false, "a future since does not rewrite storage every poll");
  assert.equal(agentSince(changed, { address: "t2", since: now + 60_000 }, now + 5_000), now);
});

test("relevo-agents state: helperToggled resets when fold_helpers changes live", () => {
  const toggled = new Set();
  let last = syncHelperFoldOption(toggled, null, false);
  assert.equal(isHelperFolded(toggled, last, "t1"), false);
  toggleHelperFold(toggled, "t1");
  assert.equal(isHelperFolded(toggled, last, "t1"), true);

  // Flipping fold_helpers live in Settings clears per-agent overrides instead of inverting them.
  last = syncHelperFoldOption(toggled, last, true);
  assert.equal(toggled.size, 0);
  assert.equal(isHelperFolded(toggled, last, "t1"), true);
  toggleHelperFold(toggled, "t1");
  assert.equal(isHelperFolded(toggled, last, "t1"), false);
});

async function mountAgents() {
  fake.agents = [{
    address: "t1", status: "idle", pane: "p1", tab: "tb1", title: "main", space: "sp1", space_name: "app",
    program: { name: "claude", agent: true }, seq: 1, pinned: false, cwd: "/work/app", since: Date.now() - 60_000,
  }];
  fake.terminals = [
    { address: "t1", state: "live", labels: { "agent.account": "personal" } },
    { address: "sub1", parent: "t1", state: "live", name: "helper-1", labels: {} },
  ];
  fake.panes = [{ pane: "p1", terminal: "t1", tab: "tb1", cwd: "/work/app", program: { name: "claude", agent: true } }];
  fake.spaces = [{ id: "sp1", name: "app", active: true, tabs: [{ id: "tb1", name: "1" }] }];
  fake.stored["relevo.setup"] = { accounts: { personal: { label: "Personal", letter: "P", bg: "#000", fg: "#fff" } }, contexts: [{ key: "personal", account: "personal" }] };
  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  await flush();
  return { mod, cx };
}

test("relevo-agents render: fold_helpers isolates helperToggled from group folded headers and supports compact_sidebar", async () => {
  const { mod, cx } = await mountAgents();

  // Without layoutOptions (herdr <= 0.1.18): defaults apply cleanly.
  let tree = mod.render(cx);
  assert.ok(find(tree, "sub-sub1"), "helpers start expanded by default");
  assert.equal(find(tree, "line-t1").box.h, 28);
  assert.equal(find(tree, "sub-sub1").box.h, 26);
  assert.equal(find(tree, "ag-t1").box.px, 7);

  // Enable fold_helpers and compact_sidebar via layoutOptions().
  let opts = { fold_helpers: true, compact_sidebar: true };
  setFakeCap("layoutOptions", () => opts);
  tree = mod.render(cx);
  assert.equal(find(tree, "sub-sub1"), null, "helpers start folded when fold_helpers is true");
  assert.equal(find(tree, "line-t1").box.h, 24);
  assert.equal(find(tree, "ag-t1").box.px, 5);
  assert.equal(mod.folded.size, 0, "group header folded Set stays untouched by helper folding");

  // Click chevron to expand helpers for t1; verify compact sub-row height.
  find(tree, "fold-t1").handlers.on_click({ stop_propagation() {} }, cx);
  tree = mod.render(cx);
  assert.ok(find(tree, "sub-sub1"), "helper expands on chevron click");
  assert.equal(find(tree, "sub-sub1").box.h, 22);
  assert.equal(mod.folded.size, 0, "toggling helper never mutates group folded Set");

  // Clicking the lane glyph (agent-fold-t1) also toggles helperToggled.
  find(tree, "agent-fold-t1").handlers.on_click({ stop_propagation() {} }, cx);
  tree = mod.render(cx);
  assert.equal(find(tree, "sub-sub1"), null);

  // Flipping fold_helpers back to false live clears overrides and expands helpers again.
  opts = { fold_helpers: false, compact_sidebar: false };
  tree = mod.render(cx);
  assert.ok(find(tree, "sub-sub1"));
  assert.equal(find(tree, "line-t1").box.h, 28);
});

test("relevo-agents render: a folded tree still shows the helper that needs you", async () => {
  const { mod, cx } = await mountAgents();
  fake.terminals.push({ address: "sub2", parent: "t1", state: "live", name: "helper-2", status: "blocked", labels: {} });
  setFakeCap("layoutOptions", () => ({ fold_helpers: true }));
  const tree = mod.render(cx);
  assert.equal(find(tree, "sub-sub1"), null);
  assert.ok(find(tree, "sub-sub2"), "a blocked helper stays shown, as in Herdr's Helpers option");
});

test("relevo-spaces render: compact_sidebar tightens folder, space, and child row heights and degrades when absent", async () => {
  fake.spaces = [{ id: "sp1", name: "app", active: true, tabs: [{ id: "tb1", name: "1" }] }];
  fake.panes = [{ pane: "p1", space: "sp1", tab: "tb1", terminal: "t1", cwd: "/work/app" }];
  fake.terminals = [{ address: "t1", state: "live", cwd: "/work/app", labels: { "herdr.space": "sp1" } }];
  fake.stored["space-folders"] = { "": { list: [{ id: "f1", name: "Work", path: "/work", rules: ["/work/*"], folded: false }], spaces: { sp1: "f1" } } };
  const mod = new Spaces(), cx = fakeCx();
  mod.init({}, cx);
  await flush();

  // Default / <= 0.1.18 (no layoutOptions).
  let tree = mod.render(cx);
  assert.equal(find(tree, "folder-f1").box.h, 26);
  assert.equal(find(tree, "space-sp1").box.h, 30);

  // Compact mode via layoutOptions().
  setFakeCap("layoutOptions", () => ({ compact_sidebar: true }));
  tree = mod.render(cx);
  assert.equal(find(tree, "folder-f1").box.h, 22);
  assert.equal(find(tree, "space-sp1").box.h, 25);
});
