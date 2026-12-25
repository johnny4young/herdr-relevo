// One menu, keys named where the pointer rests, and cards beside a row instead of a line of tooltip over it.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";

const ui = await import("../ui.js");
const { CheckoutMenu } = await import("../panelbar.js");
const { FileMenu } = await import("../../relevo-files/actions.js");
const { prFacts } = await import("../lib/lanes.js");
const t = new Proxy({}, { get: (_x, name) => (typeof name === "string" ? `#${name}` : undefined) });
const key = (name) => ({ key: name });

beforeEach(() => resetFake());

function openMenu(items) {
  const cx = fakeCx(), view = {};
  ui.menuFocus(view, cx);
  const draw = () => ui.menu(t, view, "m", items);
  return { cx, view, draw, press: (name) => draw().handlers.on_key_down(key(name), cx) };
}

test("a menu takes the keyboard as it opens, and asks again once for a popup that focuses late", () => {
  const cx = fakeCx(), view = {};
  let focused = 0;
  cx.focus_handle = () => ({ focus() { focused += 1; }, is_focused: () => true });
  ui.menuFocus(view, cx);
  assert.equal(focused, 1);
  cx.fireAfter(300);
  assert.equal(focused, 2);
  ui.menuFocus(view, cx);
  view.menuAt = "a";
  cx.fireAfter(300);
  assert.equal(focused, 3, "a menu the arrows already moved in keeps its focus where it is");
});

test("the arrows walk the rows that act, past separators, notes and disabled rows, and wrap", () => {
  const ran = [];
  const m = openMenu([
    { el: ui.menuTitle(t, "title", "Sort") },
    { id: "a", label: "First", run: () => ran.push("a") },
    "-",
    { id: "b", label: "Off", run: () => ran.push("b"), disabled: true },
    false,
    { id: "c", label: "Last", run: () => ran.push("c"), danger: true },
  ]);
  const lit = () => ["a", "b", "c"].filter((id) => find(m.draw(), id).fill === t.hover);
  assert.deepEqual(lit(), [], "nothing is lit until a key moves");
  m.press("down");
  assert.deepEqual(lit(), ["a"]);
  m.press("down");
  assert.deepEqual(lit(), ["c"]);
  m.press("down");
  assert.deepEqual(lit(), ["a"], "past the last row it starts again");
  m.press("up");
  assert.deepEqual(lit(), ["c"]);
  assert.equal(m.cx.notified, 4);
  assert.equal(find(m.draw(), "c").ink, t.blocked, "a row that destroys is red");
  assert.equal(find(m.draw(), "b").isDisabled, true);
  assert.deepEqual(ran, []);
});

test("a menu that sorts itself keeps the arrows on the same row, and Enter runs that row", () => {
  const ran = [];
  const items = ["a", "b"].map((id) => ({ id, label: id, run: () => ran.push(id) }));
  const m = openMenu(items);
  m.press("down");
  items.reverse();
  assert.equal(find(m.draw(), "a").fill, t.hover);
  m.view.menuHandle.is_focused = () => true;
  m.press("enter");
  assert.deepEqual(ran, ["a"]);
});

test("up from a fresh menu starts at its last row", () => {
  const m = openMenu([{ id: "a", label: "A", run() {} }, { id: "b", label: "B", run() {} }]);
  m.press("up");
  assert.equal(find(m.draw(), "b").fill, t.hover);
});

test("Enter runs the lit row while the menu holds the focus, and leaves a focused row its own Enter", () => {
  const ran = [];
  const m = openMenu([{ id: "a", label: "A", run: () => ran.push("a") }, { id: "b", label: "B", run: () => ran.push("b") }]);
  m.press("enter");
  assert.deepEqual(ran, [], "no row is lit yet");
  m.press("down");
  m.view.menuHandle.is_focused = () => false;
  m.press("enter");
  assert.deepEqual(ran, [], "the focus is on a row, whose button takes Enter");
  m.view.menuHandle.is_focused = () => true;
  m.press("enter");
  assert.deepEqual(ran, ["a"]);
});

test("held Enter runs a row once", () => {
  let ran = 0;
  const m = openMenu([{ id: "a", label: "A", run: () => { ran += 1; } }]);
  m.view.menuHandle.is_focused = () => true;
  m.press("down");
  m.press("enter");
  m.draw().handlers.on_key_down({ key: "enter", is_held: true }, m.cx);
  assert.equal(ran, 1);
});

test("Move to Trash runs once while its first run is pending", async () => {
  fake.props = { root: "/work", path: "a.txt", dir: false, local: true, overlay: "o" };
  const menu = new FileMenu(), cx = fakeCx();
  menu.init({}, cx);
  const row = find(menu.render(), "fm-trash");
  row.handlers.on_click({}, cx);
  row.handlers.on_click({}, cx);
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(fake.execs.filter((line) => line.includes("trash")).length, 1);
  assert.deepEqual(fake.notices.map((n) => n.title), ["Moved to Trash"]);
});

test("a long checkouts list scrolls to the row the arrows are on, also when it sorts itself", () => {
  fake.props = { top: "/w/0", list: Array.from({ length: 15 }, (_x, i) => ({ path: `/w/${i}`, branch: `b${i}` })), overlay: "o" };
  const menu = new CheckoutMenu(), cx = fakeCx();
  menu.init({}, cx);
  const press = (name) => { menu.render().handlers.on_key_down(key(name), cx); menu.render(); };
  const { shown } = find(menu.render(), "co-list").scroll;
  press("up");
  assert.deepEqual(shown, [], "New worktree sits under the list, always in view");
  press("up");
  menu.render();
  assert.deepEqual(shown, [14], "one request per move, so the wheel is left alone");
  menu.rows.reverse();
  menu.render();
  assert.deepEqual(shown, [14, 0]);
});

test("a menu drawn for a view with no handle still draws, without keys", () => {
  const root = ui.menu(t, {}, "m", [{ id: "a", label: "A", run() {} }]);
  assert.equal(root.handlers.on_key_down, undefined);
  assert.ok(find(root, "a"));
});

test("a row shows its key as a cap at the far edge and says it", () => {
  const row = ui.menuItem(t, "new", "New worktree", () => {}, { keys: "⌘⌥W", note: "here" });
  assert.equal(text(row), "New worktree here ⌘⌥W");
  assert.equal(row.accessibleLabel, "New worktree, ⌘⌥W. here");
  assert.equal(text(ui.menuItem(t, "plain", "Rename", () => {})), "Rename");
});

test("a keyed action names its key in its tooltip, once", () => {
  assert.equal(ui.tipKey("Snooze", "h"), "Snooze · h");
  assert.equal(ui.tipKey("Snooze · h", "h"), "Snooze · h");
  assert.equal(ui.tipKey("Snooze", null), "Snooze");
  assert.equal(ui.tipKey(null, "h"), null);
  assert.equal(ui.actionButton(t, { id: "a", key: "r", label: "Review", run() {}, tip: "Line by line" }).tip, "Line by line · r");
  assert.equal(ui.actionButton(t, { id: "b", key: "o", label: "Agent", run() {} }).tip, "Agent · o", "a keyed action with no tip gets one");
  assert.equal(ui.actionButton(t, { id: "c", label: "Agent", run() {} }).tip, null);
});

test("a hover card keeps its trigger on screen and its lines aside, on the side it was asked for", () => {
  const trigger = ui.button(t, "trigger", "Open", () => {});
  const card = ui.hoverCard(t, "hc", trigger, [ui.cardTitle("Fix the parser"), null, ui.cardFact(t, "Author", "ana")], { side: "left" });
  assert.equal(card.kind, "hovercard");
  assert.equal(find(card, "trigger"), trigger);
  assert.equal(card.side, "right_center", "left of the trigger pins the card's right edge to it");
  assert.equal(text(card.card), "Fix the parser Author ana");
  assert.equal(card.card.box.w, 280);
  assert.equal(ui.hoverCard(t, "hc2", trigger, []).card, null, "with nothing to say there is no card");
  assert.equal(ui.hoverCard(t, "hc3", trigger, [ui.cardTitle("x")]).side, "left_center");
});

test("in a list, a card is built for the row the pointer rested on, and a sweep builds none", () => {
  const cx = fakeCx(), view = {};
  let built = 0;
  const lines = () => { built += 1; return [ui.cardTitle("row")]; };
  const draw = (id) => ui.restingCard(view, id, lines);
  assert.deepEqual(draw("a").lines, []);
  draw("a").onHover(true, cx);
  draw("b").onHover(true, cx);
  cx.fireAfter(250);
  assert.equal(view.cardFor, "b", "the row left before its rest ended never asks");
  assert.equal(cx.notified, 1);
  assert.equal(draw("b").lines.length, 1);
  assert.deepEqual(draw("a").lines, []);
  assert.equal(built, 1);
  draw("b").onHover(true, cx);
  assert.equal(cx.timers.filter((timer) => !timer.is_done()).length, 0, "the row that has its card does not ask again");
});

test("a row left after the next one is entered does not cancel that one's card", () => {
  const cx = fakeCx(), view = {};
  const hover = (id, on) => ui.restingCard(view, id, () => []).onHover(on, cx);
  hover("a", true);
  hover("b", true);
  hover("a", false);
  cx.fireAfter(250);
  assert.equal(view.cardFor, "b");
  hover("c", true);
  hover("c", false);
  cx.fireAfter(250);
  assert.equal(view.cardFor, "b", "a row left before its rest ended opens nothing");
});

test("a row with a card hands its header to the card and drops the tooltip", () => {
  const cx = fakeCx(), view = {};
  const plain = ui.row(t, "r1", { title: "api #12", tip: "Fix the parser" });
  assert.equal(plain.tip, "Fix the parser");
  assert.equal(find(plain, "r1-hover"), null);
  const carded = ui.row(t, "r2", { title: "api #12", tip: "Fix the parser", card: ui.restingCard(view, "r2", () => [ui.cardTitle("Fix the parser")]) });
  assert.equal(carded.tip, null);
  const hover = find(carded, "r2-hover");
  assert.equal(hover.side, "right_center");
  assert.equal(hover.card, null);
  find(hover, "r2-head").handlers.on_hover(true, cx);
  cx.fireAfter(250);
  const rested = ui.row(t, "r2", { title: "api #12", card: ui.restingCard(view, "r2", () => [ui.cardTitle("Fix the parser")]) });
  assert.equal(text(find(rested, "r2-hover").card), "Fix the parser");
});

test("a PR's card lists what it has and leaves out what it does not", () => {
  assert.deepEqual(prFacts({ author: { login: "ana" }, headRefName: "fix/parser", baseRefName: "main", ci: "FAILURE", reviewDecision: "APPROVED", additions: 12, deletions: 3, changedFiles: 1 }), [
    ["Author", "ana"], ["Branch", "fix/parser → main"], ["Checks", "CI failing"], ["Review", "approved"], ["Changes", "+12 −3 in 1 file"],
  ]);
  assert.deepEqual(prFacts({ headRefName: "wip", isDraft: true, additions: 4 }), [["Branch", "wip"], ["Review", "draft"], ["Changes", "+4 −0"]]);
  assert.deepEqual(prFacts({}), []);
});

function sources() {
  const out = [];
  for (const mod of readdirSync(new URL("../../", import.meta.url))) {
    for (const dir of ["", "lib/"]) {
      let names = [];
      try { names = readdirSync(new URL(`../../${mod}/${dir}`, import.meta.url)); } catch { continue; }
      for (const name of names.filter((n) => n.endsWith(".js"))) {
        const url = new URL(`../../${mod}/${dir}${name}`, import.meta.url);
        if (!lstatSync(url).isSymbolicLink()) out.push([`${mod}/${dir}${name}`, readFileSync(url, "utf8")]);
      }
    }
  }
  return out;
}

test("a tooltip names a key after a dot, never in brackets, and a popup menu is built from the one menu", () => {
  const files = sources();
  assert.ok(files.length > 40);
  for (const [name, body] of files) {
    for (const call of body.match(/(\.tooltip\(|\btip: )[^\n]{0,160}/g) ?? []) {
      assert.doesNotMatch(call, /\((⌘|⌥|⌃|Ctrl|Cmd)[^)]{0,6}\)/, `${name}: ${call}`);
    }
    // A popup that only lists actions goes through menu() or menuNav(), which give it the arrows.
    if (/surface\(t, "[\w-]+", "menu"\)/.test(body) && name !== "relevo/lib/controls.js") {
      assert.match(body, /menuNav\(|this\.key\(e, cx\)/, `${name}: a menu surface with no keys of its own`);
    }
  }
});
