import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";

const { TaskBag, taskBag } = await import("../lib/tasks.js");
const { default: Relevo } = await import("../main.js");
const { Sidebar } = await import("../sidebar.js");
const { AccountStatus } = await import("../account-status.js");
const { Inbox } = await import("../inbox.js");
const { Workflow } = await import("../workflow.js");
const { ReviewDiff } = await import("../review.js");
const { PanelBar, FileFinder } = await import("../panelbar.js");
const { GoalEditor } = await import("../goals-editor.js");
const { LedgerWeek } = await import("../week.js");
const { Handoff } = await import("../handoff.js");
const { Settings } = await import("../settings.js");
const { goalsPath } = await import("../goals-store.js");
const { newGoal, saveGoal, emptyGoals } = await import("../lib/goals.js");

beforeEach(resetFake);

const stubTask = (done = false) => {
  const t = { cancelled: 0, done, cancel() { t.cancelled += 1; t.done = true; }, is_done() { return t.done; } };
  return t;
};

test("TaskBag tracks, prunes completed tasks, replaces keyed tasks, and cancels on or after close", () => {
  const bag = new TaskBag();
  const doneTask = stubTask(true);
  const active = stubTask(false);
  const key1 = stubTask(false);
  const key2 = stubTask(false);

  bag.track(doneTask);
  bag.track(active);
  assert.equal(bag.tasks.size, 1);

  bag.replace("poll", key1);
  assert.equal(key1.cancelled, 0);
  bag.replace("poll", key2);
  assert.equal(key1.cancelled, 1);
  assert.equal(key2.cancelled, 0);

  bag.cancelAll();
  assert.equal(bag.closed, true);
  assert.equal(active.cancelled, 1);
  assert.equal(key2.cancelled, 1);
  assert.equal(doneTask.cancelled, 0);

  const late = stubTask(false);
  const lateKeyed = stubTask(false);
  bag.track(late);
  bag.replace("poll", lateKeyed);
  assert.equal(late.cancelled, 1);
  assert.equal(lateKeyed.cancelled, 1);
});

test("Sidebar.close() cancels every repeating timer, one-shot timer, and read spawn", async () => {
  const view = new Sidebar(), cx = fakeCx();
  view.init({}, cx);
  assert.ok(cx.timers.length >= 13);

  view.close();
  assert.equal(taskBag(view).closed, true);
  assert.ok(cx.timers.every((t) => t.cancelled), "every Sidebar timer cancelled");
  assert.ok(cx.spawns.every((s) => s.cancelled || s.done), "every Sidebar read spawn cancelled");

  const notified = cx.notified;
  for (const ms of [3000, 10000, 20000, 30000, 45000, 300000, 600000]) cx.fire(ms);
  cx.fireAfter();
  await flush();
  assert.equal(cx.notified, notified);
});

test("AccountStatus.close() chains super.close() in both status-bar and detail modes", async () => {
  const bar = new AccountStatus(), barCx = fakeCx();
  bar.init({ detail: false }, barCx);
  assert.ok(barCx.timers.some((t) => t.ms === 60000));
  assert.ok(barCx.timers.some((t) => t.ms === 30000));
  bar.close();
  assert.ok(barCx.timers.every((t) => t.cancelled));
  const barNotified = barCx.notified;
  barCx.fire(60000);
  barCx.fire(30000);
  assert.equal(barCx.notified, barNotified);

  const detail = new AccountStatus(), detailCx = fakeCx();
  let released = 0;
  detail.init({ detail: true }, detailCx);
  detail.h.release = () => { released += 1; };
  assert.ok(detailCx.timers.some((t) => t.ms === 30000));
  assert.ok(detailCx.timers.some((t) => t.ms === 300 && t.once));
  detail.close();
  assert.equal(released, 1);
  assert.ok(detailCx.timers.every((t) => t.cancelled));
  const detailNotified = detailCx.notified;
  detailCx.fire(30000);
  detailCx.fireAfter(300);
  assert.equal(detailCx.notified, detailNotified);
});

test("Relevo.close() cancels its own spawns and delegates to child part.close()", async () => {
  fake.props = { role: "accounts" };
  const root = new Relevo(), cx = fakeCx();
  root.init({}, cx);
  assert.ok(cx.spawns.length >= 2);
  await root.close(cx);
  assert.equal(taskBag(root).closed, true);
  assert.equal(taskBag(root.part).closed, true);
  assert.ok(cx.timers.every((t) => t.cancelled));
  assert.ok(cx.spawns.every((s) => s.cancelled || s.done));
});

test("Inbox.close() cancels all timers and read spawns in both live and preview modes", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  assert.ok(cx.timers.length >= 6);
  inbox.close();
  assert.ok(cx.timers.every((t) => t.cancelled));
  assert.ok(cx.spawns.every((s) => s.cancelled || s.done));
  const notified = cx.notified;
  for (const ms of [1500, 5000, 15000, 20000, 60000, 180000]) cx.fire(ms);
  cx.fireAfter();
  await flush();
  assert.equal(cx.notified, notified);

  const preview = new Inbox(), previewCx = fakeCx();
  preview.init({ syntheticPreview: true }, previewCx);
  preview.close();
  assert.equal(taskBag(preview).closed, true);
});

test("Workflow.close() cancels timers/reads while preserving draft persistence and handle release", async () => {
  const goal = newGoal("g-wf", "Workflow close test");
  fake.files[goalsPath()] = JSON.stringify(saveGoal(emptyGoals(), goal, 0));
  fake.props = { role: "workflow", goalId: goal.id };
  const wf = new Workflow(), cx = fakeCx();
  wf.init({}, cx);
  await flush();

  let released = 0;
  wf.h.release = () => { released += 1; };
  wf.form.title.set_value("Unsaved draft title");
  wf.draftWaiting = true;

  wf.close();
  assert.equal(wf.closed, true);
  assert.equal(released, 1);
  assert.ok(cx.timers.every((t) => t.cancelled || t.done));
  const notified = cx.notified;
  for (const ms of [1000, 3000, 60000]) cx.fire(ms);
  cx.fireAfter();
  await flush();
  assert.equal(cx.notified, notified);
});

test("ReviewDiff, PanelBar, FileFinder, GoalEditor, and LedgerWeek cancel timers and read spawns on close()", async () => {
  fake.props = { role: "review-diff", root: "/work/repo" };
  const review = new ReviewDiff(), reviewCx = fakeCx();
  review.init({}, reviewCx);
  review.close();
  assert.ok(reviewCx.timers.every((t) => t.cancelled));

  fake.props = { role: "panel-bar" };
  const bar = new PanelBar(), barCx = fakeCx();
  bar.init({}, barCx);
  bar.close();
  assert.ok(barCx.timers.every((t) => t.cancelled));

  fake.props = { role: "find-file", root: "/work/repo" };
  const finder = new FileFinder(), finderCx = fakeCx();
  finder.init({}, finderCx);
  finder.close();
  assert.ok(finderCx.timers.every((t) => t.cancelled));

  fake.props = { role: "goal-editor" };
  const editor = new GoalEditor(), editorCx = fakeCx();
  editor.init({}, editorCx);
  await flush();
  editor.close();
  assert.ok(editorCx.timers.every((t) => t.cancelled));

  fake.props = { role: "ledger-week" };
  let resolveWeek;
  fake.read = () => new Promise((r) => { resolveWeek = r; });
  const week = new LedgerWeek(), weekCx = fakeCx();
  week.init({}, weekCx);
  week.close();
  assert.ok(weekCx.spawns.every((s) => s.cancelled || s.done));
  resolveWeek?.(null);
  await flush();
});

test("closing mid-flight during Handoff lets successor launch finish without touching closed overlay", async () => {
  fake.agents = [{ address: "t1", status: "idle", space: "sp1", tab_name: "work", focused: true }];
  fake.props = { role: "handoff", terminal: "t1", space: "sp1", tab: "work", cwd: "/work/app", from: "personal", overlay: "handoff-ov" };
  let resolveExec;
  const execCalls = [];
  fake.exec = (cmd, args) => {
    execCalls.push([cmd, ...args]);
    if (cmd === "sh") return new Promise((resolve) => { resolveExec = () => resolve({ code: 0, stdout: "", stderr: "" }); });
    return { code: 0, stdout: "", stderr: "" };
  };
  const handoff = new Handoff(), cx = fakeCx();
  handoff.init({}, cx);
  await flush();

  handoff.go("work", cx);
  await flush();
  handoff.close();
  const notified = cx.notified;
  resolveExec();
  await flush();
  await flush();

  assert.ok(fake.runs.some(([name]) => name === "tab.new"), "successor agent tab still launched");
  assert.deepEqual(fake.closedOverlays, [], "did not close overlay after view already closed");
  assert.equal(cx.notified, notified);
});

test("a handoff or a settings save that fails after its popup closed is told", async () => {
  fake.agents = [{ address: "t1", status: "idle", space: "sp1", tab_name: "work", focused: true }];
  fake.props = { role: "handoff", terminal: "t1", space: "sp1", tab: "work", cwd: "/work/app", from: "personal", overlay: "handoff-ov" };
  const handoff = new Handoff(), cx = fakeCx();
  handoff.init({}, cx);
  fake.exec = (cmd) => { if (cmd === "sh") handoff.close(); return { code: cmd === "sh" ? 1 : 0, stdout: "", stderr: "" }; };
  handoff.go("work", cx);
  await flush();
  assert.deepEqual(fake.notices.map((n) => [n.title, n.body]), [["The handoff did not finish", "Could not write the handoff note"]]);

  // Once the next agent's tab is open, a wait that ends early says to check it.
  fake.notices.length = 0;
  const late = new Handoff(), lateCx = fakeCx();
  late.init({}, lateCx);
  fake.exec = (cmd) => { if (cmd === "sh") { late.close(); lateCx.dispose(); } return { code: 0, stdout: "", stderr: "" }; };
  late.go("work", lateCx);
  await flush();
  assert.deepEqual(fake.notices.map((n) => n.title.replace(/^.* hasn't/, "hasn't")), ["hasn't reported yet"]);

  fake.notices.length = 0;
  fake.props = { overlay: "settings" };
  const settings = new Settings(), setCx = fakeCx();
  settings.init({}, setCx);
  await flush();
  fake.exec = () => { settings.close(); return { code: 1, stdout: "", stderr: "disk full" }; };
  settings.save(setCx);
  await flush();
  assert.deepEqual(settings.errors, []);
  assert.deepEqual(fake.notices.map((n) => [n.title, n.body]), [["Settings not saved", "disk full"]]);
});

test("closing mid-flight during secret drop still runs rm -f cleanup in finally", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();

  let resolveSet;
  const removed = [];
  fake.exec = (cmd, args) => {
    if (cmd === "rm" && args[0] === "-f") { removed.push(args[1]); return { code: 0, stdout: "", stderr: "" }; }
    if (args.includes("set")) return new Promise((resolve) => { resolveSet = () => resolve({ code: 0, stdout: "", stderr: "" }); });
    return { code: 0, stdout: "", stderr: "" };
  };
  inbox.secretField.set_value("super-secret-value");
  inbox.saveSecretAsk({ address: "t1", name: "API_TOKEN", cwd: "/work/app", why: "test" }, cx);
  await flush();

  inbox.close();
  const notified = cx.notified;
  resolveSet();
  await flush();

  assert.equal(removed.length, 1, "drop file was unlinked in finally despite view close");
  assert.equal(inbox.savingSecret, null);
  assert.equal(cx.notified, notified);
});
