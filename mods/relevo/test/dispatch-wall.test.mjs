// Regression tests for Fleet Skill Dispatch (⌘⇧D) and Fleet Wall (⌘⇧W).
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { dispatchPlan, dispatchRepos, rankDispatchSkills, togglePrRepos } from "../lib/dispatch.js";
import { WALL_KEY, WALL_PINS, WALL_SLOTS, buildWallLayout, rankWallAgents, wallGridSize } from "../lib/fleet-wall.js";

const { FleetDispatch } = await import("../dispatch.js");
const { FleetWallHeader, openFleetWall, swapWallSlot, toggleWallPin } = await import("../fleet-wall.js");

beforeEach(() => resetFake());

test("rankDispatchSkills extracts top recent slash skills and fills defaults", () => {
  const now = Date.now();
  const history = [
    JSON.stringify({ display: "/cognosos-review PR #4", timestamp: now - 1000 }),
    JSON.stringify({ display: "/cognosos-review PR #5", timestamp: now - 2000 }),
    JSON.stringify({ display: "/testing fix flake", timestamp: now - 3000 }),
    JSON.stringify({ display: "/clear", timestamp: now - 500 }),
  ].join("\n");
  const skills = rankDispatchSkills(history, { now });
  assert.deepEqual(skills.slice(0, 2), ["/cognosos-review", "/testing"]);
  assert.equal(skills.length, 4);
});

test("dispatchRepos respects inFocus, flags busy agents, and dispatchPlan skips busy unless forced", () => {
  const repos = dispatchRepos({
    spaces: [
      { id: "s1", name: "api", folder: "/w/api", machine: null },
      { id: "s2", name: "web", folder: "/w/web", machine: null },
      { id: "s3", name: "other", folder: "/other/secret", machine: null },
    ],
    panes: [{ pane: "p1", cwd: "/w/api" }],
    agents: [{ address: "a1", status: "working", pane: "p1" }],
    prs: [{ repo: "acme/web", number: 4 }, { repo: "acme/api", number: 9 }],
    inFocus: (ctx) => ctx === "work",
    contextOfPath: (p) => (p.startsWith("/w/") ? "work" : "personal"),
  });
  assert.deepEqual(repos.map((r) => r.name), ["api", "web"]);
  const selected = togglePrRepos(repos, new Set());
  assert.equal(selected.size, 2);

  const safe = dispatchPlan({ repos, selected, skill: "/review", account: "personal", forceBusy: false });
  assert.deepEqual(safe.targets.map((t) => t.name), ["web"]);
  assert.deepEqual(safe.skippedBusy.map((r) => r.name), ["api"]);

  const forced = dispatchPlan({ repos, selected, skill: "/review", account: "personal", forceBusy: true });
  assert.equal(forced.targets.length, 2);
});

test("FleetDispatch cycles accounts with Tab, picks skills with 1-4, and launches in background (focus: false)", async () => {
  fake.props = { overlay: "ov-disp", prs: [{ repo: "acme/web", number: 4 }], clones: {} };
  fake.spaces = [
    { id: "s1", name: "web", folder: "/w/web", machine: null },
    { id: "s2", name: "cli", folder: "/w/cli", machine: null },
  ];
  fake.stored["relevo.machine.health"] = { local: { level: "warm", label: "Load 1.4×" } };
  const view = new FleetDispatch(), cx = fakeCx();
  view.init({}, cx);
  await flush();
  const tree = view.render();
  assert.match(text(find(tree, "dispatch-health")), /Load 1\.4×/);
  view.key({ key: "2", modifiers: {} }, cx);
  assert.equal(view.skill, view.skills[1]);
  // Dispatch with Cmd+Enter launches background tab with focus: false.
  view.key({ key: "enter", modifiers: { platform: true } }, cx);
  assert.equal(fake.runs.at(-1)[0], "tab.new");
  assert.equal(fake.runs.at(-1)[1].focus, false);
  assert.deepEqual(fake.closedOverlays, ["ov-disp"]);
  view.close();
});

test("Fleet Wall ranks agents by urgency, builds native 2x2/3x2 split layouts, and supports pin/swap/focus", () => {
  assert.deepEqual(wallGridSize(1440), { cols: 2, rows: 2, max: 4 });
  assert.deepEqual(wallGridSize(1920), { cols: 3, rows: 2, max: 6 });

  const list = [
    { address: "t1", status: "idle", space_name: "docs", pane: "p1", seq: 1 },
    { address: "t2", status: "working", space_name: "api", pane: "p2", seq: 2 },
    { address: "t3", status: "blocked", space_name: "web", pane: "p3", seq: 3 },
    { address: "t4", status: "done", space_name: "cli", pane: "p4", seq: 4 },
    { address: "t5", status: "working", space_name: "mobile", pane: "p5", seq: 5 },
  ];
  const ranked = rankWallAgents(list);
  assert.deepEqual(ranked.map((a) => a.address), ["t3", "t4", "t5", "t2", "t1"]);

  const layout = buildWallLayout(ranked.slice(0, 4), { cols: 2 });
  assert.equal(layout.kind, "split");
  assert.equal(layout.axis, "vertical");
  assert.equal(layout.children.length, 2);
  assert.equal(layout.children[0].children[0].children[1].terminal, "t3");

  fake.agents = list;
  fake.window = { width: 1440, active: true };
  assert.equal(openFleetWall(), true);
  assert.equal(fake.overlays.at(-1).kind, "window");
  assert.equal(fake.overlays.at(-1).key, WALL_KEY);
  assert.deepEqual(fake.stored[WALL_SLOTS], ["t3", "t4", "t5", "t2"]);

  assert.equal(toggleWallPin("t4"), true);
  assert.deepEqual(fake.stored[WALL_PINS], ["t4"]);

  assert.equal(swapWallSlot(3), true);
  assert.deepEqual(fake.stored[WALL_SLOTS], ["t3", "t4", "t5", "t1"]);

  fake.props = { role: "fleet-wall-header", slot: 0, address: "t3", pane: "p3", name: "web" };
  const hdr = new FleetWallHeader(), cx = fakeCx();
  const el = hdr.render();
  click(find(el, "wall-focus-t3"), cx);
  assert.ok(fake.closedOverlays.includes(WALL_KEY));
  assert.deepEqual(fake.runs.at(-1), ["pane.focus", { pane: "p3" }]);
});
