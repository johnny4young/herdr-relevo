// A Claude Desktop session goes on in Herdr from a copy: pulled into a tab, answered, or taken by another account.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, click, flush, text } from "./fake/ui.mjs";
import { fakeHost, withProcesses } from "./fake/process.mjs";
import { accountFromTranscript, isSettled } from "../lib/desktop.js";
import { handoffNotice, outcomesFolder, pullNotice, sendNotice } from "../lib/handoff.js";
import { forkArgv } from "../lib/launch.js";
import { shellArgs, shellScript } from "../lib/session-env.js";
import { forkDesktop } from "../runtime/fork-desktop.mjs";
import { clearAndSend } from "../runtime/clear-send.mjs";
import { seedResume, takeOutcomes } from "../runtime/handoff.mjs";
import { sendPrompt, sweepPrompts } from "../runtime/prompt-file.mjs";

const { ACCOUNTS } = await import("../accounts.js");
const { DESKTOP, DesktopWatch } = await import("../desktop.js");
const { Handoff, copyMessage, tellHandoff } = await import("../handoff.js");
const { COPYING, copying } = await import("../desktop-copy.js");
const { Inbox } = await import("../inbox.js");
const { pullDesktopSession } = await import("../inbox-desktop.js");
const { QuickReplies } = await import("../replies.js");
const { readyToSend, runtimeSend } = await import("../runtime-cli.js");

const CLI = "33c41124-baa5-4535-944e-803e82d86ccc", [acct] = ACCOUNTS;
const transcript = `/home/test/${acct.claudeDir}/projects/-w-app/${CLI}.jsonl`;
let root;
beforeEach(() => {
  resetFake();
  root = realpathSync(mkdtempSync(join(tmpdir(), "relevo-desktop-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function inbox(sessions) {
  fake.stored[DESKTOP] = sessions;
  fake.spaces = [{ id: "sp-app", name: "app", folder: "/w/app", machine: null }];
  const box = new Inbox(), cx = fakeCx();
  box.init({}, cx);
  await flush();
  return { box, cx, row: (id) => { box.sel = `dk-${id}`; return box.render(cx); } };
}
const session = (more) => ({ id: "local_1", cli: CLI, title: "Bridge", project: "app", cwd: "/w/app", state: "blocked", at: Math.floor(Date.now() / 1000) - 5, needs: "Approve", ...more });

test("only a session whose transcript is in one of your accounts goes on here", async () => {
  assert.equal(accountFromTranscript(transcript, ACCOUNTS, "/home/test"), acct.key);
  assert.equal(accountFromTranscript(`/home/test/.claude-other/projects/a/${CLI}.jsonl`, ACCOUNTS, "/home/test"), null);
  const { box, row } = await inbox([session({ account: acct.key, transcript }), session({ id: "local_2" })]);
  for (const act of ["pull", "reply", "open"]) assert.ok(find(row("local_1"), `dk-${act}-local_1`), act);
  for (const act of ["pull", "reply", "fork"]) assert.equal(find(row("local_2"), `dk-${act}-local_2`), null, act);
  assert.ok(find(row("local_2"), "dk-open-local_2"));
  box.close();
});

test("Pull here opens a copy and settles the row; Fork… offers only the accounts that can take the copy", async () => {
  const { box, cx, row } = await inbox([session({ account: acct.key, model: "claude-fable-5-1", transcript })]);
  click(find(row("local_1"), "dk-fork-local_1"), cx);
  fake.props = { ...fake.overlays.at(-1).props, overlay: "ov" };
  assert.equal(fake.props.transcript, transcript);
  assert.equal(fake.props.model, "claude-fable-5-1");
  const popup = new Handoff();
  popup.init({}, fakeCx());
  await flush();
  assert.ok(popup.rows().length > 1);
  assert.ok(popup.rows().every((r) => r.leaving || r.how === "same conversation"));
  popup.close();
  box.close();
});

test("Pull here settles the row only once its copy runs, and says so when it waits or never reports", async () => {
  for (const [status, title] of [["idle", null], ["blocked", `app is waiting for a response in Bridge · ${acct.letter}`], [null, "app hasn't reported yet"]]) {
    resetFake();
    const { box, cx, row } = await inbox([session({ account: acct.key, transcript })]), start = Promise.withResolvers();
    let opened;
    sends(forkDesktop, { openTab: async (tab) => { opened = tab; await start.promise; return "t-dk"; }, record: async () => status && { address: "t-dk", status }, sleep: async () => {} });
    click(find(row("local_1"), "dk-pull-local_1"), cx);
    assert.match(text(row("local_1")), /Opening…/);
    assert.equal(find(row("local_1"), "dk-pull-local_1"), null);
    start.resolve();
    await until(() => !copying("local_1"));
    await flush();
    assert.deepEqual(opened.argv.slice(-3), ["--resume", CLI, "--fork-session"]);
    assert.deepEqual([fake.notices.at(-1)?.title ?? null, fake.notices.at(-1)?.action], [title, undefined]);
    assert.equal(Boolean(box.addressed["desktop:local_1"]), status === "idle");
    assert.ok(find(row("local_1"), "dk-pull-local_1") || status === "idle");
    box.close();
  }
});

test("a copy whose Reviews closed at once still starts, blocks a second one, and settles its session when it runs", async () => {
  for (const act of ["pull", "reply"]) {
    resetFake();
    const listed = [session({ account: acct.key, transcript })], { box, cx, row } = await inbox(listed), start = Promise.withResolvers();
    let opened = 0;
    sends(forkDesktop, { openTab: async () => { opened++; await start.promise; return "t-dk"; }, record: async () => ({ address: "t-dk", status: "working" }) });
    await readyToSend();
    if (act === "pull") {
      click(find(row("local_1"), "dk-pull-local_1"), cx);
      assert.ok(fake.execs.some((line) => line.includes("fork-desktop")), "started with the click");
    }
    else {
      box.startDesktopReply(listed[0], cx);
      box.dkReply.set_value("Go on");
      box.sendDesktopReply(cx);
      await until(() => opened);
    }
    box.close();
    cx.dispose();
    await until(() => opened);
    fake.files = {};
    const again = await inbox(listed);
    assert.match(text(again.row("local_1")), /(Opening|Sending)…/);
    for (const other of ["pull", "reply"]) assert.equal(find(again.row("local_1"), `dk-${other}-local_1`), null);
    pullDesktopSession("local_1", again.cx);
    start.resolve();
    await until(() => fake.runs.some(([name]) => name.startsWith("relevo.outcome-")));
    await flush();
    await tellHandoff(outcome()[0].id, fakeCx());
    assert.equal(opened, 1);
    assert.equal(copying("local_1"), null);
    again.box.publishSettled();
    assert.ok(isSettled(listed[0], again.box.addressed), act);
    again.box.close();
  }
});

test("a reply typed while its session is being pulled stays in its field", async () => {
  const s = session({ account: acct.key, transcript }), { box, cx } = await inbox([s]);
  box.startDesktopReply(s, cx);
  box.dkReply.set_value("Ship it");
  fake.stored[COPYING] = { local_1: { says: "Opening…", at: Date.now() } };
  box.sendDesktopReply(cx);
  await flush();
  assert.deepEqual([box.dkReplying, box.dkReply.value()], ["local_1", "Ship it"]);
  assert.equal(fake.execs.some((line) => line.includes("fork-desktop")), false);
  fake.stored[COPYING].local_1.at -= 200000;
  assert.equal(copying("local_1"), null, "one whose process never told ends too");
  box.close();
});

test("a pull whose view closed is told by the copy that listens, with no message to copy", () => {
  const end = { kind: "pull", name: "app", tab: "Bridge · P" };
  assert.equal(pullNotice(end).title, "app continues in Bridge · P");
  assert.equal(pullNotice({ ...end, error: "It stopped midway", unconfirmed: true }).title, "Check if app opened here");
  assert.deepEqual([pullNotice({ ...end, error: "No tab" }).title, pullNotice({ ...end, error: "No tab" }).action], ["app did not open here", undefined]);
});

test("after a Desktop session's copy starts, there is no agent here to close", () => {
  const end = { terminal: "desktop:local_1", tab: "app · P", next: { address: "t2" }, at: Date.now() };
  assert.equal(handoffNotice(end, "Personal").action, undefined);
  assert.ok(handoffNotice({ ...end, terminal: "t1" }, "Personal").action);
});

test("a reply the runtime could not send comes back to the field", async () => {
  const { box, cx, row } = await inbox([session({ account: acct.key, transcript })]);
  fake.exec = (_cmd, args) => (String(args.at(-1)).includes("fork-desktop") ? { code: 1, stdout: JSON.stringify({ error: "No tab" }) } : null);
  click(find(row("local_1"), "dk-reply-local_1"), cx);
  assert.ok(find(row("local_1"), "dk-reply-field-local_1"));
  box.dkReply.set_value("Ship it");
  box.sendDesktopReply(cx);
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(fake.notices.at(-1).body, "No tab");
  assert.deepEqual([box.dkReplying, box.dkReply.value()], ["local_1", "Ship it"]);
  assert.equal(box.addressed["desktop:local_1"], undefined);
  box.close();
});

// The process that sends, real but for Herdr. `host` replaces parts of it.
const appHome = () => join(root, "app");
const outcome = () => readdirSync(outcomesFolder(appHome())).map((name) => JSON.parse(readFileSync(join(outcomesFolder(appHome()), name), "utf8")));
let modes = [];
function sends(work, host = {}, { late = null } = {}) {
  modes = [];
  Object.assign(fake, { home: root, appHome: appHome() });
  // Herdr replaces the file and keeps its mode.
  fake.write = (path, body, expected) => { assert.equal(readFileSync(path, "utf8"), expected); writeFileSync(path, body); modes.push(statSync(path).mode & 0o777); };
  const real = fakeHost({ home: root, appHome: appHome(), sleep: (ms) => sleep(Math.min(ms, 5)), ...host });
  const run = async (payload) => { await late; return sendPrompt(work, { home: appHome(), userHome: root, payload, host: { ...real, ...host } }); };
  fake.exec = withProcesses({ "fork-desktop": run, "clear-and-send": run }, appHome(), (cmd, args) => (args[1]?.includes("pbcopy") ? { code: 0 } : cmd === "sh" ? { stdout: execFileSync(cmd, args, { encoding: "utf8" }) } : null));
}
const kept = () => readdirSync(join(root, ".local/state/relevo/prompts"));
const copies = () => kept().filter((name) => name.endsWith(".txt"));
const until = async (done) => { for (let i = 0; i < 200 && !done(); i++) await sleep(5); };

test("a message reaches the runtime in a private folder, never in the command, and is gone once it was sent", async () => {
  let got;
  sends(async ({ payload, prompt }) => {
    got = prompt;
    assert.doesNotMatch(JSON.stringify(payload), /secret/);
    assert.equal(statSync(join(root, ".local/state/relevo/prompts")).mode & 0o777, 0o700);
    assert.equal(statSync(join(root, ".local/state/relevo/prompts", `${payload.id}.txt`)).mode & 0o777, 0o600);
  });
  const result = await runtimeSend({ action: "fork-desktop", name: "app" }, "a secret plan");
  assert.deepEqual([got, result.error, result.told, kept(), outcome()], ["a secret plan", undefined, false, [], []]);
  assert.deepEqual(modes, [0o600]);
  assert.ok(!fake.execs.some((line) => line.includes("secret plan")));
});

test("a message that was not sent is kept a day, and its notice copies it", async () => {
  sends(async () => { throw Error("No tab"); });
  const result = await runtimeSend({ action: "fork-desktop", name: "app" }, "a secret plan");
  assert.equal(result.error, "No tab");
  const [file] = kept(), path = join(root, ".local/state/relevo/prompts", file);
  assert.equal(readFileSync(path, "utf8"), "a secret plan");
  assert.equal(sendNotice(result).action.name, `relevo.copy-message-${file.replace(".txt", "")}`);
  const cx = fakeCx();
  fake.read = (file) => (file === path ? readFileSync(path, "utf8") : null);
  await copyMessage(result.id, cx);
  assert.equal(cx.clipboard, "a secret plan");
  assert.equal(fake.notices.at(-1).title, "Message copied");
  await copyMessage("11111111-2222-4333-8444-555555555555", cx);
  assert.equal(fake.notices.at(-1).title, "That message is no longer kept");
  sweepPrompts(root);
  assert.equal(kept().length, 1);
  utimesSync(path, 1, 1);
  sweepPrompts(root);
  assert.deepEqual(kept(), []);
});

test("Quick replies closed while it clears and sends: the message still goes, and the copy that listens tells it", async () => {
  let go;
  const sent = [], late = new Promise((resolve) => { go = resolve; });
  sends(clearAndSend, { exec: async (_cmd, args) => { sent.push(args.at(-1)); return { code: 0 }; }, record: async () => ({ status: "idle" }) }, { late });
  await readyToSend();
  fake.props = { address: "t1", name: "api", coldContext: 195000, overlay: "qr" };
  const view = new QuickReplies(), cx = fakeCx();
  view.init({}, cx);
  view.clearFirst = true;
  view.send("Go on", cx);
  // Esc is a later event than Enter; by then the process has started and its file is written.
  await Promise.resolve();
  await Promise.resolve();
  view.key({ key: "escape", modifiers: {} }, cx);
  view.close();
  cx.dispose();
  go();
  await until(() => fake.runs.some(([name]) => name.startsWith("relevo.outcome-")));
  assert.deepEqual(sent, ["/clear", "Go on"]);
  assert.deepEqual([fake.notices, outcome().length], [[], 1]);
  await tellHandoff(outcome()[0].id, fakeCx());
  assert.deepEqual([fake.notices.at(-1).title, outcome()], ["Sent to api", []]);
});

test("a process killed midway is told as not sent, with its message", () => {
  const id = "33c41124-baa5-4535-944e-803e82d86ccd", dir = outcomesFolder(appHome());
  mkdirSync(dir, { recursive: true });
  let during;
  return sendPrompt(async () => { [during] = outcome(); }, { home: appHome(), userHome: root, payload: { id, name: "api" }, host: { sleep, app: async () => {} }, waitMs: 0 }).then(async (result) => {
    assert.match(result.error, /could not be saved/, "a message that never came is an error too");
    mkdirSync(join(root, ".local/state/relevo/prompts"), { recursive: true });
    writeFileSync(join(root, ".local/state/relevo/prompts", `${id}.json`), JSON.stringify("Go on"));
    await sendPrompt(async () => { [during] = outcome(); }, { home: appHome(), userHome: root, payload: { id, name: "api" }, host: { sleep, app: async () => {} } });
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(during));
    const [result2] = takeOutcomes(appHome(), id, { ownerAlive: () => false });
    assert.match(sendNotice(result2).body, /stopped midway.*copy/);
  });
});

test("a session that starts to work while you answer it keeps the field and what you typed", async () => {
  const s = session({ account: acct.key, transcript }), { box, cx, row } = await inbox([s]);
  box.startDesktopReply(s, cx);
  box.dkReply.set_value("Ship");
  fake.stored[DESKTOP] = [{ ...s, state: "working" }];
  box.navKey({ key: "x", modifiers: {} }, cx);
  // Whichever context Relevo shows.
  for (const focus of ["all", "personal", "work"]) {
    fake.stored["relevo.focus"] = focus;
    assert.ok(find(row("local_1"), "dk-reply-field-local_1"), focus);
  }
  // Gone for good: the next Reply starts from it.
  fake.stored[DESKTOP] = [];
  box.navKey({ key: "x", modifiers: {} }, cx);
  assert.equal(box.dkReplying, null);
  box.startDesktopReply(s, cx);
  assert.equal(box.dkReply.value(), "Ship");
  box.endDesktopReply(cx);
  box.startDesktopReply(s, cx);
  assert.equal(box.dkReply.value(), "", "Esc drops it");
  box.close();
});

test("a reply field whose session left the list gives the keyboard back", async () => {
  const { box, cx } = await inbox([session({ account: acct.key, transcript })]);
  box.startDesktopReply(session({ account: acct.key, transcript }), cx);
  box.navKey({ key: "x", modifiers: {} }, cx);
  assert.equal(box.dkReplying, "local_1");
  fake.stored[DESKTOP] = [];
  box.navKey({ key: "x", modifiers: {} }, cx);
  assert.equal(box.dkReplying, null);
  box.close();
});

test("a session copied to another account stays with the account Desktop writes in", async () => {
  Object.assign(fake, { home: root });
  fake.exec = (cmd, args) => (["sh", "tail"].includes(cmd) ? { stdout: execFileSync(cmd, args, { encoding: "utf8" }) } : null);
  const [a, b] = ACCOUNTS, file = (x) => join(root, x.claudeDir, "projects/-w-app", `${CLI}.jsonl`), of = async () => (await new DesktopWatch().activity([CLI])).get(CLI);
  for (const [from, to] of [[a, b], [b, a]]) {
    for (const x of [a, b]) rmSync(join(root, x.claudeDir), { recursive: true, force: true });
    mkdirSync(join(file(from), ".."), { recursive: true });
    writeFileSync(file(from), "{}\n");
    utimesSync(file(from), 1000, 1000);
    assert.ok(seedResume({ src: file(from), dir: join(file(to), ".."), id: CLI }));
    // Newer or older, the copy is never the session.
    assert.deepEqual([(await of()).account, (await of()).transcript], [from.key, file(from)]);
    // The person goes on in the copy itself: it is a session now.
    writeFileSync(file(to), "{}\n{}\n");
    assert.equal((await of()).account, to.key);
    // Two files Relevo made neither of: the one last written.
    for (const name of readdirSync(join(file(to), ".."))) if (name.startsWith(".relevo")) rmSync(join(file(to), "..", name));
    assert.equal((await of()).account, to.key);
    utimesSync(file(to), 500, 500);
    assert.equal((await of()).account, from.key);
  }
});

test("the runtime opens the copy with the reply, and refuses an id that isn't a session's", async () => {
  const opened = [], host = { openTab: async (o) => { opened.push(o); } };
  const payload = { account: acct.key, sessionId: CLI, cwd: "/w/app", title: "Bridge" };
  await forkDesktop({ payload, prompt: "Ship it with tests", host });
  assert.deepEqual([opened[0].folder, opened[0].name], ["/w/app", "app"]);
  assert.deepEqual(opened[0].argv.slice(-4), ["Ship it with tests", "--resume", CLI, "--fork-session"]);
  // Claude would read a leading dash as an option.
  await forkDesktop({ payload, prompt: "- fix the tests", host });
  assert.equal(opened[1].argv.at(-4), " - fix the tests");
  assert.throws(() => forkArgv(acct.key, "x; rm"), /Invalid session id/);
});

test("forkArgv omits CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG by default and sets it only when opted in", () => {
  const def = forkArgv(acct.key, CLI);
  assert.doesNotMatch(shellScript(def), /CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/);
  const optIn = forkArgv(acct.key, CLI, null, { accountDialog: "skip" });
  assert.match(shellScript(optIn), /^export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG="\$1"; /);
  assert.equal(shellArgs(optIn)[0], "1");
});

test("blocked Desktop Reply warns, leaves the Desktop row unsettled, and does not reopen the reply field", async () => {
  const s = session({ account: acct.key, transcript });
  const { box, cx, row } = await inbox([s]);
  sends(forkDesktop, {
    openTab: async () => "t-dk",
    record: async (addr) => (addr === "t-dk" ? { address: "t-dk", status: "blocked" } : null),
  });
  click(find(row("local_1"), "dk-reply-local_1"), cx);
  box.dkReply.set_value("Continue");
  box.sendDesktopReply(cx);
  await until(() => fake.notices.length > 0);
  await flush();
  const notice = fake.notices.at(-1);
  assert.equal(notice.title, `app is waiting for a response in Bridge · ${acct.letter}`);
  assert.equal(notice.level, "warning");
  assert.deepEqual(copies(), [`${notice.action.name.replace("relevo.copy-message-", "")}.txt`], "the message stays to copy");
  assert.equal(box.addressed["desktop:local_1"], undefined, "row stays unsettled while blocked");
  assert.equal(box.dkReplying, null, "reply field does not reopen on blocked start");
  box.close();
});

test("a Desktop Reply whose agent never reports warns, keeps the message and leaves the row", async () => {
  const s = session({ account: acct.key, transcript });
  const { box, cx, row } = await inbox([s]);
  sends(forkDesktop, {
    openTab: async () => "t-dk",
    record: async () => null,
    sleep: async () => {},
  });
  click(find(row("local_1"), "dk-reply-local_1"), cx);
  box.dkReply.set_value("Continue");
  box.sendDesktopReply(cx);
  await until(() => fake.notices.length > 0);
  await flush();
  const notice = fake.notices.at(-1);
  assert.deepEqual([notice.title, notice.level], ["app hasn't reported yet", "warning"]);
  assert.match(notice.body, /Check its tab, Bridge · .*copy your message/);
  assert.deepEqual(copies(), [`${notice.action.name.replace("relevo.copy-message-", "")}.txt`]);
  assert.equal(box.addressed["desktop:local_1"], undefined);
  box.close();
});

test("while a Desktop Reply starts its row can't start another copy, and what the session asks meanwhile still shows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const s = session({ account: acct.key, transcript }), { box, cx, row } = await inbox([s]), start = Promise.withResolvers();
  sends(forkDesktop, { openTab: async () => { await start.promise; return "t-dk"; }, record: async () => ({ address: "t-dk", status: "working" }) });
  click(find(row("local_1"), "dk-reply-local_1"), cx);
  box.dkReply.set_value("Continue");
  box.sendDesktopReply(cx);
  for (const act of ["pull", "reply", "fork"]) assert.equal(find(row("local_1"), `dk-${act}-local_1`), null, act);
  assert.match(text(row("local_1")), /Sending…/);
  t.mock.timers.setTime(Date.now() + 30000);
  const asked = { ...s, at: Math.floor(Date.now() / 1000) - 10 };
  start.resolve();
  await until(() => fake.notices.length > 0);
  await flush();
  assert.equal(fake.notices.at(-1).title, "Sent to app");
  assert.deepEqual([isSettled(s, box.addressed), isSettled(asked, box.addressed)], [true, false]);
  box.close();
});

test("a launch doesn't take the skipped account prompt of the session Herdr started from", () => {
  writeFileSync(join(root, acct.launcher), '#!/bin/sh\nprintf %s "${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG-unset}"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1" };
  // sh in place of the login shell, whose own files would change the PATH.
  const seen = (accountDialog) => {
    const argv = forkArgv(acct.key, CLI, null, { accountDialog });
    const [bin, ...rest] = argv;
    const shAt = rest.indexOf("/bin/sh");
    return execFileSync(bin, [...rest.slice(0, shAt), "/bin/sh", "-c", shellScript(argv), "sh", ...shellArgs(argv)], { env, encoding: "utf8" });
  };
  assert.deepEqual([seen("ask"), seen("skip")], ["unset", "1"]);
});

test("forkDesktop bounds started() wall-clock time so a stalled hc get settles cleanly", async () => {
  const host = {
    openTab: async () => "t-dk",
    record: () => new Promise(() => {}),
    sleep: async () => {},
  };
  const payload = { account: acct.key, sessionId: CLI, cwd: "/w/app", title: "Bridge" };
  const result = await Promise.race([
    forkDesktop({ payload, prompt: "Continue", host, startLimitMs: 30 }),
    sleep(200).then(() => "TIMEOUT"),
  ]);
  assert.notEqual(result, "TIMEOUT", "forkDesktop must bound started() well before runtimeSend timeout");
  assert.deepEqual(result, { ok: true, tab: `Bridge · ${acct.letter}`, blocked: false, unconfirmed: true });
});
