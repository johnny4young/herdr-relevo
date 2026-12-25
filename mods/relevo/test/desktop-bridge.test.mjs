// Regression tests for the Claude Desktop Bridge: transcript/account metadata, mandatory --fork-session pull,
// inline reply via private 0600 prompt file, account fork handoff, and graceful degradation without CLI UUID.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { accountFromTranscript, desktopActivity } from "../lib/desktop.js";
import { forkDesktop } from "../runtime/fork-desktop.mjs";

const { ACCOUNTS, forkResumeArgv } = await import("../accounts.js");
const { DESKTOP } = await import("../desktop.js");
const { Inbox } = await import("../inbox.js");
const { pullDesktopSession } = await import("../inbox-desktop.js");

const CLI_UUID = "33c41124-baa5-4535-944e-803e82d86ccc";
let tempHome = null;

beforeEach(() => {
  resetFake();
  tempHome = mkdtempSync(join(tmpdir(), "relevo-dk-bridge-"));
});

afterEach(() => {
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  tempHome = null;
});

test("accountFromTranscript matches account claudeDir and desktopActivity extracts model & context", () => {
  const first = ACCOUNTS[0];
  const transcript = `/home/u/${first.claudeDir}/projects/-w-app/${CLI_UUID}.jsonl`;
  assert.equal(accountFromTranscript(transcript, ACCOUNTS, "/home/u"), first.key);
  assert.equal(accountFromTranscript("/other/path.jsonl", ACCOUNTS, "/home/u"), null);

  const line = JSON.stringify({
    type: "assistant",
    message: {
      model: "claude-opus-4-6",
      usage: { input_tokens: 1200, cache_creation_input_tokens: 3000, cache_read_input_tokens: 180000 },
      content: [{ type: "text", text: "Ready to merge." }],
    },
  });
  const act = desktopActivity(line);
  assert.equal(act.model, "claude-opus-4-6");
  assert.equal(act.context, 184200);
  assert.equal(act.said, "Ready to merge.");
});

test("forkResumeArgv always includes --fork-session and rejects invalid session ids", () => {
  const argv = forkResumeArgv(ACCOUNTS[0].key, CLI_UUID);
  assert.ok(argv.some((a) => String(a).includes("--fork-session")));
  assert.ok(argv.includes(CLI_UUID));
  assert.throws(() => forkResumeArgv(ACCOUNTS[0].key, "not-a-uuid"), /Invalid session id/);
});

test("Desktop card exposes Pull here, Reply, and Fork when cli UUID exists, and degrades gracefully without it", async () => {
  const now = Math.floor(Date.now() / 1000);
  const acct = ACCOUNTS[0];
  const withCli = {
    id: "local_bridge", cli: CLI_UUID, account: acct.key,
    transcript: `/home/test/${acct.claudeDir}/projects/-w-app/${CLI_UUID}.jsonl`,
    title: "Bridge test", project: "app", cwd: "/w/app", state: "blocked", at: now, needs: "Approve plan",
  };
  const noCli = {
    id: "local_nocli", cli: null, title: "Old session", project: "app", cwd: "/w/app", state: "blocked", at: now - 5, needs: "Question",
  };
  fake.stored[DESKTOP] = [withCli, noCli];
  fake.spaces = [{ id: "sp-app", name: "app", folder: "/w/app", machine: null }];

  const box = new Inbox(), cx = fakeCx();
  box.init({}, cx);
  await flush();
  box.sel = "dk-local_bridge";
  let tree = box.render(cx);
  assert.ok(find(tree, "dk-pull-local_bridge"));
  assert.ok(find(tree, "dk-reply-local_bridge"));
  assert.ok(find(tree, "dk-fork-local_bridge"));

  // Clicking Reply opens the inline input on the Desktop card.
  click(find(tree, "dk-reply-local_bridge"), cx);
  tree = box.render(cx);
  assert.ok(find(tree, "dk-reply-field-local_bridge"));

  // Clicking Fork opens the Handoff overlay preloaded with source: "desktop".
  click(find(tree, "dk-fork-local_bridge"), cx);
  assert.equal(fake.overlays.at(-1).props.role, "handoff");
  assert.equal(fake.overlays.at(-1).props.source, "desktop");
  assert.equal(fake.overlays.at(-1).props.transcript, withCli.transcript);

  // Without cli UUID, only Desktop + Settle show (no Pull/Reply/Fork).
  box.sel = "dk-local_nocli";
  tree = box.render(cx);
  assert.equal(find(tree, "dk-pull-local_nocli"), null);
  assert.equal(find(tree, "dk-reply-local_nocli"), null);
  assert.equal(find(tree, "dk-fork-local_nocli"), null);
  assert.match(text(find(tree, "dk-open-local_nocli")), /Desktop/);

  // Pull here opens a forked tab in the repo space and requests settle.
  assert.equal(pullDesktopSession(withCli), true);
  assert.equal(fake.runs.at(-1)[0], "tab.new");
  assert.ok(fake.runs.at(-1)[1].argv.some((a) => String(a).includes("--fork-session")));
  assert.equal(fake.stored["relevo.settle.ask"]?.id, "local_bridge");
  box.close();
});

test("runtime forkDesktop reads & deletes private 0600 prompt file and opens forked tab", async () => {
  const promptsDir = join(tempHome, ".local/state/relevo/prompts");
  mkdirSync(promptsDir, { recursive: true, mode: 0o700 });
  const promptFile = join(promptsDir, "reply-1.txt");
  writeFileSync(promptFile, "Ship it with tests", { mode: 0o600 });

  const opened = [];
  const host = {
    openTab: async (opts) => { opened.push(opts); return "t-forked"; },
  };
  const res = await forkDesktop({
    userHome: tempHome,
    payload: { account: ACCOUNTS[0].key, sessionId: CLI_UUID, cwd: "/w/app", project: "app", title: "Bridge", promptFile },
    host,
  });
  assert.equal(res.ok, true);
  assert.equal(res.terminal, "t-forked");
  assert.equal(existsSync(promptFile), false, "private prompt file is deleted immediately after reading");
  assert.equal(opened.length, 1);
  assert.ok(opened[0].argv.includes("--fork-session"));
  assert.ok(opened[0].argv.includes("Ship it with tests"));
});
