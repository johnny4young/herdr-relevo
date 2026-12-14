// From this folder: node --test 'test/*.test.mjs'.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeSpace,
  computeLightsPadding,
  findNode,
  isPanelActive,
  shownTabs,
  tabBadge,
  tabBaseName,
  tabDescriptors,
  tabLabel,
  tabProgram,
  tabReleaseAction,
  tabWheelAction,
  visiblePanels,
} from "../lib/tabs.js";

test("activeSpace and shownTabs return the active space tabs or empty list", () => {
  const spaces = [
    { id: "s1", active: false, tabs: [{ id: "t1", name: "a" }] },
    { id: "s2", active: true, tabs: [{ id: "t2", name: "b" }, { id: "t3", name: "c" }] },
  ];
  assert.equal(activeSpace(spaces)?.id, "s2");
  assert.deepEqual(shownTabs(spaces).map((t) => t.id), ["t2", "t3"]);
  assert.equal(activeSpace([{ id: "s1", active: false }]), null);
  assert.deepEqual(shownTabs([]), []);
  assert.deepEqual(shownTabs(null), []);
});

test("tabProgram gives agent panes precedence over non-agent panes in multi-pane tabs", () => {
  const panes = [
    { tab: "t1", program: { name: "zsh", agent: false } },
    { tab: "t1", program: { name: "Claude", agent: true, icon: "claude.svg" } },
    { tab: "t1", program: { name: "Codex", agent: true } },
    { tab: "t2", program: { name: "nvim", agent: false } },
    { tab: "t2", program: { name: "zsh", agent: false } },
  ];
  assert.equal(tabProgram("t1", panes)?.name, "Claude");
  assert.equal(tabProgram("t2", panes)?.name, "nvim");
  assert.equal(tabProgram("t3", panes), null);
  assert.equal(tabProgram("t1", []), null);
});

test("tabBaseName and tabLabel resolve custom vs auto-generated tab names and zoomed suffix", () => {
  assert.equal(tabBaseName({ name: "tb0" }, { name: "Claude" }), "Claude");
  assert.equal(tabBaseName({ name: "tb12" }, null), "Terminal");
  assert.equal(tabBaseName({ name: "API server" }, { name: "zsh" }), "API server");
  assert.equal(tabBaseName({ name: "tb-notes" }, { name: "zsh" }), "tb-notes");
  assert.equal(tabBaseName({ name: "tb1a" }, { name: "zsh" }), "tb1a");

  assert.equal(tabLabel({ name: "tb1", zoomed: true }, { name: "Codex" }), "Codex Z");
  assert.equal(tabLabel({ name: "Logs", zoomed: true }, null), "Logs Z");
  assert.equal(tabLabel({ name: "Logs", zoomed: false }, null), "Logs");
});

test("tabBadge maps working, blocked, done and ignores idle or unknown states", () => {
  assert.deepEqual(tabBadge("working"), { kind: "spinner", tone: "working" });
  assert.deepEqual(tabBadge("blocked"), { kind: "dot", tone: "blocked" });
  assert.deepEqual(tabBadge("done"), { kind: "dot", tone: "done" });
  assert.equal(tabBadge("idle"), null);
  assert.equal(tabBadge(undefined), null);
  assert.equal(tabBadge("unknown"), null);
});

test("tabDescriptors preserves ordering across empty, single and multi-pane tabs", () => {
  assert.deepEqual(tabDescriptors([], []), []);

  const single = tabDescriptors(
    [{ id: "s1", active: true, tabs: [{ id: "t1", name: "tb1", active: true, status: "working" }] }],
    [{ tab: "t1", program: { name: "Claude", agent: true } }],
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].label, "Claude");
  assert.equal(single[0].active, true);
  assert.equal(single[0].showClose, true);
  assert.deepEqual(single[0].badge, { kind: "spinner", tone: "working" });

  const multi = tabDescriptors(
    [{
      id: "s1",
      active: true,
      tabs: [
        { id: "t1", name: "tb1", active: false, status: "blocked" },
        { id: "t2", name: "Server", active: true, zoomed: true, status: "done" },
        { id: "t3", name: "tb3", active: false, status: "idle" },
      ],
    }],
    [
      { tab: "t1", program: { name: "zsh" } },
      { tab: "t1", program: { name: "Codex", agent: true } },
      { tab: "t2", program: { name: "node" } },
    ],
  );
  assert.deepEqual(multi.map((d) => [d.id, d.index, d.label, d.showClose, d.badge]), [
    ["t1", 0, "Codex", false, { kind: "dot", tone: "blocked" }],
    ["t2", 1, "Server Z", true, { kind: "dot", tone: "done" }],
    ["t3", 2, "Terminal", false, null],
  ]);
});

test("tabReleaseAction selects on click and moves to 1-based index on drag", () => {
  const tabs = [{ id: "t1" }, { id: "t2" }, { id: "t3" }];
  assert.deepEqual(tabReleaseAction(1, 1, tabs), { command: "tab.select", args: { id: "t2" } });
  assert.deepEqual(tabReleaseAction(null, 0, tabs), { command: "tab.select", args: { id: "t1" } });
  assert.deepEqual(tabReleaseAction(0, 2, tabs), { command: "tab.move", args: { id: "t1", index: 3 } });
  assert.deepEqual(tabReleaseAction(2, 0, tabs), { command: "tab.move", args: { id: "t3", index: 1 } });
  assert.deepEqual(tabReleaseAction(0, 1, tabs, [{ id: "t1" }]), { command: "tab.select", args: { id: "t2" } });
  assert.equal(tabReleaseAction(0, 9, tabs), null);
});

test("tabWheelAction switches tabs only when scroll delta reaches threshold", () => {
  assert.equal(tabWheelAction(undefined), null);
  assert.equal(tabWheelAction(NaN), null);
  assert.equal(tabWheelAction(0), null);
  assert.equal(tabWheelAction(0.5), null);
  assert.equal(tabWheelAction(-0.9), null);
  assert.equal(tabWheelAction(1), "tab.prev");
  assert.equal(tabWheelAction(-2), "tab.next");
});

test("computeLightsPadding adjusts for macOS traffic lights, zoom and sidebar width", () => {
  const mac = { platform: "macos", titlebar: "none", fullscreen: false };
  const root = { traffic_lights: [16, 16] };

  assert.equal(computeLightsPadding({ windowInfo: mac, root, sidebar: { hidden: true, size: { px: 200 } }, zoom: 1 }), 80);
  assert.equal(computeLightsPadding({ windowInfo: mac, root, sidebar: { hidden: false, size: { px: 44 } }, zoom: 1 }), 36);
  assert.equal(computeLightsPadding({ windowInfo: mac, root, sidebar: { hidden: false, size: { px: 200 } }, zoom: 1 }), 10);
  assert.equal(computeLightsPadding({ windowInfo: mac, root, sidebar: { hidden: true }, zoom: 2 }), 40);
  assert.equal(computeLightsPadding({ windowInfo: { ...mac, fullscreen: true }, root, sidebar: null, zoom: 1 }), 10);
  assert.equal(computeLightsPadding({ windowInfo: { platform: "linux", titlebar: "none" }, root, sidebar: null, zoom: 1 }), 10);
});

test("findNode, isPanelActive and visiblePanels inspect layout visibility", () => {
  const root = {
    id: "root",
    children: [
      { id: "panel", hidden: false, children: [{ id: "panel-body", active: "files" }] },
      { id: "files", hidden: false },
    ],
  };
  const panel = findNode(root, "panel");
  const body = findNode(root, "panel-body");

  assert.equal(isPanelActive("files", panel, body), true);
  assert.equal(isPanelActive("changes", panel, body), false);
  assert.equal(isPanelActive("files", { ...panel, hidden: true }, body), false);

  assert.deepEqual(visiblePanels(null, root), { files: true, changes: true });
  assert.deepEqual(visiblePanels(["files"], { id: "root", children: [{ id: "files", hidden: true }] }), { files: false, changes: false });
  assert.deepEqual(visiblePanels(["changes"], root), { files: false, changes: true });
});
