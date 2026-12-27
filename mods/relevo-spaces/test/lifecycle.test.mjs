import "../../relevo/test/fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "../../relevo/test/fake/herdr.mjs";
import { fakeCx, flush } from "../../relevo/test/fake/ui.mjs";

const { default: Spaces } = await import("../main.js");

beforeEach(() => {
  resetFake();
  for (const k of ["opened", "closed", "touched"]) localStorage.removeItem(k);
});

test("Spaces.close() cancels 500ms timer, arm timer, and read spawns while preserving this.closed and this.gone Sets", async () => {
  fake.spaces = [{ id: "sp1", name: "app", folder: "/work/app", machine: null, active: true, tabs: [{ id: "tb1" }] }];
  fake.stored["space-folders"] = { "": { list: [{ id: "p", name: "P", match: "~" }], of: {} } };

  const view = new Spaces(), cx = fakeCx();
  view.init({}, cx);
  view.closed.add("sp1");
  view.gone.add('["","/work/missing"]');
  assert.ok(cx.timers.some((t) => t.ms === 500 && !t.once));

  view.close();
  assert.ok(view.closed instanceof Set && view.closed.has("sp1"), "this.closed folded-spaces Set untouched");
  assert.ok(view.gone instanceof Set && view.gone.has('["","/work/missing"]'), "this.gone Set untouched");
  assert.ok(cx.timers.every((t) => t.cancelled));
  assert.ok(cx.spawns.every((s) => s.cancelled || s.done));

  const notified = cx.notified;
  cx.fire(500);
  cx.fireAfter();
  await flush();
  assert.equal(cx.notified, notified);
});

test("Spaces.close() blurs folder-editor inputs before releasing them", () => {
  const view = new Spaces(), cx = fakeCx();
  view.init({}, cx);
  const events = [];
  for (const key of ["name", "path", "match"]) {
    view[key] = {
      blur() { events.push(`${key}.blur`); },
      release() { events.push(`${key}.release`); },
    };
  }
  view.close();
  assert.deepEqual(events, [
    "name.blur", "name.release",
    "path.blur", "path.release",
    "match.blur", "match.release",
  ]);
});
