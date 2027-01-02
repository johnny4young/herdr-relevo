import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";
import { fakeHost, tempHome, withProcesses } from "./fake/process.mjs";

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
const { Handoff, tellHandoffs } = await import("../handoff.js");
const { handoff: handoffProcess } = await import("../runtime/handoff.mjs");
const { Settings } = await import("../settings.js");
const { goalsPath } = await import("../goals-store.js");
const { createKeychainStore, main: secretCli } = await import("../runtime/secret-cli.mjs");
const { newGoal, saveGoal, emptyGoals } = await import("../lib/goals.js");

beforeEach(resetFake);

const SECRET_CLI = join(import.meta.dirname, "../runtime/secret-cli.mjs");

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

test("a handoff whose popup closes goes on in its process, and the copy that listens tells how it ended, once", async (t) => {
  const { home, appHome } = tempHome(t);
  Object.assign(fake, { home, appHome });
  const start = async (fails) => {
    const gate = Promise.withResolvers();
    fake.agents = [{ address: "t1", status: "idle", space: "sp1", tab_name: "work", focused: true }];
    fake.props = { role: "handoff", terminal: "t1", space: "sp1", tab: "work", cwd: "/work/app", from: "personal", overlay: "handoff-ov" };
    const host = fakeHost({ home, appHome, sleep: async () => { fake.agents.push({ address: "t2", status: "working" }); } });
    fake.exec = withProcesses({ handoff: async (payload) => {
      await gate.promise;
      if (fails) host.openTab = async () => { throw Error("no window"); };
      return handoffProcess({ home: appHome, payload, host });
    } }, appHome);
    const popup = new Handoff(), cx = fakeCx();
    popup.init({}, cx);
    popup.go("work", cx);
    await flush();
    popup.close(); cx.dispose();
    gate.resolve();
    return cx;
  };
  const ended = async () => { for (let i = 0; i < 200 && !fake.runs.some(([name]) => name.startsWith("relevo.outcome-")); i++) await new Promise((resolve) => setTimeout(resolve, 5)); return fake.runs.find(([name]) => name.startsWith("relevo.outcome-"))[0].slice("relevo.outcome-".length); };
  for (const [fails, says] of [[false, /^Continued on /], [true, /^The handoff did not finish$/]]) {
    fake.runs.length = 0; fake.notices.length = 0;
    const cx = await start(fails), notified = cx.notified, id = await ended();
    await flush();
    assert.equal(fake.runs.some(([name]) => name === "tab.new"), !fails);
    assert.deepEqual([fake.closedOverlays, fake.notices, cx.notified], [[], [], notified]);
    const listener = fakeCx(), relevo = new Relevo();
    relevo.command(`outcome-${id}`, listener); relevo.command(`outcome-${id}`, listener);
    await Promise.all(listener.spawns.map((task) => task.promise));
    assert.equal(fake.notices.length, 1);
    await tellHandoffs(listener);
    assert.equal(fake.notices.length, 1, "nothing is left to tell");
    assert.match(fake.notices[0].title, says);
  }
});

test("a settings save that fails is told while its popup is open; a closed one hears nothing", async () => {
  for (const closes of [false, true]) {
    fake.notices.length = 0;
    fake.props = { overlay: "settings" };
    const settings = new Settings(), cx = fakeCx();
    settings.init({}, cx);
    await flush();
    fake.exec = () => { if (closes) { settings.close(); cx.dispose(); } return { code: 1, stdout: "", stderr: "disk full" }; };
    settings.save(cx);
    await flush();
    assert.deepEqual([settings.errors.map((e) => e.message), fake.notices], [closes ? [] : ["disk full"], []]);
  }
});

test("a secret too long for the Keychain says so on its card, without the value", async (t) => {
  const { home, appHome } = tempHome(t), inbox = new Inbox(), cx = fakeCx(), VALUE = "fake-value-".repeat(400);
  inbox.init({}, cx);
  await flush();
  const store = createKeychainStore({ home, execSync: () => { throw Error("security ran"); } });
  Object.assign(fake, { home, appHome, notices: [] });
  fake.write = async (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  fake.exec = async (cmd, args) => {
    if (cmd === "sh" && args.at(-1).endsWith("/drop")) { mkdirSync(join(args.at(-1), "ask.1"), { recursive: true }); return { code: 0, stdout: `${join(args.at(-1), "ask.1")}\n` }; }
    const cliAt = args.findIndex((a) => a.endsWith("/secret-cli.mjs"));
    if (cliAt < 0) return { code: 0, stdout: "" };
    let stderr = "";
    const code = await secretCli(args.slice(cliAt + 1), { home, store, env: {}, stdout: { write: () => {} }, stderr: { write: (text) => { stderr += text; } } });
    return { code, stdout: "", stderr };
  };
  inbox.secretField.set_value(VALUE);
  inbox.saveSecretAsk({ address: "t1", name: "API_TOKEN", why: "test" }, cx);
  for (let i = 0; i < 100 && !fake.notices.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const [{ title, body }] = fake.notices;
  assert.equal(title, "Could not save API_TOKEN");
  assert.match(body, /^API_TOKEN is too long for the macOS Keychain: 4400 bytes, and at most \d+ fit .* op:\/\/ reference instead$/);
  assert.equal(JSON.stringify(fake.notices).includes("fake-value"), false);
});

// The save's real commands in a home of their own: values go to a vault file, never the Keychain, and `hc` is a stub.
test("a secret save leaves no file wherever its view closes, and its value shows nowhere", async (t) => {
  const VALUE = "fake-value-for-tests", said = [];
  const save = async (closesAt) => {
    const { home, appHome } = tempHome(t), bin = join(home, "bin"), drop = join(home, ".local/state/relevo/secrets/drop");
    mkdirSync(bin);
    writeFileSync(join(bin, "hc"), "#!/bin/sh\n", { mode: 0o755 });
    const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, RELEVO_SECRET_BACKEND: "vault", HC_TERMINAL_ID: "t-stale-inherited", RELEVO_REPO: "other-repo" };
    const inbox = new Inbox(), cx = fakeCx(), running = [];
    inbox.init({}, cx);
    await flush();
    let calls = 0, started = false;
    const call = (work) => { if (++calls === closesAt) { inbox.close(); cx.dispose(); } running.push(work); return work; };
    Object.assign(fake, { home, appHome, notices: [] });
    fake.read = (path) => (path.endsWith("/relevo-install/node") ? call(Promise.resolve(process.execPath)) : null);
    fake.write = (path, text) => call(new Promise((resolve) => setTimeout(resolve, 20)).then(() => writeFileSync(path, text, { flag: "wx" })));
    fake.exec = (cmd, args) => {
      said.push([cmd, ...args].join(" "));
      const cliAt = args.findIndex((a) => a.endsWith("/secret-cli.mjs"));
      if (cliAt >= 0) { started = true; args = args.with(cliAt, SECRET_CLI); }
      return call(new Promise((resolve) => execFile(cmd, args, { env }, (error, stdout, stderr) => { said.push(stdout, stderr); resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }); })));
    };
    inbox.secretField.set_value(VALUE);
    inbox.saveSecretAsk({ address: "t1", name: "API_TOKEN", cwd: home, why: "test" }, cx);
    for (let seen = -1; seen !== running.length;) { seen = running.length; await Promise.allSettled(running); await flush(); }
    said.push(JSON.stringify(fake.notices));
    const left = existsSync(drop) ? readdirSync(drop, { recursive: true }).filter((name) => statSync(join(drop, name)).isFile()) : [];
    const vault = join(home, ".local/state/relevo/secrets/vault.json");
    return { calls, left, started, saved: existsSync(vault) && readFileSync(vault, "utf8").includes(VALUE), told: fake.notices.map((n) => n.title) };
  };
  const whole = await save(Infinity);
  assert.deepEqual([whole.left, whole.saved, whole.told], [[], true, ["Saved API_TOKEN"]]);
  for (let at = 1; at <= whole.calls; at++) {
    const { left, started, saved } = await save(at);
    assert.deepEqual([left, saved], [[], started], `closed at call ${at}: nothing stays, and a save that started ends`);
  }
  assert.equal(said.join("\n").includes(VALUE), false);
});

test("saveSecretAsk uses show-toplevel for bare-repo worktree and submodule subfolders and strips inherited HC_TERMINAL_ID", async (t) => {
  const { home, appHome } = tempHome(t), inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  const seen = [];
  Object.assign(fake, { home, appHome, notices: [] });
  fake.read = (p) => (p.endsWith("/relevo-install/node") ? Promise.resolve(process.execPath) : null);
  fake.write = async (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
  fake.exec = async (cmd, args) => {
    seen.push([cmd, ...args]);
    if (cmd === "git" && args.includes("rev-parse") && args.includes("--show-toplevel")) {
      const cwd = args[args.indexOf("-C") + 1];
      if (cwd.includes("bare-wt")) return { code: 0, stdout: "/tmp/bare-wt\n/tmp/app.git\n", stderr: "" };
      if (cwd.includes("mod-sub")) return { code: 0, stdout: "/tmp/super/packages/mod-sub\n/tmp/super/.git/modules/packages/mod-sub\n", stderr: "" };
    }
    if (cmd === "sh" && args.at(-1).endsWith("/drop")) {
      const d = join(args.at(-1), `ask.${seen.length}`);
      mkdirSync(d, { recursive: true });
      return { code: 0, stdout: `${d}\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  for (const [cwd, expectedScope] of [
    ["/tmp/bare-wt/deep", "repo:bare-wt"],
    ["/tmp/super/packages/mod-sub/deep", "repo:mod-sub"],
  ]) {
    seen.length = 0;
    fake.notices.length = 0;
    inbox.secretField.set_value("fake-val");
    inbox.saveSecretAsk({ address: "t1", name: "SUB_TOK", cwd, why: "test" }, cx);
    for (let i = 0; i < 100 && !fake.notices.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const setCall = seen.find((c) => c.some((a) => a.endsWith("/secret-cli.mjs")));
    assert.ok(setCall, "secret-cli set call expected");
    assert.equal(setCall[0], "/usr/bin/env");
    assert.deepEqual(setCall.slice(1, 5), ["-u", "HC_TERMINAL_ID", "-u", "RELEVO_REPO"]);
    assert.equal(setCall[setCall.indexOf("--scope") + 1], expectedScope);
  }
});
