// What moves and what answers the pointer: one timing, one pressed state, and motion only where a value has a start.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush } from "./fake/ui.mjs";

const ui = await import("../ui.js");
const { Inbox } = await import("../inbox.js");
const { PrViews } = await import("../inbox-prs.js");
const { TreeViews } = await import("../inbox-trees.js");
const t = new Proxy({}, { get: (_x, name) => (typeof name === "string" ? `#${name}` : undefined) });
const EASED = { duration: ui.MOTION.slow, easing: "ease-out" };

beforeEach(() => {
  resetFake();
  fake.exec = (cmd) => (cmd === "gh"
    ? { stdout: JSON.stringify({ data: { viewer: { login: "me", merged: { nodes: [] }, pullRequests: { nodes: [] } }, search: { nodes: [] } } }) }
    : null);
});

test("every kind of button answers a press, and a filled one keeps its color", () => {
  for (const kind of ["outline", "ghost", "danger"]) {
    const b = ui.button(t, `b-${kind}`, "Go", () => {}, { kind });
    assert.equal(b.hovered.fill, t.hover, kind);
    assert.equal(b.pressed.fill, t.selected, kind);
  }
  for (const kind of ["solid", "go", "accent"]) {
    const b = ui.button(t, `b-${kind}`, "Go", () => {}, { kind });
    assert.equal(b.pressed.fill, null, kind);
    assert.ok(b.pressed.alpha < b.hovered.alpha && b.hovered.alpha < 1, kind);
  }
  const off = ui.button(t, "b-off", "Go", () => {}, { disabled: true });
  assert.equal(off.pressed, null);
  assert.equal(off.hovered, null);
});

test("a menu row and a row you can select show the pointer; the selected row stays as it is", () => {
  const item = ui.menuItem(t, "m", "Rename", () => {});
  assert.equal(item.hovered.fill, t.hover);
  assert.equal(item.pressed.fill, t.selected);
  assert.equal(ui.menuItem(t, "m-off", "Rename", () => {}, { disabled: true }).pressed, null);
  const open = ui.row(t, "r", { title: "PR 1", onSelect: () => {} });
  assert.equal(open.hovered.fill, t.hover);
  assert.equal(open.pressed.fill, t.selected);
  assert.equal(ui.row(t, "r-on", { title: "PR 1", onSelect: () => {}, selected: true }).hovered, null);
  assert.equal(ui.row(t, "r-still", { title: "PR 1" }).hovered, null);
});

test("each half of a split button lights apart from the row it sits on", () => {
  const view = Object.assign(new PrViews(), { clones: {}, quotas: {} });
  const pr = { url: "https://github.com/acme/app/pull/1", repo: "acme/app" };
  const under = ui.row(t, "r", { title: "PR 1", onSelect: () => {} });
  for (const [split, ids] of [[view.skillButton(t, pr, "fix", false), ["run-fix-", "pick-fix-"]], [view.deepButton(t, pr), ["deep-run-", "deep-pick-"]]]) {
    for (const id of ids) {
      const half = find(split, `${id}${pr.url}`);
      assert.notEqual(half.hovered.fill, under.hovered.fill, id);
      assert.notEqual(half.pressed.fill, under.pressed.fill, id);
    }
  }
});

test("an unfilled button in a row tints see-through, red when it destroys", () => {
  for (const [kind, ink] of [["outline", t.accent], ["ghost", t.accent], ["danger", t.blocked]]) {
    const b = ui.button(t, "b", "Go", () => {}, { kind, inRow: true });
    assert.deepEqual([b.hovered.fill, b.pressed.fill], [`${ink}1f`, `${ink}33`], kind);
  }
  assert.equal(ui.button(t, "b", "Go", () => {}, { kind: "go", inRow: true }).hovered.fill, null);
  assert.equal(ui.button(t, "b", "Go", () => {}).hovered.fill, t.hover);
});

test("the buttons a row draws are tinted as in a row, a pending confirm included", () => {
  const inside = (node) => assert.notEqual(node.hovered.fill, t.hover, node.key);
  const trees = Object.assign(new TreeViews(), { deleteAsk: { path: "/w", text: "Delete it?" } });
  for (const id of ["wt-delete-go-/w", "wt-cancel-/w"]) inside(find(trees.actionsLine(t, { path: "/w" }, {}), id));
  inside(trees.openButton(t, { path: "/w" }));
  inside(find(Inbox.prototype.item.call({ selected: () => false }, t, "i", { turn: "me", title: "T", main: { id: "go", label: "Go" } }), "go"));
});

test("a selected row's extra lines fade in from a container that was already there", () => {
  const shut = find(ui.row(t, "r", { title: "PR 1", onSelect: () => {} }), "r-below");
  assert.equal(shut.alpha, 0);
  assert.deepEqual(shut.items, []);
  const open = find(ui.row(t, "r", { title: "PR 1", onSelect: () => {}, selected: true, below: ["checks"] }), "r-below");
  assert.equal(open.alpha, 1);
  assert.deepEqual(open.items, ["checks"]);
  assert.deepEqual(open.motion.opacity, { duration: ui.MOTION.base, easing: "ease-out" });
  assert.equal(find(ui.row(t, "r-still", { title: "PR 1" }), "r-still-below"), null);
});

test("a fold builds its rows only while open", () => {
  let built = 0;
  const rows = () => { built += 1; return ["a", null, "b"]; };
  const shut = ui.foldBody({ expanded: {} }, "old", rows);
  assert.equal(built, 0);
  assert.equal(shut.key, "fold-old");
  assert.equal(shut.alpha, 0);
  const open = ui.foldBody({ expanded: { old: true } }, "old", rows);
  assert.deepEqual(open.items, ["a", "b"]);
  assert.equal(open.alpha, 1);
});

test("a quota bar slides to a new reading only when it has an id", () => {
  const bar = ui.band(t, 100, 40, 0.5, { id: "q" });
  assert.equal(find(bar, "q-fill").box.w, 40);
  assert.deepEqual(find(bar, "q-fill").motion, { width: EASED });
  assert.equal(find(bar, "q-tick").box.left, 50);
  assert.deepEqual(find(bar, "q-tick").motion, { left: EASED });
  const still = ui.band(t, 100, 40, 0.5);
  assert.ok(still.items.every((part) => part.motion === null));
});

test("Reviews' underline slides between its tabs once both are measured", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  let tree = inbox.render(cx);
  assert.equal(find(tree, "view-underline"), null);
  const own = find(tree, "view-now").stroke;
  find(tree, "view-now-box").handlers.on_size_change({ width: 61.6 }, cx);
  assert.equal(find(inbox.render(cx), "view-underline"), null, "one tab measured is not enough");
  find(tree, "view-maintenance-box").handlers.on_size_change({ width: 118 }, cx);
  tree = inbox.render(cx);
  const line = find(tree, "view-underline");
  assert.deepEqual([line.box.left, line.box.w], [0, 62]);
  assert.deepEqual(line.motion, { left: EASED, width: EASED });
  assert.notEqual(find(tree, "view-now").stroke, own, "the tab no longer draws its own underline");
  inbox.setReviewView("maintenance", cx);
  const moved = find(inbox.render(cx), "view-underline");
  assert.deepEqual([moved.box.left, moved.box.w], [68, 118]);
});

// Sources of the five mods, without the files one mod links from another.
function sources() {
  const out = [];
  for (const mod of readdirSync(new URL("../../", import.meta.url)).filter((name) => name.startsWith("relevo"))) {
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

test("every transition takes its timing from ease(), and every background hover has a pressed state", () => {
  const files = sources();
  assert.ok(files.length > 40);
  for (const [name, body] of files) {
    for (const call of body.match(/\.transition\([^\n]{0,60}/g) ?? []) {
      assert.match(call, /^\.transition\(("(opacity|width|height|left|top)"|property), ease\(/, `${name}: ${call}`);
    }
    for (const call of body.match(/\.hover\(\(?\w+\)? => \w+\.bg\([^\n]{0,120}/g) ?? []) {
      assert.match(call, /\)\.active\(/, `${name}: ${call}`);
    }
  }
});
