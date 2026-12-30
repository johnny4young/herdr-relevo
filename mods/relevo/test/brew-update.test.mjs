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
const { updateFromBrew } = await import("../brew-update.js");
const { Settings } = await import("../settings.js");
const { ReviewDiff } = await import("../review.js");
const { Inbox } = await import("../inbox.js");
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
