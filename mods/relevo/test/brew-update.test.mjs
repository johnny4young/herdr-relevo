// After `brew upgrade`: when Relevo installs the version Homebrew left, when it waits, and what it says.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";
import { emptyGoals, newGoal, saveGoal } from "../lib/goals.js";
import { INSTALL_SCRIPT, RECORD_FILE, parseRecord } from "../lib/brew-update.js";

const { inUse, watchInUse } = await import("../lib/in-use.js");
const { updateFromBrew, updateWaitsFor } = await import("../brew-update.js");
const { TRAINS_FILE } = await import("../lib/land-train.js");
const { COPYING } = await import("../desktop-copy.js");
const { LANDING } = await import("../inbox-land.js");
const { DESKTOP } = await import("../desktop.js");
const { createWorkflowDrafts } = await import("../workflow-drafts.js");
const { Settings } = await import("../settings.js");
const { ReviewDiff } = await import("../review.js");
const { Inbox } = await import("../inbox.js");
const { Workflow } = await import("../workflow.js");
const { default: Relevo } = await import("../main.js");
const HOME = "/home/test/.config/herdr-app", RECORD = `${HOME}/${RECORD_FILE}`, BIN = "/opt/homebrew/opt/relevo/bin/relevo";
const installs = () => calls(/bin\/relevo /);
const manifest = (version, more = {}) => { fake.files[`${HOME}/relevo-install/installed.json`] = JSON.stringify({ version, homebrew: "/opt/homebrew", ...more, files: {} }); };
const homebrew = (version) => { fake.files["/opt/homebrew/opt/relevo/libexec/VERSION"] = `${version}\n`; };
let base;

beforeEach(() => {
  resetFake();
  base = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-brew-"));
  manifest("0.33.0");
  homebrew("0.34.0");
  fake.overlaysOpen = [];
  // The install as it ends: its record, and the new version when it worked.
  fake.result = ["0.34.0 0", "Installed Relevo 0.34.0"];
  fake.exec = (cmd, args) => {
    if (cmd === "herdr-app") return { stdout: JSON.stringify({ overlays: fake.overlaysOpen }) };
    if (args[1] !== INSTALL_SCRIPT) return null;
    fake.files[RECORD] = `${fake.result.join("\n")}\n`;
    if (fake.result[0].endsWith(" 0")) manifest("0.34.0");
    return null;
  };
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

test("a version newer than the mods is installed once, and told once", async () => {
  await updateFromBrew();
  assert.equal(installs().length, 1);
  assert.ok(installs()[0].endsWith(`${BIN} ${HOME} 0.34.0`));
  assert.deepEqual(fake.notices.map((n) => n.title), ["Relevo updated to 0.34.0"]);
  await updateFromBrew();
  assert.equal(installs().length, 1);
  assert.equal(fake.notices.length, 1);
});

test("the copy that loads after the reload tells it, with the files of yours that stayed", async () => {
  manifest("0.34.0");
  fake.files[RECORD] = "0.34.0 0\nkeep   mods/relevo/panel.svg (yours; the new one is beside it as .new)\nInstalled Relevo 0.34.0\n";
  await Promise.all([updateFromBrew(), updateFromBrew()]);
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].body, /You changed 1 of its files/);
});

test("the same or an older version, an install Homebrew did not make and none at all are left alone", async () => {
  for (const set of [() => homebrew("0.33.0"), () => homebrew("0.32.0"), () => manifest("0.33.0", { homebrew: undefined }), () => { delete fake.files[`${HOME}/relevo-install/installed.json`]; }]) {
    manifest("0.33.0"); homebrew("0.34.0");
    set();
    await updateFromBrew();
  }
  assert.equal(installs().length, 0);
});

test("it waits for a dialog, a run, unsaved work and a state it can't read, then goes on", async () => {
  const state = (doc) => { fake.files[`${HOME}/relevo-workflow/state.rev`] = "1"; fake.files[`${HOME}/relevo-workflow/state.json`] = doc; };
  const run = (enabled, last) => JSON.stringify({ engine: { enabled }, tasks: [{ state: last, attempts: [{ state: last }] }] });
  for (const mod of ["relevo", "relevo-files"]) {
    fake.overlaysOpen = ["toast", mod];
    await updateFromBrew();
  }
  fake.overlaysOpen = ["toast", "menu"];
  state(run(true, "running"));
  await updateFromBrew();
  state("{ broken");
  await updateFromBrew();
  state(run(true, "accepted"));
  fake.stored["relevo.in-use"] = { x: Date.now() };
  await updateFromBrew();
  assert.equal(installs().length, 0);
  fake.stored["relevo.in-use"] = { x: Date.now() - 200000 };
  await updateFromBrew();
  assert.equal(installs().length, 1, "a mark its view stopped renewing does not count");
});

test("a failed install says why and is not tried again by itself; Settings retries it", async () => {
  fake.result = ["0.34.0 1", "relevo: Relevo needs Node.js 26.15.1"];
  await updateFromBrew();
  await updateFromBrew();
  assert.equal(installs().length, 1);
  assert.equal(fake.notices.length, 1);
  assert.equal(fake.notices[0].body, "Relevo needs Node.js 26.15.1");

  const s = new Settings(), cx = fakeCx();
  s.init({}, cx);
  await flush();
  assert.match(text(find(s.render(), "settings-brew-text")), /^0\.34\.0 could not be installed: Relevo needs Node\.js/);
  const retry = find(s.render(), "settings-brew-install");
  assert.equal(text(retry), "Retry");
  fake.result = ["0.34.0 0", ""];
  click(retry, cx);
  assert.equal(find(s.render(), "settings-brew-install").isDisabled, true);
  await flush();
  assert.equal(installs().length, 2);
  assert.equal(find(s.render(), "settings-brew"), null);
});

test("Settings says what a ready version waits for, and names brew for one not downloaded yet", async () => {
  const answer = fake.exec;
  fake.exec = (cmd, args) => (cmd === "gh" ? { stdout: "v0.35.0\n" } : answer(cmd, args));
  fake.stored["relevo.in-use"] = { x: Date.now() };
  const s = new Settings();
  s.init({}, fakeCx());
  await flush();
  assert.equal(text(find(s.render(), "settings-brew-text")), "0.34.0 ready · waits for unsaved text or an action under way");
  assert.equal(text(find(s.render(), "settings-about-update")), "0.35.0 available: brew upgrade johnny4young/tap/relevo");
});

test("a view's mark comes with its unsaved text, is renewed and goes with it", () => {
  const view = {}, cx = fakeCx();
  let held = false;
  watchInUse(view, cx, () => held);
  cx.fire(2000);
  assert.equal(fake.sharedWrites.length, 0, "nothing to say, nothing written");
  held = true;
  cx.fire(2000); cx.fire(2000);
  assert.equal(fake.sharedWrites.length, 1);
  assert.equal(inUse(), true);
  assert.equal(inUse(Date.now() + 200000), false);
  held = false;
  cx.fire(2000);
  assert.equal(inUse(), false);
});

test("Reviews and the review pane hold an update only while there is something to lose", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  assert.equal(inbox.inUse(), false);
  inbox.replying = "t1";
  assert.equal(inbox.inUse(), false, "an empty reply");
  inbox.reply.set_value("wait");
  assert.equal(inbox.inUse(), true);
  inbox.replying = null;
  inbox.removing.add("/w");
  assert.equal(inbox.inUse(), true);
  inbox.close(); cx.dispose();

  fake.props = { root: "/r" };
  const review = new ReviewDiff();
  review.init(fake.props, fakeCx());
  assert.equal(review.inUse(), false);
  review.editing = "file"; review.input.set_value("why?");
  assert.equal(review.inUse(), true);
});

test("the script installs, records how it ended, and lets one copy at a time in", () => {
  const app = path.join(base, "my app"), bin = path.join(base, "relevo"), dir = path.join(app, "relevo-install");
  fs.mkdirSync(dir, { recursive: true });
  const go = (body) => { fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return spawnSync("sh", ["-c", INSTALL_SCRIPT, "sh", bin, app, "0.34.0"], { encoding: "utf8" }); };
  const record = () => fs.readFileSync(path.join(app, RECORD_FILE), "utf8");
  assert.equal(go('echo "$*"').status, 0);
  assert.equal(record(), `0.34.0 0\ninstall --root ${app}\n`);
  go("echo first; echo 'relevo: no space' >&2; exit 3");
  assert.deepEqual(parseRecord(record()), { version: "0.34.0", ok: false, told: false, error: "no space", kept: 0 });
  assert.deepEqual(fs.readdirSync(dir), ["brew-update"], "no lock or temp file stays");

  fs.mkdirSync(path.join(dir, "brew-update.lock"));
  go("echo second");
  assert.match(record(), /no space/, "another copy is installing");
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(path.join(dir, "brew-update.lock"), old, old);
  go("echo third");
  assert.equal(record(), "0.34.0 0\nthird\n", "a lock left by a crash does not block for ever");
});

test("Reviews holds an update for an unsent change request and an action under way", () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  const task = { id: "t1", goalId: "g1", state: "needs_you", attempts: [] };
  inbox.workflowTasks = [task];
  const ask = () => { inbox.askRunChanges(task, cx); inbox.runChange.type("fix the edge case", cx); };
  ask();
  assert.equal(inbox.inUse(), true);
  inbox.resetRun();
  assert.equal(inbox.inUse(), true, "kept when its task is left");
  inbox.workflowTasks = [{ ...task, state: "accepted" }];
  assert.equal(inbox.inUse(), false);
  inbox.workflowTasks = [task];
  ask();
  inbox.cancelRunChanges();
  assert.equal(inbox.inUse(), false);

  inbox.notes.set("a1", "only the tests");
  for (const [status, held] of [["blocked", true], ["working", false]]) {
    fake.agents = [{ address: "a1", status }];
    assert.equal(inbox.inUse(), held, `a note for a prompt, ${status}`);
  }
  inbox.dkDraft = { id: "d1", text: "not sent" };
  for (const [sessions, held] of [[[{ id: "d1", state: "working", at: 5 }], true], [[], false]]) {
    fake.stored[DESKTOP] = sessions;
    assert.equal(inbox.inUse(), held, "a Desktop reply that failed");
  }

  for (const key of ["trustBusy", "archivingRuns", "restacking", "savingSecret", "bulkBusy", "runStarting", "deepFor", "fixing", "opinionFor", "revivingReboot", "landBusy", "trainStarting"]) {
    inbox[key] = true;
    assert.equal(inbox.inUse(), true, key);
    inbox[key] = null;
  }
  for (const key of ["treeBusy", "checking", "staleBusy", "retrying", "cancellingAuto"]) {
    inbox[key] = new Set(["x"]);
    assert.equal(inbox.inUse(), true, key);
    inbox[key].clear();
  }
  const now = Date.now();
  for (const [key, held, over] of [
    [LANDING, { phase: "checking", at: now / 1000 }, { phase: "checking", at: now / 1000 - 200 }],
    [LANDING, { phase: "checking", at: now / 1000 }, { phase: "queued", at: now / 1000 }],
    [COPYING, { says: "Opening…", at: now }, { says: "Opening…", at: now - 200000 }],
  ]) {
    fake.stored[key] = { x: held };
    assert.equal(inbox.inUse(), true, key);
    fake.stored[key] = { x: over };
    assert.equal(inbox.inUse(), false, key);
  }
  inbox.openings = new Map([["t1", { live: true }]]);
  assert.equal(inbox.inUse(), true, "a reviewer is opening");
  inbox.openings.get("t1").live = false;
  assert.equal(inbox.inUse(), false);
  inbox.close(); cx.dispose();
});

test("text typed on a task holds an update while it can be sent there, and only its own decision clears it", async () => {
  const inbox = new Inbox(), cx = fakeCx(), finding = { id: "f1", where: "a.js", issue: "missing check" };
  inbox.init({}, cx);
  const [task, other] = ["t1", "t2"].map((id) => ({ id, goalId: "g1", title: id, state: "needs_you", revision: "r1", attempts: [] }));
  const accept = async (done) => {
    fake.exec = () => ({ stdout: JSON.stringify({ doc: { tasks: inbox.workflowTasks.map((x) => (x.id === done.id ? { ...x, state: "accepted" } : x)) }, result: {} }) });
    inbox.decideRun(done, "accept", cx);
    await flush();
  };
  const stuck = { ...task, id: "t3", state: "blocked", round: 2, maxRounds: 2, executor: { address: "a1" } };
  inbox.workflowTasks = [task, other, stuck];
  inbox.runTask = "t1";
  inbox.askRunChanges(task, cx);
  inbox.runChange.type("rename it", cx);
  inbox.togglePicks(task, [finding], cx);
  await accept(other);
  assert.equal(inbox.runChange.value(), "rename it");
  inbox.cancelRunChanges();
  inbox.fixNote.type("add a test", cx);
  assert.equal(inbox.inUse(), true);
  inbox.togglePicks(task, [finding], cx);
  assert.equal(inbox.inUse(), false, "nothing is marked, and the stuck task is another");

  inbox.togglePicks(task, [finding], cx);
  inbox.workflowTasks = [task, other, stuck];
  await accept(other);
  assert.equal(inbox.fixNote.value(), "add a test");
  assert.equal(inbox.picksOf(task).size, 1);
  inbox.togglePicks(task, [finding], cx);
  await accept(task);
  assert.equal(inbox.fixNote.value(), "", "unmarked, its note still goes with it");

  inbox.workflowTasks = [stuck];
  inbox.runTask = "t3";
  inbox.fixNote.type("try another way", cx);
  assert.equal(inbox.inUse(), true, "it can try again");
  inbox.workflowTasks = [{ ...stuck, state: "cancelled" }];
  assert.equal(inbox.inUse(), false);
  inbox.close(); cx.dispose();
});

const runWindow = (tasks) => {
  fake.props = { goalId: "g1" };
  const wf = new Workflow(), cx = fakeCx(), state = { tasks: tasks.map((task) => ({ goalId: "g1", title: task.id, ...task })), events: [] };
  fake.files[`${HOME}/relevo-workflow/state.json`] = JSON.stringify(state);
  wf.init(fake.props, cx);
  wf.applyState(state);
  return { wf, cx, done: () => { wf.close(); cx.dispose(); } };
};

test("the run window holds an update for text it does not save and an action under way", async () => {
  const { wf, cx, done } = runWindow([{ id: "t1", state: "running", evidence: [] }, { id: "t2", state: "running", evidence: [] }]);
  assert.equal(wf.inUse(), false);
  for (const [key, on] of [["busy", true], ["posting", true], ["launch", { stage: "stalled" }], ["launch", { stage: "failed" }]]) {
    wf[key] = on;
    assert.equal(wf.inUse(), true, on.stage ?? key);
    wf[key] = null;
  }
  for (const [field, open] of [["setupName", "setupSaveOpen"], ["setupPurpose", "setupSaveOpen"], ["path", "attachEvidenceFor"], ["label", "attachEvidenceFor"]]) {
    wf.form[field].set_value("typed");
    assert.equal(wf.inUse(), false, `${field}, closed`);
    wf[open] = "t1";
    assert.equal(wf.inUse(), true, field);
    wf[open] = null; wf.form[field].set_value("");
  }
  wf.prefsData = [{ id: "p1", text: "Use tabs" }]; wf.preferenceEditId = "p1";
  wf.form.preference.set_value("Use tabs");
  assert.equal(wf.inUse(), false, "opened to edit, unchanged");
  wf.form.preference.set_value("Use spaces");
  assert.equal(wf.inUse(), true);
  wf.form.preference.set_value("");

  const attach = async (meanwhile) => {
    wf.selected = "t1"; wf.tab = "Evidence"; wf.attachEvidenceFor = "t1";
    wf.form.path.set_value("/tmp/proof.png");
    fake.exec = () => ({ stdout: JSON.stringify({ doc: { tasks: wf.tasks, events: [] }, result: {} }) });
    click(find(wf.render(), "workflow-attach-screenshot"), cx);
    meanwhile?.();
    await flush();
  };
  await attach();
  assert.equal(wf.inUse(), false, "attached");
  await attach(() => { wf.attachEvidenceFor = "t2"; wf.form.path.set_value("/tmp/next.png"); });
  assert.deepEqual([wf.attachEvidenceFor, wf.form.path.value()], ["t2", "/tmp/next.png"], "typed for another task meanwhile");
  done();
});

test("a note or message holds an update until it is cleared, sent on or its task moves past it", () => {
  const { wf, cx, done } = runWindow([{ id: "t1", state: "needs_you" }, { id: "t2", state: "needs_you" }, { id: "t3", state: "running" }]);
  const [one, two] = wf.tasks, move = (id, state) => { wf.tasks = wf.tasks.map((task) => (task.id === id ? { ...task, state } : task)); };
  wf.editDecisionNote(one, false, cx);
  wf.form.decision.set_value("wait");
  assert.equal(wf.inUse(), true);
  wf.editDecisionNote(two, false, cx);
  assert.equal(wf.inUse(), true, "kept while another note is open");
  wf.editDecisionNote(one, false, cx);
  wf.form.decision.set_value("");
  assert.equal(wf.inUse(), false, "emptied after it was kept");
  wf.form.decision.set_value("wait");
  move("t1", "accepted");
  assert.equal(wf.inUse(), false);

  wf.decisionDrafts = { t2: "redo it" };
  assert.equal(wf.inUse(), true);
  wf.prepareFollowUp(two, cx);
  wf.persistDraft({ now: true });
  assert.equal(wf.inUse(), false, "it went to the follow-up");

  wf.toolMessageFor = "t3";
  wf.form.message.set_value("check stderr");
  assert.equal(wf.inUse(), true);
  move("t3", "cancelled");
  assert.equal(wf.inUse(), false);
  done();
});

test("a new run's form, filled from its goal and left alone, does not hold an update", async () => {
  fake.files[`${HOME}/relevo-goals.json`] = JSON.stringify(saveGoal(emptyGoals(), { ...newGoal("g1", "Ship it"), criteria: "It works" }, 0));
  fake.props = { goalId: "g1" };
  const wf = new Workflow(), cx = fakeCx();
  wf.init(fake.props, cx);
  await flush();
  wf.render(cx); cx.fire(1000);
  assert.equal(wf.form.title.value(), "Ship it");
  assert.equal(wf.inUse(), false);
  wf.close(); cx.dispose();
});

test("a follow-up holds an update while a saved draft keeps it from being saved", () => {
  createWorkflowDrafts().save("g1", { title: "Old", root: "/repo", criteria: "", checks: "", maxRounds: "2", maxMinutes: "20", checkPreset: "none", executor: "", reviewer: "", dependsOn: [] });
  const { wf, cx, done } = runWindow([{ id: "t1", state: "needs_you" }]);
  assert.ok(wf.pendingDraft);
  assert.equal(wf.inUse(), false);
  wf.editDecisionNote(wf.tasks[0], true, cx);
  wf.form.decision.set_value("redo it");
  wf.prepareFollowUp(wf.tasks[0], cx);
  wf.persistDraft({ now: true });
  assert.equal(wf.inUse(), true);
  wf.discardDraft(cx);
  assert.equal(wf.inUse(), false);
  done();
});

test("a draft too long to save holds an update until it is emptied", () => {
  const { wf, done } = runWindow([]);
  for (const root of ["", "/repo"]) {
    wf.form.root.set_value(root);
    wf.form.title.set_value("x".repeat(250));
    wf.persistDraft({ now: true });
    assert.equal(wf.inUse(), true);
    wf.form.title.set_value("");
    wf.persistDraft({ now: true });
    assert.equal(wf.inUse(), false, root);
  }
  done();
});

test("an update waits for the run window and for a Land Train, and says so", async () => {
  fake.props = { role: "workflow", goalId: "g1" };
  const view = new Relevo(), cx = fakeCx();
  view.init(fake.props, cx);
  view.part.busy = true;
  cx.fire(2000);
  assert.equal(await updateWaitsFor(), "unsaved text or an action under way");
  view.part.busy = false;
  cx.fire(2000);
  view.close(); cx.dispose();

  const train = (status, ago = 10) => JSON.stringify({ t1: { id: "t1", status, updatedAt: Date.now() / 1000 - ago, cars: [] } });
  for (const [trains, waits] of [
    [train("running"), "a Land Train to finish"], ["{ broken", "Relevo's state to be readable"], ["null", "Relevo's state to be readable"],
    [train("running", 400), null], [train("paused"), null], [undefined, null],
  ]) {
    fake.files[`${HOME}/${TRAINS_FILE}`] = trains;
    assert.equal(await updateWaitsFor(), waits, trains);
  }
  fake.exec = () => { fake.files[`${HOME}/${TRAINS_FILE}`] = train("running"); return { stdout: '{"overlays":[]}' }; };
  assert.equal(await updateWaitsFor(), "a Land Train to finish", "started while it asked Herdr");
});
