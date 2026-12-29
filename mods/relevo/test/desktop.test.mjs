// Desktop sessions in the Inbox, and what reaches macOS while Herdr is behind another app.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { desktopActivity, desktopChanges, desktopLink, desktopSession, isSettled, showable, toolWords } from "../lib/desktop.js";

const { Inbox } = await import("../inbox.js");
const { AgentWatch, clickCommand, prAlerts } = await import("../alerts.js");
const { DESKTOP, DesktopWatch } = await import("../desktop.js");

const NOW = 1_000_000;
const session = (over = {}) => ({ id: "local_1", title: "Fix login", project: "app", cwd: "/w/app", state: "blocked", at: NOW, needs: "Pick one", ...over });

beforeEach(() => resetFake());

test("a question keeps showing for days, a finished turn only while fresh", () => {
  const day = 86400;
  assert.equal(showable([session({ at: NOW - 3 * day })], NOW).length, 1);
  assert.equal(showable([session({ state: "review", at: NOW - 3 * day })], NOW).length, 0);
  assert.equal(showable([session({ state: "done" })], NOW).length, 0);
});

test("the first read says nothing, later ones what changed", () => {
  assert.deepEqual(desktopChanges(undefined, [session()]), []);
  assert.deepEqual(desktopChanges([session({ state: "working" })], [session()]).length, 1);
  assert.deepEqual(desktopChanges([session()], [session()]), []);
  assert.equal(desktopChanges([session({ state: "working" })], [session({ state: "review" })]).length, 1);
  assert.equal(desktopChanges([session({ state: "idle" })], [session({ state: "review" })]).length, 0);
});

test("a settled session comes back when it does something new", () => {
  const marks = { "desktop:local_1": NOW };
  assert.equal(isSettled(session(), marks), true);
  assert.equal(isSettled(session({ at: NOW + 5 }), marks), false);
  assert.equal(isSettled(session(), {}), false);
});

test("the link names the session", () => {
  assert.equal(desktopLink("local_a b"), "claude://code/continue?session=local_a%20b");
});

async function inbox() {
  const box = new Inbox(), cx = fakeCx();
  box.init({}, cx);
  await flush();
  return { box, cx, ui: () => box.render(cx) };
}

test("sessions settled in the agents list are all saved, and one that asks again later shows again", async (t) => {
  const now = Date.now() / 1000, at = Math.ceil(now) - 5;
  fake.stored[DESKTOP] = ["a", "b", "c"].map((id) => session({ id, at: now - 60 }));
  // Settled with Reviews off, before its saved marks are read.
  fake.stored["relevo.desktop.settled"] = { a: at };
  const { box, cx, ui } = await inbox();
  // Two more between polls; b has asked something else since its click.
  fake.stored["relevo.desktop.settled"] = { ...fake.stored["relevo.desktop.settled"], b: at, c: at };
  fake.stored[DESKTOP][1] = session({ id: "b", at: at + 2 });
  box.watchLive(cx);
  assert.deepEqual(fake.stored["relevo.desktop.settled"], { a: at, c: at });
  assert.deepEqual(["a", "b", "c"].map((id) => Boolean(find(ui(), `dk-${id}`))), [false, true, false]);
  await flush();
  assert.match(calls(/addressed/).at(-1), /desktop:a.*desktop:c/);
});

test("a waiting session shows in the Inbox and counts", async () => {
  fake.stored[DESKTOP] = [session({ at: Date.now() / 1000 })];
  const { ui, box } = await inbox();
  const row = find(ui(), "dk-local_1");
  assert.match(text(row), /^app now Desktop Pick one$/);
  assert.equal(row.tip, "Fix login");
  box.sel = "dk-local_1";
  assert.match(text(find(ui(), "dk-says-local_1")), /Fix login/);
  assert.equal(fake.stored["relevo.inbox.count"], 1);
});

test("Open in Desktop uses the session's link", async () => {
  fake.stored[DESKTOP] = [session({ at: Date.now() / 1000 })];
  const { ui, cx } = await inbox();
  click(find(ui(), "dk-open-local_1"), cx);
  await flush();
  assert.equal(calls(/^open claude:\/\/code\/continue\?session=local_1/).length, 1);
});

test("marking one addressed folds it and frees the count", async () => {
  fake.stored[DESKTOP] = [session({ at: Date.now() / 1000 - 60 })];
  const { ui, cx, box } = await inbox();
  assert.equal(find(ui(), "dk-settle-local_1"), null);
  box.sel = "dk-local_1";
  click(find(ui(), "dk-settle-local_1"), cx);
  await flush();
  assert.equal(find(ui(), "dk-local_1"), null);
  assert.equal(fake.stored["relevo.inbox.count"], 0);
  assert.deepEqual(Object.keys(fake.stored["relevo.desktop.settled"]), ["local_1"]);
  assert.equal(find(ui(), "leg-me"), null);
  click(find(ui(), "view-maintenance"), cx);
  assert.match(text(find(ui(), "maintenance-done")), /^1 marked addressed or landed/);
  click(find(ui(), "maintenance-done"), cx);
  click(find(ui(), "dk-local_1"), cx);
  click(find(ui(), "dk-undo-local_1"), cx);
  click(find(ui(), "view-now"), cx);
  assert.ok(find(ui(), "dk-local_1"));
  assert.equal(fake.stored["relevo.inbox.count"], 1);
  assert.deepEqual(fake.stored["relevo.desktop.settled"], {});
});

const FILE = "/home/test/Library/Application Support/Claude/claude-code-sessions/o/a/local_1.json";
const desktopFile = (over = {}) => {
  const now = Date.now();
  return JSON.stringify({ sessionId: "local_1", title: "Fix login", cwd: "/w/.herdr/worktrees/app/x", lastActivityAt: now,
    lastTurnEdgeAt: now, latestUserFrameAt: now - 1000, ...over });
};

test("the watch publishes sessions and tells of a new question", async () => {
  let mtime = 1;
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: `${mtime} ${FILE}\n` } : null);
  const now = Date.now();
  fake.files[FILE] = desktopFile({ lastTurnEdgeAt: now - 5000, latestUserFrameAt: now - 100 });
  const watch = new DesktopWatch();
  await watch.tick();
  assert.equal(fake.stored[DESKTOP][0].state, "working");
  assert.equal(fake.notices.length, 0);
  mtime = 2;
  fake.files[FILE] = desktopFile({ postTurnSummary: { status_category: "blocked", needs_action: "Pick one" } });
  await watch.tick();
  assert.equal(fake.notices[0].title, "app needs you in Claude Desktop");
  assert.equal(fake.stored[DESKTOP][0].needs, "Pick one");
});

test("a transcript's tail says what the session does now and what it said last", () => {
  const line = (...content) => JSON.stringify({ type: "assistant", message: { content } });
  const by = (model, s) => JSON.stringify({ type: "assistant", message: { model, content: [{ type: "text", text: s }] } });
  const text = (s) => ({ type: "text", text: s }), tool = (name, input) => ({ type: "tool_use", name, input });
  const tail = ['{"type":"assist', line(text("Reading the code first.")), JSON.stringify({ type: "user", message: { content: [{ type: "tool_result" }] } }),
    line(text("Now the fix."), tool("Edit", { file_path: "/w/app/src/ui.js" }))].join("\n");
  assert.deepEqual(desktopActivity(tail), { doing: "editing ui.js", said: "Now the fix.", model: null });
  assert.deepEqual(desktopActivity(line(text("All done, 882 tests pass."))), { doing: null, said: "All done, 882 tests pass.", model: null });
  assert.deepEqual(desktopActivity(""), { doing: null, said: null, model: null });
  assert.deepEqual(desktopActivity([by("opus", "One."), by("claude-fable-5-1", "Two."), by("<synthetic>", "Limit reached")].join("\n")), { doing: null, said: "Limit reached", model: "claude-fable-5-1" });
  assert.equal(desktopActivity(line(text("Both are **merged** ([#121](https://example.com/pr/121)), see `ui.js`."))).said, "Both are merged (#121), see ui.js.");
  assert.equal(toolWords(tool("Bash", { command: "npm test -- --watch=false", description: "Run the tests" })), "Run the tests");
  assert.equal(toolWords(tool("Bash", { command: "npm test" })), "running npm");
  assert.equal(toolWords(tool("AskUserQuestion", { questions: [{ question: "Which strategy?" }] })), "asks: Which strategy?");
  assert.equal(toolWords(tool("mcp__claude_ai_Notion__notion-search", {})), "using Notion");
  assert.equal(toolWords(tool("Grep", {})), "searching the code");
});

test("the watch reads each session's transcript tail, only when it changed", async () => {
  const cli = "095b22b3-52e6-4b1f-8856-0a6e66de3a2b", log = `/home/demo/.claude/projects/-w-app/${cli}.jsonl`;
  let tails = 0, logTime = 1;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1].includes("claude-code-sessions")) return { stdout: `1 ${FILE}\n` };
    if (cmd === "sh") return { stdout: args.includes(cli) ? `${logTime} ${log}\n` : "" };
    if (cmd === "tail") { tails += 1; return { stdout: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Opened a PR." }] } }) }; }
    return null;
  };
  fake.files[FILE] = desktopFile({ cliSessionId: cli, postTurnSummary: { status_category: "review_ready" } });
  const watch = new DesktopWatch();
  await watch.tick();
  assert.equal(fake.stored[DESKTOP][0].said, "Opened a PR.");
  await watch.tick();
  assert.equal(tails, 1);
  logTime = 2;
  await watch.tick();
  assert.equal(tails, 2);
});

test("an unchanged file isn't read again", async () => {
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: `5 ${FILE}\n` } : null);
  let reads = 0;
  fake.read = (path) => {
    reads += 1;
    return path === FILE ? desktopFile() : null;
  };
  const watch = new DesktopWatch();
  await watch.tick();
  await watch.tick();
  assert.equal(reads, 1);
});

test("a session's state comes from its file", () => {
  const now = Date.now(), at = (over) => desktopSession(JSON.parse(desktopFile(over)), now)?.state;
  assert.equal(at({ postTurnSummary: { status_category: "review_ready" } }), "review");
  assert.equal(at({ postTurnSummary: { status_category: "completed" } }), "done");
  assert.equal(at({}), "idle");
  assert.equal(at({ lastTurnEdgeAt: now - 5000, latestUserFrameAt: now - 100 }), "working");
  const old = now - 3600000;
  assert.equal(at({ lastActivityAt: old, lastTurnEdgeAt: old - 5000, latestUserFrameAt: old }), "idle");
  assert.equal(at({ isArchived: true }), undefined);
  assert.equal(desktopSession(JSON.parse(desktopFile()), now).project, "app");
});

test("with Herdr behind another app an alert also goes to macOS", async () => {
  fake.window = { active: false };
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #1", repo: "acme/app" }], () => "all");
  await flush();
  assert.equal(calls(/^osascript /).length, 1);
});

test("with Herdr in front the toast is enough", async () => {
  fake.window = { active: true };
  prAlerts([{ kind: "ci-failed", title: "CI failed · app #1", repo: "acme/app" }], () => "all");
  await flush();
  assert.equal(calls(/^osascript /).length, 0);
  assert.equal(fake.notices.length, 1);
});

test("an agent that starts asking reaches macOS once", async () => {
  fake.window = { active: false };
  const set = (status) => {
    fake.agents = [{ address: "t1", status, pane: "p1", tab_name: "fix", space_name: "app" }];
  };
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  const watch = new AgentWatch();
  set("working");
  watch.tick();
  set("blocked");
  watch.tick();
  watch.tick();
  await flush();
  assert.equal(calls(/^osascript /).length, 1);
  assert.match(calls(/^osascript /)[0], /fix needs you/);
});

test("Reviews keeps Desktop requests without the redundant summary tiles", async () => {
  fake.stored[DESKTOP] = [session({ at: Date.now() / 1000 })];
  const { ui } = await inbox();
  assert.equal(find(ui(), "inbox-summary"), null);
  assert.ok(find(ui(), "dk-local_1"));
});

test("a click runs the alert's own Herdr command, quoted for the shell", () => {
  assert.equal(clickCommand("/a b/herdr-app", { name: "agent.focus", args: { terminal: "t1" } }),
    "'/a b/herdr-app' do agent.focus '{\"terminal\":\"t1\"}'");
  assert.equal(clickCommand("/x/herdr-app", { name: "relevo.panel-inbox" }), "'/x/herdr-app' do relevo.panel-inbox");
  assert.equal(clickCommand("/x/herdr-app", { name: "bad; rm" }), null);
  assert.equal(clickCommand(null, { name: "relevo.panel-inbox" }), null);
});

test("with terminal-notifier a banner brings Herdr forward and focuses the agent, and goes once it's answered", async () => {
  fake.window = { active: false };
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: "/opt/bin/terminal-notifier\n/opt/bin/herdr-app\n" } : null);
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  const set = (status) => { fake.agents = [{ address: "t1", status, pane: "p1", tab_name: "fix", space_name: "app" }]; };
  const watch = new AgentWatch();
  set("working");
  watch.tick();
  set("blocked");
  watch.tick();
  await flush();
  const shown = calls(/^\/opt\/bin\/terminal-notifier -title/)[0];
  assert.match(shown, /-activate dev\.herdr\.app/);
  assert.match(shown, /-execute '\/opt\/bin\/herdr-app' do agent\.focus/);
  assert.match(shown, /-group relevo-t1/);
  set("working");
  watch.tick();
  await flush();
  assert.equal(calls(/terminal-notifier -remove relevo-t1/).length, 1);
});

test("Desktop questions need you; sessions ready for review sit under READY, outside the count", async () => {
  const now = Date.now() / 1000;
  fake.stored[DESKTOP] = [session({ at: now }), session({ id: "local_2", state: "review", at: now }), session({ id: "local_3", state: "review", at: now })];
  const { box, cx } = await inbox();
  const ui = box.render(cx);
  assert.equal(text(find(ui, "leg-me")), "NEEDS ME 1");
  assert.equal(text(find(ui, "leg-ready")), "READY 2");
  assert.ok(find(ui, "dk-local_2")); assert.ok(find(ui, "dk-local_3"));
  // gh answers nothing here, so the PR read's error row leads the list.
  assert.deepEqual(box.nav.map((n) => n.id).filter((id) => !id.startsWith("error-")), ["dk-local_1", "dk-local_2", "dk-local_3"]);
  assert.equal(fake.stored["relevo.inbox.count"], 1);
});
