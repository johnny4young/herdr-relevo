// Pure Node unit tests for relevo-tabs (no Herdr fake).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { dragMove, find, isTabEnded, tabLabel, tabProgram, tabStatus, trafficLightsPadding } from "../lib/tabs.js";

describe("relevo-tabs pure module isolation", () => {
  it("lib/tabs.js does not import herdr, gpui or main.js", () => {
    const src = readFileSync(new URL("../lib/tabs.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /from\s+["'](?:herdr|gpui-[^"']+)["']/);
    assert.doesNotMatch(src, /from\s+["']\.\/main\.js["']/);
  });
});

describe("find", () => {
  it("locates root and nested nodes and returns null when absent", () => {
    const tree = {
      id: "root",
      children: [
        { id: "sidebar", size: { px: 220 } },
        { id: "panel", children: [{ id: "panel-body", active: "files" }] },
      ],
    };
    assert.equal(find(tree, "root"), tree);
    assert.equal(find(tree, "panel-body").active, "files");
    assert.equal(find(tree, "missing"), null);
    assert.equal(find(null, "sidebar"), null);
  });
});

describe("tabProgram and tabLabel", () => {
  it("prefers agent pane over shell pane, keeps explicit names, falls back to Terminal and marks zoomed tabs", () => {
    const panes = [
      { tab: "t1", program: { name: "zsh", agent: false } },
      { tab: "t1", program: { name: "Claude", agent: true } },
      { tab: "t2", program: { name: "zsh", agent: false } },
    ];
    assert.equal(tabProgram({ id: "t1" }, panes).name, "Claude");
    assert.equal(tabProgram({ id: "t2" }, panes).name, "zsh");
    assert.equal(tabProgram({ id: "t3" }, panes), null);

    assert.equal(tabLabel({ id: "t1", name: "tb1" }, panes), "Claude");
    assert.equal(tabLabel({ id: "t1", name: "Deploy" }, panes), "Deploy");
    assert.equal(tabLabel({ id: "t2", name: "tb42" }, panes), "zsh");
    assert.equal(tabLabel({ id: "t3", name: "tb7" }, panes), "Terminal");
    assert.equal(tabLabel({ id: "t1", name: "tb1", zoomed: true }, panes), "Claude Z");
    assert.equal(tabLabel({ id: "t3", name: "Logs", zoomed: true }, panes), "Logs Z");
  });
});

describe("dragMove", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("returns 1-based target index for valid forward and backward moves", () => {
    assert.deepEqual(dragMove(tabs, 0, "c"), { id: "a", index: 3 });
    assert.deepEqual(dragMove(tabs, 2, "a"), { id: "c", index: 1 });
  });

  it("guards against null, same-index, closed-tab out-of-range and unknown targets", () => {
    assert.equal(dragMove(tabs, null, "b"), null);
    assert.equal(dragMove(tabs, undefined, "b"), null);
    assert.equal(dragMove(tabs, -1, "b"), null);
    assert.equal(dragMove(tabs, 3, "a"), null);
    assert.equal(dragMove(tabs, 1, "b"), null);
    assert.equal(dragMove(tabs, 0, "gone"), null);
  });
});

describe("trafficLightsPadding", () => {
  const macWin = { platform: "macos", titlebar: "none", fullscreen: false };

  it("computes padding from traffic_lights, zoom and visible/hidden/narrow sidebar", () => {
    const withWideSidebar = { traffic_lights: [20, 12], children: [{ id: "sidebar", size: { px: 200 } }] };
    assert.equal(trafficLightsPadding(withWideSidebar, macWin, 1), 10);

    const withRail = { traffic_lights: [20, 12], children: [{ id: "sidebar", size: { px: 44 } }] };
    assert.equal(trafficLightsPadding(withRail, macWin, 1), 40);

    const withHiddenSidebar = { traffic_lights: [20, 12], children: [{ id: "sidebar", hidden: true, size: { px: 260 } }] };
    assert.equal(trafficLightsPadding(withHiddenSidebar, macWin, 1), 84);

    const noSidebar = { traffic_lights: [20, 12], children: [] };
    assert.equal(trafficLightsPadding(noSidebar, macWin, 1.25), 84 / 1.25);
  });

  it("falls back to zoom=1 for invalid zoom and returns 10 outside macOS borderless non-fullscreen", () => {
    const noSidebar = { traffic_lights: [20, 12], children: [] };
    for (const badZoom of [0, -1, undefined, null, NaN, Infinity]) {
      assert.equal(trafficLightsPadding(noSidebar, macWin, badZoom), 84);
    }

    assert.equal(trafficLightsPadding(noSidebar, { ...macWin, fullscreen: true }, 1), 10);
    assert.equal(trafficLightsPadding(noSidebar, { ...macWin, titlebar: "native" }, 1), 10);
    assert.equal(trafficLightsPadding(noSidebar, { ...macWin, platform: "linux" }, 1), 10);
    assert.equal(trafficLightsPadding(noSidebar, { ...macWin, platform: "windows" }, 1), 10);
    assert.equal(trafficLightsPadding({ children: [] }, macWin, 1), 10);
  });
});

describe("isTabEnded", () => {
  it("marks a tab only when every terminal in it is a shell an ended session left", () => {
    const panes = [{ tab: "t1", terminal: "a1" }, { tab: "t2", terminal: "a1" }, { tab: "t2", terminal: "a2" }];
    const ended = new Set(["a1"]);
    assert.deepEqual(["t1", "t2", "t3"].map((id) => isTabEnded({ id }, panes, ended)), [true, false, false]);
  });
});

describe("tabStatus", () => {
  it("shows working for a resting CAO supervisor waiting on a live worker, while keeping blocked and done intact", () => {
    const panes = [
      { tab: "tb1", terminal: "t1" },
      { tab: "tb2", terminal: "t2" },
      { tab: "tb3", terminal: "t3" },
    ];
    const agents = [
      { address: "t1", tab: "tb1", status: "done" },
      { address: "t2", tab: "tb2", status: "done" },
      { address: "t3", tab: "tb3", status: "done" },
    ];
    const terms = new Map([
      ["t1", { address: "t1", state: "live", labels: { "cao.managed": "1", "cao.waiting": "2", "cao.terminal_id": "sup-1" } }],
      ["w1", { address: "w1", state: "live", labels: { "cao.caller": "sup-1" } }],
      ["t2", { address: "t2", state: "live", labels: { "cao.managed": "1", "cao.waiting": "1", "cao.terminal_id": "sup-2" } }],
      ["t3", { address: "t3", state: "live", labels: { "cao.managed": "1", "cao.waiting": "1", "cao.terminal_id": "sup-1", "agent.ask": "question?" } }],
    ]);
    assert.equal(tabStatus({ id: "tb1", status: "done" }, panes, agents, terms), "working");
    assert.equal(tabStatus({ id: "tb1", status: "blocked" }, panes, agents, terms), "blocked");
    assert.equal(tabStatus({ id: "tb2", status: "done" }, panes, agents, terms), "done");
    assert.equal(tabStatus({ id: "tb3", status: "done" }, panes, agents, terms), "done");
  });
});
