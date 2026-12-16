// The tab bar on the fake app: going to another space leaves the side panel as it was.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text } from "./fake/ui.mjs";

const { default: Tabs } = await import("../../relevo-tabs/main.js");

beforeEach(() => resetFake());

const layoutWith = (hidden) => ({ id: "root", children: [{ id: "panel", hidden, children: [{ id: "panel-body", active: "inbox", children: [] }] }] });
const space = (id, active) => ({ id, name: id, active, tabs: [{ id: `${id}-t`, name: "1", active: true }] });

test("switching spaces never shows or hides the panel", () => {
  const tabs = new Tabs(), cx = fakeCx();
  tabs.init({}, cx);
  for (const hidden of [false, true]) {
    fake.layout = layoutWith(hidden);
    fake.spaces = [space("a", true), space("b", false)];
    tabs.render(cx);
    fake.spaces = [space("a", false), space("b", true)];
    tabs.render(cx);
    fake.spaces = [space("a", true), space("b", false)];
    tabs.render(cx);
  }
  assert.deepEqual(fake.runs.filter(([name]) => name.startsWith("layout.")), []);
});

test("a draw reads the panes once, however many tabs", () => {
  const tabs = new Tabs(), cx = fakeCx();
  tabs.init({}, cx);
  fake.layout = layoutWith(false);
  fake.spaces = [{ id: "a", name: "a", active: true, tabs: Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: `tb${i}`, active: i === 0 })) }];
  fake.panes = Array.from({ length: 8 }, (_, i) => ({ pane: `p${i}`, tab: `t${i}`, program: { name: "zsh" } }));
  const before = fake.reads.panes;
  tabs.render(cx);
  assert.equal(fake.reads.panes - before, 1);
});

const drawn = (tabs, ps = []) => {
  fake.layout = layoutWith(false);
  fake.spaces = [{ id: "a", name: "a", active: true, tabs }];
  fake.panes = ps;
  const view = new Tabs(), cx = fakeCx();
  view.init({}, cx);
  return { root: view.render(cx), cx };
};
const three = () => drawn(["t0", "t1", "t2"].map((id, i) => ({ id, name: id, active: i === 0 })));

test("a tab dragged onto another moves there; let go on itself, it is selected", () => {
  const { root, cx } = three();
  const down = (id) => find(root, `tab-${id}`).handlers["on_mouse_down:left"]({ click_count: 1 }, cx);
  const up = (id) => find(root, `tab-${id}`).handlers["on_mouse_up:left"]({}, cx);
  down("t0"); up("t2");
  down("t1"); up("t1");
  up("t2");
  assert.deepEqual(fake.runs, [["tab.move", { id: "t0", index: 3 }], ["tab.select", { id: "t1" }], ["tab.select", { id: "t2" }]]);
});

test("the wheel goes to the previous or next tab, and a small nudge does nothing", () => {
  const { root } = three();
  for (const y of [3, -3, 0.5, -0.5]) root.handlers.on_scroll_wheel({ delta: { y } });
  assert.deepEqual(fake.runs.map(([name]) => name), ["tab.prev", "tab.next"]);
});

test("a named tab keeps its name; an automatic one says its agent, else its program, else Terminal", () => {
  const { root } = drawn([
    { id: "named", name: "deploy", active: true },
    { id: "agent", name: "tb2" },
    { id: "shell", name: "tb3", zoomed: true },
    { id: "empty", name: "tb4" },
  ], [
    { pane: "p1", tab: "named", program: { name: "Claude", agent: true } },
    { pane: "p2", tab: "agent", program: { name: "zsh" } },
    { pane: "p3", tab: "agent", program: { name: "Claude", agent: true } },
    { pane: "p4", tab: "shell", program: { name: "zsh" } },
  ]);
  assert.deepEqual(["named", "agent", "shell", "empty"].map((id) => text(find(root, `tab-${id}`))), ["deploy", "Claude", "zsh Z", "Terminal"]);
});
