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
import { INSTALL_SCRIPT, RECORD_FILE, parseRecord } from "../lib/brew-update.js";

const { inUse, watchInUse } = await import("../lib/in-use.js");
const { updateFromBrew, updateWaitsFor } = await import("../brew-update.js");
const { TRAINS_FILE } = await import("../lib/land-train.js");
const { COPYING } = await import("../desktop-copy.js");
const { LANDING } = await import("../inbox-land.js");
const { Settings } = await import("../settings.js");
const { ReviewDiff } = await import("../review.js");
const { Inbox } = await import("../inbox.js");
const { Workflow } = await import("../workflow.js");
const { default: Relevo } = await import("../main.js");
const { FileView } = await import("../../relevo-files/view.js");
const { default: RelevoFiles } = await import("../../relevo-files/main.js");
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

test("Inbox holds an update for Runs drafts and mid-flight actions, not filters or closed views", () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  assert.equal(inbox.inUse(), false);

  // Ephemeral search/filter fields never block updates.
  inbox.filterField.set_value("repo");
  inbox.actionQuery.set_value("merge");
  inbox.archiveQuery.set_value("old");
  assert.equal(inbox.inUse(), false, "filters do not hold updates");

  // runChange is gated on runChangeFor and ignores whitespace-only input.
  inbox.runChange.set_value("fix edge case");
  assert.equal(inbox.inUse(), false, "cancelled or closed runChange does not hold");
  inbox.runChangeFor = "t1";
  assert.equal(inbox.inUse(), true, "active runChange draft holds");
  inbox.runChange.set_value("   ");
  assert.equal(inbox.inUse(), false, "whitespace-only runChange does not hold");
  inbox.runChange.set_value("fix edge case");
  inbox.cancelRunChanges();
  assert.equal(inbox.inUse(), false, "cancelRunChanges releases even with text left in buffer");

  // fixNote holds only when a task has active picks or canTryAgain, and releases on clearPicks().
  const stuckTask = { id: "t-stuck", goalId: "g1", title: "Stuck", state: "blocked", round: 2, maxRounds: 2, executor: { address: "a1" }, attempts: [] };
  inbox.workflowTasks = [stuckTask];
  inbox.fixNote.set_value("   ");
  assert.equal(inbox.inUse(), false);
  inbox.fixNote.set_value("also check tests");
  assert.equal(inbox.inUse(), true);
  inbox.clearPicks();
  assert.equal(inbox.inUse(), false);
  inbox.workflowTasks = [];

  // Every mid-flight async flag in Inbox holds while set and releases when cleared.
  const flags = [
    ["trustBusy", true, false],
    ["archivingRuns", true, false],
    ["restacking", "https://github.com/o/r/pull/1", null],
    ["savingSecret", "a:KEY", null],
    ["treeBusy", new Set(["/wt"]), new Set()],
    ["checking", new Set(["/wt"]), new Set()],
    ["bulkBusy", true, false],
    ["staleBusy", new Set(["/r:feat"]), new Set()],
    ["runStarting", true, false],
    ["deepFor", "https://github.com/o/r/pull/1", null],
    ["fixing", "https://github.com/o/r/pull/1", null],
    ["opinionFor", "t1", null],
    ["retrying", new Set(["https://github.com/o/r/pull/1"]), new Set()],
    ["cancellingAuto", new Set(["https://github.com/o/r/pull/1"]), new Set()],
    ["revivingReboot", true, false],
    ["landBusy", true, false],
  ];
  for (const [key, on, off] of flags) {
    inbox[key] = on;
    assert.equal(inbox.inUse(), true, `${key} should hold updates`);
    inbox[key] = off;
    assert.equal(inbox.inUse(), false, `clearing ${key} should release updates`);
  }

  // Active landing "checking" phase holds until CHECKING_FOR expires; other phases do not.
  const nowSec = Math.round(Date.now() / 1000);
  fake.stored[LANDING] = { "https://github.com/o/r/pull/1": { phase: "checking", at: nowSec } };
  assert.equal(inbox.inUse(), true, "fresh landing checking phase holds");
  fake.stored[LANDING] = { "https://github.com/o/r/pull/1": { phase: "checking", at: nowSec - 200 } };
  assert.equal(inbox.inUse(), false, "expired landing checking phase does not hold");
  fake.stored[LANDING] = { "https://github.com/o/r/pull/1": { phase: "queued", at: nowSec } };
  assert.equal(inbox.inUse(), false, "queued landing does not hold");
  delete fake.stored[LANDING];

  // Live late-reviewer opening holds; settled opening does not.
  inbox.openings = new Map([["t1", { asked: "k", live: true }]]);
  assert.equal(inbox.inUse(), true, "live opening holds");
  inbox.openings = new Map([["t1", { asked: "k", live: false }]]);
  assert.equal(inbox.inUse(), false, "settled opening does not hold");
  inbox.openings = new Map();

  // Active Claude Desktop copy/reply in shared COPYING holds until COPY_MS expires.
  fake.stored[COPYING] = { s1: { says: "Opening…", at: Date.now() } };
  assert.equal(inbox.inUse(), true, "fresh COPYING holds");
  fake.stored[COPYING] = { s1: { says: "Opening…", at: Date.now() - 200000 } };
  assert.equal(inbox.inUse(), false, "expired COPYING does not hold");
  delete fake.stored[COPYING];

  // Closed inbox never holds updates.
  inbox.trustBusy = true;
  inbox.close(); cx.dispose();
  assert.equal(inbox.inUse(), false, "closed Inbox does not hold");
});

test("Workflow holds an update for unsaved drafts and in-flight work, and clears stale decisionDrafts on follow-up", () => {
  fake.props = { goalId: "g1" };
  const wf = new Workflow(), cx = fakeCx();
  wf.init(fake.props, cx);
  assert.equal(wf.inUse(), false, "idle Workflow does not hold");

  // Search inputs and default preferenceScope never block updates.
  wf.form.toolSearch.set_value("skill");
  wf.form.executorSearch.set_value("claude");
  wf.form.reviewerSearch.set_value("codex");
  assert.equal(wf.inUse(), false, "search boxes and default preferenceScope do not hold");

  // Direct boolean/error flags.
  for (const [key, on, off] of [["busy", true, false], ["posting", true, false], ["draftWaiting", true, false], ["draftError", "save failed", null]]) {
    wf[key] = on;
    assert.equal(wf.inUse(), true, `Workflow.${key} holds`);
    wf[key] = off;
    assert.equal(wf.inUse(), false, `clearing Workflow.${key} releases`);
  }

  // Always-active unpersisted text fields ignore whitespace-only input.
  for (const field of ["decision", "message", "preference"]) {
    wf.form[field].set_value("   ");
    assert.equal(wf.inUse(), false, `whitespace-only ${field} does not hold`);
    wf.form[field].set_value("keep this");
    assert.equal(wf.inUse(), true, `non-empty ${field} holds`);
    wf.form[field].set_value("");
    assert.equal(wf.inUse(), false, `cleared ${field} releases`);
  }

  // Setup save form fields are gated on setupSaveOpen.
  wf.form.setupName.set_value("Fast preset");
  assert.equal(wf.inUse(), false, "closed setup form does not hold");
  wf.setupSaveOpen = true;
  assert.equal(wf.inUse(), true, "open setup form with setupName holds");
  wf.form.setupName.set_value("  ");
  wf.form.setupPurpose.set_value("Unit checks");
  assert.equal(wf.inUse(), true, "open setup form with setupPurpose holds");
  wf.setupSaveOpen = false;
  assert.equal(wf.inUse(), false, "cancelling setup form releases even with buffer text");

  // Evidence attachment fields are gated on attachEvidenceFor.
  wf.form.path.set_value("/tmp/evidence.png");
  assert.equal(wf.inUse(), false, "closed attachment form does not hold");
  wf.attachEvidenceFor = "t1";
  assert.equal(wf.inUse(), true, "open attachment form with path holds");
  wf.form.path.set_value("  ");
  wf.form.label.set_value("Screenshot");
  assert.equal(wf.inUse(), true, "open attachment form with label holds");
  wf.attachEvidenceFor = null;
  assert.equal(wf.inUse(), false, "hiding attachment form releases even with buffer text");

  // Per-task decisionDrafts and messageDrafts maps hold, and prepareFollowUp / prepareBlockedFollowUp prune decisionDrafts.
  wf.decisionDrafts = { t1: "   " };
  assert.equal(wf.inUse(), false);
  wf.decisionDrafts = { t1: "fix race condition" };
  assert.equal(wf.inUse(), true);
  wf.form.decision.set_value("fix race condition");
  wf.decisionNoteFor = "t1";
  wf.prepareFollowUp({ id: "t1", title: "Task 1", criteria: "Do X" }, cx);
  assert.equal(wf.decisionDrafts.t1, undefined, "prepareFollowUp clears decisionDrafts[task.id]");
  assert.equal(wf.inUse(), false, "Workflow releases after prepareFollowUp");

  wf.decisionDrafts = { t2: "retry with logs" };
  wf.form.decision.set_value("retry with logs");
  wf.decisionNoteFor = "t2";
  wf.prepareBlockedFollowUp({ id: "t2", title: "Task 2", criteria: "Do Y", attempts: [] }, cx);
  assert.equal(wf.decisionDrafts.t2, undefined, "prepareBlockedFollowUp clears decisionDrafts[task.id]");
  assert.equal(wf.inUse(), false, "Workflow releases after prepareBlockedFollowUp");

  wf.messageDrafts = { t3: "please check stderr" };
  assert.equal(wf.inUse(), true);
  delete wf.messageDrafts.t3;
  assert.equal(wf.inUse(), false);

  // Closed Workflow never holds updates.
  wf.busy = true;
  wf.decisionDrafts = { t1: "unsent" };
  wf.close(); cx.dispose();
  assert.equal(wf.inUse(), false, "closed Workflow does not hold");
});

test("Relevo workflow pane enrolls in watchInUse and pauses updateFromBrew while dirty", async () => {
  fake.props = { role: "workflow", goalId: "g1" };
  const view = new Relevo(), cx = fakeCx();
  view.init(fake.props, cx);
  cx.fire(2000);
  assert.equal(inUse(), false);

  view.part.form.decision.set_value("add regression test");
  cx.fire(2000);
  assert.equal(inUse(), true);
  await updateFromBrew();
  assert.equal(installs().length, 0, "dirty workflow pane holds brew update");

  view.part.form.decision.set_value("");
  cx.fire(2000);
  assert.equal(inUse(), false);
  await updateFromBrew();
  assert.equal(installs().length, 1, "cleared workflow pane lets brew update proceed");

  view.close(); cx.dispose();
});

test("updateWaitsFor and Settings wait for active Land Trains and fail closed on unreadable trains.json", async () => {
  const trainsPath = `${HOME}/${TRAINS_FILE}`;
  const nowSec = Math.round(Date.now() / 1000);

  // Missing trains.json does not block.
  assert.equal(await updateWaitsFor(), null);

  // Fresh running train blocks with explicit Land Train message and shows in Settings.
  fake.files[trainsPath] = JSON.stringify({
    t1: { id: "t1", status: "running", updatedAt: nowSec - 10, cars: [] },
  });
  assert.equal(await updateWaitsFor(), "a Land Train to finish");
  await updateFromBrew();
  assert.equal(installs().length, 0);

  const s = new Settings(), scx = fakeCx();
  s.init({}, scx);
  await flush();
  assert.equal(text(find(s.render(), "settings-brew-text")), "0.34.0 ready · waits for a Land Train to finish");
  s.close?.(); scx.dispose();

  // Corrupt JSON, non-object JSON, and readTextFile rejection all fail closed.
  for (const bad of ["{ broken", "[]", "null", "42"]) {
    fake.files[trainsPath] = bad;
    assert.equal(await updateWaitsFor(), "Relevo's state to be readable", `bad trains.json (${bad}) fails closed`);
  }
  const origRead = fake.read;
  fake.read = (p) => {
    if (p === trainsPath) throw Error("EACCES");
    return fake.files[p] ?? null;
  };
  assert.equal(await updateWaitsFor(), "Relevo's state to be readable", "read rejection fails closed");
  await updateFromBrew();
  assert.equal(installs().length, 0);
  fake.read = origRead;

  // Stalled running train, landed train, and paused train do not block.
  for (const doc of [
    { t1: { id: "t1", status: "running", updatedAt: nowSec - 400, cars: [] } },
    { t1: { id: "t1", status: "landed", updatedAt: nowSec - 10, cars: [] } },
    { t1: { id: "t1", status: "paused", updatedAt: nowSec - 10, cars: [] } },
  ]) {
    fake.files[trainsPath] = JSON.stringify(doc);
    assert.equal(await updateWaitsFor(), null);
  }
  await updateFromBrew();
  assert.equal(installs().length, 1);
});

test("all non-overlay editable views across relevo and relevo-files implement inUse()", () => {
  for (const [name, Cls] of [["Inbox", Inbox], ["ReviewDiff", ReviewDiff], ["Workflow", Workflow], ["FileView", FileView]]) {
    assert.equal(typeof Cls.prototype.inUse, "function", `${name} must implement inUse()`);
  }
  fake.props = {};
  const files = new RelevoFiles(), cx = fakeCx();
  files.init({}, cx);
  assert.equal(typeof files.part.inUse, "function", "Files must implement inUse()");
  files.close(cx); cx.dispose();
});

test("Inbox.fixNote does not stick after unmarking picks, accepting a task, or losing retryability", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  const task = { id: "t1", goalId: "g1", title: "Review", state: "needs_you", revision: "rev1", attempts: [] };
  const finding = { id: "f1", where: "a.js", issue: "missing check" };
  inbox.workflowTasks = [task];

  // Unreachable fixNote with no picks and no retryable task does not hold updates.
  inbox.fixNote.set_value("orphan text");
  assert.equal(inbox.inUse(), false, "orphan fixNote without picks or retryable task does not hold");
  inbox.fixNote.set_value("");

  // Marking a finding and typing holds; unmarking the last finding releases.
  inbox.togglePicks(task, [finding], cx);
  inbox.fixNote.set_value("please add a test");
  assert.equal(inbox.inUse(), true, "picked finding + fixNote holds");
  inbox.togglePicks(task, [finding], cx);
  assert.equal(inbox.inUse(), false, "unmarking last finding releases inUse()");

  // Accepting a task clears fixNote and releases inUse().
  inbox.togglePicks(task, [finding], cx);
  inbox.fixNote.set_value("actually never mind");
  assert.equal(inbox.inUse(), true);
  fake.exec = () => ({
    code: 0,
    stdout: JSON.stringify({ doc: { tasks: [{ ...task, state: "accepted" }], engine: { enabled: false } }, result: {} }),
  });
  inbox.decideRun(task, "accept", cx);
  await flush();
  assert.equal(inbox.fixNote.value(), "", "decideRun(accept) clears fixNote");
  assert.equal(inbox.inUse(), false, "accepting task releases inUse()");

  // A retryable stuck task with fixNote holds until the task is no longer retryable.
  const stuck = { id: "t2", goalId: "g1", title: "Stuck", state: "blocked", round: 2, maxRounds: 2, executor: { address: "a1" }, attempts: [] };
  inbox.workflowTasks = [stuck];
  inbox.fixNote.set_value("try a different approach");
  assert.equal(inbox.inUse(), true, "retryable stuck task + fixNote holds");
  inbox.workflowTasks = [{ ...stuck, state: "cancelled" }];
  assert.equal(inbox.inUse(), false, "cancelled task releases fixNote inUse()");

  inbox.close(); cx.dispose();
});

test("Workflow clears evidence attachment state after attach and ignores deleted tasks", async () => {
  fake.props = { goalId: "g1" };
  const wf = new Workflow(), cx = fakeCx();
  wf.init(fake.props, cx);
  const task = { id: "t1", goalId: "g1", title: "Build", state: "running", evidence: [] };
  wf.applyState({ tasks: [task], events: [] });
  wf.selected = "t1"; wf.tab = "Evidence";

  click(find(wf.render(), "workflow-evidence-add"), cx);
  wf.form.path.set_value("/tmp/proof.png");
  wf.form.label.set_value("Proof");
  assert.equal(wf.inUse(), true, "open evidence attachment form holds");

  fake.exec = () => ({ code: 0, stdout: JSON.stringify({ doc: { tasks: [task], events: [] }, result: {} }) });
  click(find(wf.render(), "workflow-attach-screenshot"), cx);
  await flush();
  assert.equal(wf.attachEvidenceFor, null, "successful attach closes attachment form");
  assert.equal(wf.form.path.value(), "", "successful attach clears path");
  assert.equal(wf.form.label.value(), "", "successful attach clears label");
  assert.equal(wf.inUse(), false, "successful attach releases inUse()");

  // Open attachment form for a task no longer in state does not hold.
  wf.attachEvidenceFor = "gone-task";
  wf.form.path.set_value("/tmp/old.png");
  assert.equal(wf.inUse(), false, "attachEvidenceFor missing task does not hold");

  wf.close(); cx.dispose();
});

test("Workflow decision and message drafts release once their task is no longer actionable", () => {
  fake.props = { goalId: "g1" };
  const wf = new Workflow(), cx = fakeCx();
  wf.init(fake.props, cx);
  const task1 = { id: "t1", goalId: "g1", title: "T1", state: "needs_you" };
  const task2 = { id: "t2", goalId: "g1", title: "T2", state: "running" };
  wf.applyState({ tasks: [task1, task2], events: [] });

  // Active decision note holds while task is needs_you, releases when accepted/cancelled.
  wf.editDecisionNote(task1, false, cx);
  wf.form.decision.set_value("wait on this");
  assert.equal(wf.inUse(), true);
  wf.applyState({ tasks: [{ ...task1, state: "accepted" }, task2], events: [] });
  assert.equal(wf.inUse(), false, "accepted task releases active decision note");

  // Stored decisionDrafts entry releases when task is cancelled.
  wf.applyState({ tasks: [task1, task2], events: [] });
  wf.decisionNoteFor = null; wf.form.decision.set_value("");
  wf.decisionDrafts = { t1: "saved note" };
  assert.equal(wf.inUse(), true);
  wf.applyState({ tasks: [{ ...task1, state: "cancelled" }, task2], events: [] });
  assert.equal(wf.inUse(), false, "cancelled task releases stored decisionDrafts");

  // Active message and messageDrafts hold while task is running, release when cancelled or accepted.
  wf.decisionDrafts = {};
  wf.toolMessageFor = "t2";
  wf.form.message.set_value("check stderr");
  assert.equal(wf.inUse(), true);
  wf.applyState({ tasks: [{ ...task1, state: "cancelled" }, { ...task2, state: "cancelled" }], events: [] });
  assert.equal(wf.inUse(), false, "cancelled task releases active message draft");

  wf.toolMessageFor = null; wf.form.message.set_value("");
  wf.applyState({ tasks: [{ ...task1, state: "cancelled" }, task2], events: [] });
  wf.messageDrafts = { t2: "stored message" };
  assert.equal(wf.inUse(), true);
  wf.applyState({ tasks: [{ ...task1, state: "cancelled" }, { ...task2, state: "accepted" }], events: [] });
  assert.equal(wf.inUse(), false, "accepted task releases stored messageDrafts");

  wf.close(); cx.dispose();
});

test("Workflow.draftError clears when an over-limit draft is emptied back to clean state", () => {
  fake.props = { goalId: "g1" };
  const wf = new Workflow(), cx = fakeCx();
  wf.init(fake.props, cx);

  // Over-limit title triggers draftError and holds updates.
  wf.form.title.set_value("x".repeat(250));
  wf.persistDraft({ now: true });
  assert.ok(wf.draftError, "over-limit title records draftError");
  assert.equal(wf.inUse(), true, "draftError holds updates");

  // Deleting title back to initial snapshot clears draftError and releases inUse().
  wf.form.title.set_value("");
  wf.persistDraft({ now: true });
  assert.equal(wf.draftError, null, "matching snapshot clears draftError");
  assert.equal(wf.inUse(), false, "cleared draft releases inUse()");

  // Emptying title/criteria with a non-empty root (empty-brief guard) also clears draftError.
  wf.form.root.set_value("/repo");
  wf.form.title.set_value("y".repeat(250));
  wf.persistDraft({ now: true });
  assert.ok(wf.draftError);
  assert.equal(wf.inUse(), true);
  wf.form.title.set_value("");
  wf.persistDraft({ now: true });
  assert.equal(wf.draftError, null, "empty brief clears draftError");
  assert.equal(wf.inUse(), false, "empty brief releases inUse()");

  wf.close(); cx.dispose();
});
