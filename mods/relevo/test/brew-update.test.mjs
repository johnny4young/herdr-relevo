// After `brew upgrade`: when Relevo installs the version Homebrew left, when it waits, and what it says.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";
import { INSTALL_SCRIPT, RECORD_FILE, parseRecord, toldRecord } from "../lib/brew-update.js";
import { taskBag } from "../lib/tasks.js";

const { inUse, watchInUse } = await import("../lib/in-use.js");
const { brewUpdate, updateFromBrew, updateWaitsFor } = await import("../brew-update.js");
const { Settings } = await import("../settings.js");
const { ReviewDiff } = await import("../review.js");
const { Inbox } = await import("../inbox.js");
const { Workflow } = await import("../workflow.js");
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
  assert.equal(text(find(s.render(), "settings-about-line")), "Relevo 0.34.0");
});

test("closing Settings while an update runs ignores its completion", async () => {
  let finish;
  const answer = fake.exec;
  fake.exec = (cmd, args) => {
    if (args[1] === INSTALL_SCRIPT) return new Promise((resolve) => { finish = () => resolve({ code: 0, stdout: "", stderr: "" }); });
    return answer(cmd, args);
  };
  const s = new Settings(), cx = fakeCx();
  s.init({}, cx);
  await flush();
  click(find(s.render(), "settings-brew-install"), cx);
  const notified = cx.notified;
  s.close();
  cx.dispose();
  finish();
  await flush();
  assert.equal(cx.notified, notified);
});

test("brewUpdate ignores missing kegs and relative paths; unreadable status reports state error", async () => {
  delete fake.files["/opt/homebrew/opt/relevo/libexec/VERSION"];
  assert.deepEqual(await brewUpdate(), { homebrew: false, pending: null });
  const answer = fake.exec;
  fake.exec = (cmd, args) => (cmd === "gh" ? { stdout: "v0.35.0\n" } : answer(cmd, args));
  const s = new Settings();
  s.init({}, fakeCx());
  await flush();
  assert.doesNotMatch(text(find(s.render(), "settings-about-update")), /brew upgrade/);

  manifest("0.33.0", { homebrew: "opt/homebrew" });
  homebrew("0.34.0");
  assert.deepEqual(await brewUpdate(), { homebrew: false, pending: null });

  fake.exec = (cmd) => (cmd === "herdr-app" ? { code: 127, stdout: "" } : null);
  assert.equal(await updateWaitsFor(), "Relevo's state to be readable");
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

test("separate in-use module copies never share an id, and cancelling releases immediately", async () => {
  const realNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    const modA = await import("../lib/in-use.js?mod=a");
    const modB = await import("../lib/in-use.js?mod=b");
    const viewA = {}, viewB = {}, cxA = fakeCx(), cxB = fakeCx();
    let heldA = true, heldB = true;
    modA.watchInUse(viewA, cxA, () => heldA);
    modB.watchInUse(viewB, cxB, () => heldB);
    cxA.fire(2000);
    cxB.fire(2000);
    assert.equal(Object.keys(fake.stored["relevo.in-use"]).length, 2);
    heldB = false;
    cxB.fire(2000);
    assert.equal(modA.inUse(), true, "releasing view B must keep view A marked");
    taskBag(viewA).cancelAll();
    assert.equal(modA.inUse(), false, "cancelling view A releases its mark at once");
  } finally {
    Date.now = realNow;
  }
});

test("Reviews, Workflow, and the review pane hold an update while there is something to lose", async () => {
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
  inbox.removing.clear();
  inbox.savingSecret = "t1:API_KEY";
  assert.equal(inbox.inUse(), true);
  inbox.savingSecret = null;
  inbox.runChangeFor = "task-1";
  inbox.runChange.set_value("adjust");
  assert.equal(inbox.inUse(), true);
  inbox.runChangeFor = null;
  inbox.fixNote.set_value("note");
  assert.equal(inbox.inUse(), true);
  inbox.fixNote.set_value("");
  inbox.treeBusy = new Set(["/w"]);
  assert.equal(inbox.inUse(), true);
  inbox.treeBusy = null;
  inbox.retrying = new Set(["https://example/pr/1"]);
  assert.equal(inbox.inUse(), true);
  inbox.retrying = null;
  inbox.landBusy = true;
  assert.equal(inbox.inUse(), true);
  inbox.close(); cx.dispose();

  fake.props = { goalId: "g1" };
  const workflow = new Workflow(), wcx = fakeCx();
  workflow.init(fake.props, wcx);
  assert.equal(workflow.inUse(), false);
  workflow.form.decision.set_value("needs tests");
  assert.equal(workflow.inUse(), true);
  workflow.form.decision.set_value("");
  workflow.busy = true;
  assert.equal(workflow.inUse(), true);
  workflow.busy = false;
  workflow.draftWaiting = true;
  assert.equal(workflow.inUse(), true);
  workflow.close(); wcx.dispose();
  assert.equal(workflow.inUse(), false);

  fake.props = { root: "/r" };
  const review = new ReviewDiff();
  review.init(fake.props, fakeCx());
  assert.equal(review.inUse(), false);
  review.editing = "file"; review.input.set_value("why?");
  assert.equal(review.inUse(), true);
});

test("toldRecord only marks the first line", () => {
  assert.equal(toldRecord("0.34.0 0\nfoo 42\n"), "0.34.0 0 told\nfoo 42\n");
  assert.equal(toldRecord("0.34.0 0 told\nfoo 42\n"), "0.34.0 0 told\nfoo 42\n");
  assert.equal(toldRecord("0.34.0 0"), "0.34.0 0 told");
});

test("the script cleans up temp files on write failure and locks on SIGTERM", async () => {
  const app = path.join(base, "fail-app"), bin = path.join(base, "relevo-fail"), dir = path.join(app, "relevo-install");
  const fakeBin = path.join(base, "fake-bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, "mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(bin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  const failed = spawnSync("sh", ["-c", INSTALL_SCRIPT, "sh", bin, app, "0.34.0"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(fs.readdirSync(dir), [], "no lock or temp file stays after mv failure");

  const sigApp = path.join(base, "sig-app"), sigBin = path.join(base, "relevo-sig"), sigDir = path.join(sigApp, "relevo-install");
  const sigLock = path.join(sigDir, "brew-update.lock");
  fs.mkdirSync(sigDir, { recursive: true });
  fs.writeFileSync(sigBin, "#!/bin/sh\nsleep 0.3\n", { mode: 0o755 });
  const child = spawn("sh", ["-c", INSTALL_SCRIPT, "sh", sigBin, sigApp, "0.34.0"]);
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(sigLock) && Date.now() < deadline) await delay(15);
  assert.equal(fs.existsSync(sigLock), true, "lock acquired before SIGTERM");
  child.kill("SIGTERM");
  const status = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(status, 143, "SIGTERM trap exits after releasing the lock");
  assert.equal(fs.existsSync(sigLock), false, "SIGTERM removes lock");
  assert.deepEqual(fs.readdirSync(sigDir), []);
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
