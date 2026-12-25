// Lists and screens: one filled action per group, what a list shows while it reads or holds nothing, a chart that can be read, and a real checkbox.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";

const ui = await import("../ui.js");
const { Inbox } = await import("../inbox.js");
const { UsageDialog } = await import("../usage.js");
const { SessionFinder } = await import("../sessions.js");
const { dayKey } = await import("../lib/usage.js");
const t = new Proxy({}, { get: (_x, name) => (typeof name === "string" ? `#${name}` : undefined) });
const FILLS = [t.solid, t.blocked, t.accent];
const walk = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.items ?? []) walk(child, out);
  return out;
};
const filledButtons = (tree) => walk(tree).filter((n) => n.kind === "button" && FILLS.includes(n.fill)).map((n) => n.key);

beforeEach(() => resetFake());

// A row drawn as Reviews and Runs draw theirs, selected so its other actions show.
const item = (options) => Inbox.prototype.item.call({ selected: () => true, pick() {} }, t, "row", { turn: "me", title: "app #1", ...options });

test("the first kind that asks for a fill keeps it; later ones are outlined and plain kinds pass through", () => {
  const fill = ui.oneFill();
  assert.deepEqual(["ghost", undefined, "go", "solid", "accent", "danger", "outline"].map(fill), ["ghost", undefined, "go", "outline", "outline", "danger", "outline"]);
  assert.deepEqual(["solid", "go", "accent", "outline", "ghost", "danger", undefined].map(ui.isFilled), [true, true, true, false, false, false, false]);
});

test("a row draws one filled button: its main action's, and the rest outlined", () => {
  const main = { id: "review", label: "Review", run() {}, kind: "go" };
  const tree = item({ main, actions: [main, { id: "open", label: "Open PR", run() {}, kind: "solid" }, { id: "land", label: "Land", run() {}, kind: "accent" }, { id: "agent", label: "Agent", run() {} }] });
  assert.deepEqual(filledButtons(tree), ["review"]);
  assert.equal(find(tree, "open").stroke, t.border, "what lost the fill is an outlined button");
  assert.equal(find(tree, "land").stroke, t.border);
});

test("with a plain main action, the first of the rest that asks keeps the fill", () => {
  const main = { id: "open", label: "Open", run() {} };
  const tree = item({ main, actions: [main, { id: "fix", label: "Fix", run() {}, kind: "solid" }, { id: "retry", label: "Retry", run() {}, kind: "go" }] });
  assert.deepEqual(filledButtons(tree), ["fix"]);
});

test("a control that fills itself is told whether the fill is still free", () => {
  const got = [];
  const own = (id) => ({ id, run() {}, kind: "solid", el: (kind) => { got.push([id, kind]); return ui.button(t, id, id, () => {}, { kind }); } });
  const tree = item({ main: { id: "review", label: "Review", run() {}, kind: "go" }, actions: [own("fix"), own("conflicts")] });
  assert.deepEqual(got, [["fix", "outline"], ["conflicts", "outline"]]);
  assert.deepEqual(filledButtons(tree), ["review"]);
  got.length = 0;
  const free = item({ main: { id: "open", label: "Open", run() {} }, actions: [own("fix"), own("conflicts")] });
  assert.deepEqual(got, [["fix", "solid"], ["conflicts", "outline"]]);
  assert.deepEqual(filledButtons(free), ["fix"]);
});

test("a placeholder is a bar that breathes, and a list's rows stand in as pairs of them", () => {
  const bar = ui.skeleton(t, 120);
  assert.deepEqual([bar.box.w, bar.box.h, bar.fill], [120, 8, t.border]);
  assert.deepEqual(bar.pulse.opacity, { from: 1, to: 0.45, period: 1400 });
  const rows = ui.skeletonRows(t, "wait", [[100, 40], [80]]);
  assert.deepEqual(rows.map((r) => r.key), ["wait-0", "wait-1"]);
  assert.deepEqual(rows.map((r) => r.items.length), [2, 1]);
  assert.ok(rows.every((r) => r.items.every((b) => b.pulse?.opacity)));
});

test("an empty screen says what is missing as a status, with a mark and at most one way on", () => {
  const plain = ui.emptyState(t, "none", "No sessions");
  assert.equal(plain.roleName, "status");
  assert.equal(text(plain), "No sessions");
  assert.equal(plain.items.length, 1);
  const full = ui.emptyState(t, "none", "No runs yet", { mark: ui.icon("run", t.dim, 14), action: ui.button(t, "new", "New run", () => {}) });
  assert.equal(full.items.length, 3);
  assert.ok(find(full, "new"));
  const calm = ui.calmLine(t, "calm", "All clean");
  assert.equal(calm.roleName, "status");
  assert.equal(text(calm), "All clean");
});

test("a checkbox is Herdr's own: it holds its value, reports the next one and keeps the click from its row", () => {
  const cx = fakeCx(), seen = [];
  let stopped = 0;
  cx.stop_propagation = () => { stopped += 1; };
  const box = ui.checkBox(t, "viewed", false, (on) => seen.push(on), { label: "Viewed" });
  assert.equal(box.kind, "checkbox");
  assert.equal(box.isChecked, false);
  assert.equal(box.accessibleLabel, "Viewed");
  assert.equal(box.tabStop, true);
  assert.ok(box.hasFocusStyle && box.hovered && box.pressed, "it answers the pointer and the keyboard as a button does");
  click(box, cx);
  assert.deepEqual([seen, stopped], [[true], 1]);
  const on = ui.checkBox(t, "viewed", true, (next) => seen.push(next), { spoken: "Viewed: a.js" });
  assert.equal(on.accessibleLabel, "Viewed: a.js");
  click(on, cx);
  assert.deepEqual(seen, [true, false]);
});

test("a disabled checkbox takes no change and no Tab; a tooltip goes on a frame around it", () => {
  const off = ui.checkBox(t, "viewed", false, () => {}, { disabled: true });
  assert.equal(off.isDisabled, true);
  assert.equal(off.tabStop, false);
  assert.equal(off.handlers.on_change, undefined);
  const framed = ui.checkBox(t, "viewed", false, () => {}, { tip: "Viewed until the file changes" });
  assert.equal(framed.kind, "div");
  assert.equal(framed.tip, "Viewed until the file changes");
  assert.equal(find(framed, "viewed").kind, "checkbox");
  assert.equal(find(framed, "viewed").tip, null, "Herdr draws no tooltip for a checkbox");
});

const day = (back) => {
  const d = new Date();
  d.setDate(d.getDate() - back);
  return dayKey(d);
};
function usage(rows) {
  const view = new UsageDialog(), cx = fakeCx();
  view.init({}, cx);
  view.report = { updated: Date.now() / 1000, rows, sessions: [] };
  view.loaded = true;
  return { view, cx };
}
const tokens = (back, write, output = 0) => ({ day: day(back), account: "personal", surface: "terminal", project: "app", kind: "main", input: 0, write, read: 0, output });

test("the usage chart has a scale at the left, named days below and says its peak", () => {
  const { view, cx } = usage([tokens(0, 2000, 300), tokens(2, 4000, 100)]);
  const tree = view.render(cx);
  assert.equal(text(find(tree, "usage-scale")), "4k 2k 0");
  const axis = find(tree, "usage-day-axis").items.map(text), bars = find(tree, "usage-days").items;
  assert.equal(axis.length, bars.length, "a place under each bar");
  assert.equal(axis.filter(Boolean).length, 5, "both ends and three between are named");
  axis.forEach((words, i) => words && assert.ok(bars[i].accessibleLabel.includes(`, ${words} ·`), `${words} is under its own bar`));
  assert.match(text(find(tree, "usage-readout")), /^peak 4k · [A-Z][a-z]{2} \d{1,2}$/);
  assert.equal(find(tree, "usage-days").items.length, 7);
  assert.deepEqual([2, 0].map((back) => find(tree, `bar-${day(back)}`).box.h), [72, 36], "each bar ends on the line that names its value");
  assert.deepEqual(find(tree, `bar-${day(2)}`).motion.height, { duration: ui.MOTION.slow, easing: "ease-out" });
  view.close();
});

test("a surface's card is as tall as its three lines, read or still reading", () => {
  const { view, cx } = usage([{ ...tokens(0, 2000, 300), read: 4000 }]);
  // Lines of 18, 21 and 18 with 2 between, 10 of padding and a border.
  const needs = 18 + 21 + 18 + 2 * 2 + 2 * 10 + 2;
  assert.ok(find(view.render(cx), "usage-terminal").box.h >= needs);
  view.loaded = false;
  view.report = null;
  assert.ok(find(view.render(cx), "usage-loading-card-0").box.h >= needs);
  view.close();
});

test("with no new context in range, as with Codex alone, the chart names no scale and no peak", () => {
  const { view, cx } = usage([{ ...tokens(0, 0, 300), account: "codex", surface: "codex" }]);
  const tree = view.render(cx);
  assert.equal(text(find(tree, "usage-scale")).trim(), "0");
  assert.equal(text(find(tree, "usage-readout")), "none in this range");
  find(tree, `day-${day(0)}`).handlers.on_hover(true, cx);
  assert.match(text(find(view.render(cx), "usage-readout")), /0 new context · 300 output$/, "a day still says its output");
  view.close();
});

test("the day under the pointer is read out at once, and a late leave from the last bar does not clear the next", () => {
  const { view, cx } = usage([tokens(0, 2000, 300), tokens(2, 4000, 100)]);
  const bar = (back) => find(view.render(cx), `day-${day(back)}`);
  assert.equal(bar(0).tip, null, "no half-second tooltip to wait for");
  assert.match(bar(0).accessibleLabel, /2k new context · 300 output$/);
  bar(2).handlers.on_hover(true, cx);
  assert.match(text(find(view.render(cx), "usage-readout")), /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2} · 4k new context · 100 output$/);
  assert.equal(bar(2).fill, t.hover);
  bar(0).handlers.on_hover(true, cx);
  bar(2).handlers.on_hover(false, cx);
  assert.match(text(find(view.render(cx), "usage-readout")), /2k new context/);
  bar(0).handlers.on_hover(false, cx);
  assert.match(text(find(view.render(cx), "usage-readout")), /^peak/);
  view.close();
});

test("hovering the chart does not add the report up again; a new range or account does", () => {
  const { view, cx } = usage([tokens(0, 2000, 300)]);
  view.render(cx);
  const first = view.memo.summary;
  find(view.render(cx), `day-${day(0)}`).handlers.on_hover(true, cx);
  view.render(cx);
  assert.equal(view.memo.summary, first);
  view.key({ key: "3", modifiers: {} }, cx);
  view.render(cx);
  assert.notEqual(view.memo.summary, first);
  view.close();
});

test("a project's row says its share on hover", () => {
  const { view, cx } = usage([tokens(0, 3000, 300), { ...tokens(0, 1000, 50), project: "docs" }]);
  const tree = view.render(cx);
  assert.equal(find(tree, "pj-app").tip, "app · 3k new context (75%) · 300 output");
  assert.equal(find(tree, "pj-docs").tip, "docs · 1k new context (25%) · 50 output");
  view.close();
});

test("Tokens & Usage shows its own shape while the first report is read, and an empty state after", async () => {
  const view = new UsageDialog(), cx = fakeCx();
  view.init({}, cx);
  let tree = view.render(cx);
  assert.equal(find(tree, "usage-loading").roleName, "status");
  assert.equal(find(tree, "usage-loading").accessibleLabel, "Reading transcripts");
  assert.ok(walk(find(tree, "usage-loading")).filter((n) => n.pulse?.opacity).length > 20);
  assert.equal(find(tree, "usage-empty"), null);
  await flush();
  tree = view.render(cx);
  assert.equal(find(tree, "usage-loading"), null);
  assert.equal(text(find(tree, "usage-empty")), "No tokens yet (Claude, Codex, Antigravity)");
  view.report = { updated: 1, rows: [], sessions: [] };
  assert.equal(text(find(view.render(cx), "usage-empty")), "No tokens in this range");
  view.close();
});

test("the session finder stands rows in while it reads and says so when there are none", () => {
  fake.props = { overlay: "sessions", role: "sessions" };
  const view = new SessionFinder(), cx = fakeCx();
  view.init(fake.props, cx);
  view.all = null;
  let tree = view.render(cx);
  assert.equal(walk(find(tree, "sessions-list")).filter((n) => String(n.key).startsWith("sessions-loading-")).length, 4);
  assert.equal(find(tree, "sessions-empty"), null);
  view.all = [];
  tree = view.render(cx);
  assert.equal(find(tree, "sessions-loading-0"), null);
  assert.equal(text(find(tree, "sessions-empty")), "No sessions");
  view.close?.();
});
