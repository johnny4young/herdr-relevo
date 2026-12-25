// A Claude Desktop session goes on in Herdr from a copy: pulled into a tab, answered, or taken by another account.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, click, flush } from "./fake/ui.mjs";
import { accountFromTranscript } from "../lib/desktop.js";
import { handoffNotice } from "../lib/handoff.js";
import { forkArgv } from "../lib/launch.js";
import { forkDesktop } from "../runtime/fork-desktop.mjs";
import { takePrompt } from "../runtime/prompt-file.mjs";

const { ACCOUNTS } = await import("../accounts.js");
const { DESKTOP } = await import("../desktop.js");
const { Handoff } = await import("../handoff.js");
const { Inbox } = await import("../inbox.js");
const { runtimeSend } = await import("../runtime-cli.js");

const CLI = "33c41124-baa5-4535-944e-803e82d86ccc", [acct] = ACCOUNTS;
const transcript = `/home/test/${acct.claudeDir}/projects/-w-app/${CLI}.jsonl`;
let root;
beforeEach(() => {
  resetFake();
  root = mkdtempSync(join(tmpdir(), "relevo-desktop-"));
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
  const { box, cx, row } = await inbox([session({ account: acct.key, transcript })]);
  click(find(row("local_1"), "dk-fork-local_1"), cx);
  fake.props = { ...fake.overlays.at(-1).props, overlay: "ov" };
  assert.equal(fake.props.transcript, transcript);
  const popup = new Handoff();
  popup.init({}, fakeCx());
  await flush();
  assert.ok(popup.rows().length > 1);
  assert.ok(popup.rows().every((r) => r.leaving || r.how === "same conversation"));
  popup.close();
  click(find(row("local_1"), "dk-pull-local_1"), cx);
  assert.deepEqual(fake.runs.at(-1)[1].argv.slice(-3), ["--resume", CLI, "--fork-session"]);
  assert.ok(box.addressed["desktop:local_1"]);
  box.close();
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
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(fake.notices.at(-1).body, "No tab");
  assert.deepEqual([box.dkReplying, box.dkReply.value()], ["local_1", "Ship it"]);
  assert.equal(box.addressed["desktop:local_1"], undefined);
  box.close();
});

test("a message reaches the runtime in a private file, never in the command, and is deleted as it is read", async () => {
  fake.home = root;
  let sent;
  fake.write = (path, body) => writeFileSync(path, body);
  fake.exec = (cmd, args) => {
    if (["sh", "chmod"].includes(cmd)) return { stdout: execFileSync(cmd, args, { encoding: "utf8" }) };
    sent = args.join(" ");
    const { promptFile } = JSON.parse(args.at(-1));
    assert.equal(statSync(promptFile).mode & 0o777, 0o600);
    assert.equal(statSync(join(promptFile, "..")).mode & 0o777, 0o700);
    assert.equal(readFileSync(promptFile, "utf8"), "a secret plan");
    // One whose panel closed before it was sent goes too.
    const left = join(promptFile, "../left");
    writeFileSync(left, "old");
    utimesSync(left, 1, 1);
    assert.equal(takePrompt(root, promptFile), "a secret plan");
    assert.deepEqual([existsSync(promptFile), existsSync(left)], [false, false]);
    return { stdout: JSON.stringify({ result: { ok: true } }) };
  };
  await runtimeSend({ action: "fork-desktop" }, "a secret plan");
  assert.doesNotMatch(sent, /secret/);
  writeFileSync(join(root, "other"), "x");
  assert.throws(() => takePrompt(root, join(root, "other")), /unsafe/);
});

test("the runtime opens the copy with the reply, and refuses an id that isn't a session's", async () => {
  const dir = join(root, ".local/state/relevo/prompts"), promptFile = join(dir, "a"), opened = [];
  mkdirSync(dir, { recursive: true });
  writeFileSync(promptFile, "Ship it with tests");
  await forkDesktop({ userHome: root, payload: { account: acct.key, sessionId: CLI, cwd: "/w/app", title: "Bridge", promptFile }, host: { openTab: async (o) => { opened.push(o); } } });
  assert.deepEqual([opened[0].folder, opened[0].name], ["/w/app", "app"]);
  assert.deepEqual(opened[0].argv.slice(-4), ["Ship it with tests", "--resume", CLI, "--fork-session"]);
  assert.throws(() => forkArgv(acct.key, "x; rm"), /Invalid session id/);
});
