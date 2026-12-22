import "../../relevo/test/fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "../../relevo/test/fake/herdr.mjs";
import { fakeCx, find } from "../../relevo/test/fake/ui.mjs";

const { default: Agents } = await import("../main.js");

beforeEach(() => {
  resetFake();
  for (const k of ["changed", "pins"]) localStorage.removeItem(k);
});

test("Agents.close() cancels the 30s refresh timer and hover settle timer", () => {
  fake.agents = [{ address: "t1", status: "working", space: "sp1", space_name: "app", pane: "p1", tab: "tb1", seq: 1 }];
  fake.panes = [{ pane: "p1", tab: "tb1", cwd: "/work/app", terminal: "t1" }];
  fake.spaces = [{ id: "sp1", name: "app", tabs: [{ id: "tb1", name: "app" }] }];

  const view = new Agents(), cx = fakeCx();
  view.init({}, cx);
  const tree = view.render(cx);
  const row = find(tree, "ag-t1");
  row.handlers.on_hover(true, cx);
  row.handlers.on_hover(false, cx);

  assert.ok(cx.timers.some((t) => t.ms === 30000 && !t.once));
  assert.ok(cx.timers.some((t) => t.once));

  view.close();
  assert.ok(cx.timers.every((t) => t.cancelled), "all timers cancelled on close");
  const notified = cx.notified;
  cx.fire(30000);
  cx.fireAfter();
  assert.equal(cx.notified, notified);
});
