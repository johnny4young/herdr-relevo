import "../../relevo/test/fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "../../relevo/test/fake/herdr.mjs";
import { fakeCx, flush } from "../../relevo/test/fake/ui.mjs";

const { Files } = await import("../main.js");
const { FileEditor } = await import("../editor.js");

beforeEach(resetFake);

test("Files.close() cancels 2s timer and read spawns", async () => {
  fake.spaces = [{ id: "sp1", active: true, folder: "/work/app" }];
  const files = new Files(), cx = fakeCx();
  files.init({}, cx);
  assert.ok(cx.timers.some((t) => t.ms === 2000 && !t.once));

  files.close();
  assert.ok(cx.timers.every((t) => t.cancelled));
  assert.ok(cx.spawns.every((s) => s.cancelled || s.done));
  const notified = cx.notified;
  cx.fire(2000);
  await flush();
  assert.equal(cx.notified, notified);
});

test("FileEditor.close() cancels flash timer while letting an in-flight save finish silently", async () => {
  const path = "/work/app/notes.txt";
  fake.files[path] = "before";
  const editor = new FileEditor(path, true), cx = fakeCx();
  await editor.load(cx);
  editor.edit(cx);
  editor.flash("Saved", cx);
  assert.ok(cx.timers.some((t) => t.ms === 1500 && t.once));

  let resolveWrite;
  const writes = [];
  fake.write = async (p, body) => {
    await new Promise((resolve) => { resolveWrite = resolve; });
    writes.push([p, body]);
    fake.files[p] = body;
  };
  editor.state.type("after", cx);
  editor.key({ key: "s", modifiers: { platform: true, shift: false } }, cx);
  await flush();

  editor.close();
  assert.ok(cx.timers.every((t) => t.cancelled), "flash timer cancelled on close");
  const notified = cx.notified;
  cx.fireAfter(1500);
  resolveWrite();
  await flush();

  assert.deepEqual(writes, [[path, "after"]], "in-flight save completed after close");
  assert.equal(cx.notified, notified, "closed editor did not notify after save");
});
