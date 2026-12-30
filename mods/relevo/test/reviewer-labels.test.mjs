// What a reviewer without hooks leaves on its terminal goes when its turn or its process does.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { calls, fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";

const { clearReviewerLabels } = await import("../reviewer-labels.js");

const SID = "11111111-2222-4333-8444-555555555555";
const LEFT = { where: "app / 1", "relevo.reviewer-session": SID, "agent.account": "personal", "agent.transcript": "/t.jsonl", "agent.stop": "rate_limit", "agent.fable": "1700000000", "relevo.wait-reset": "1:1:1" };
const reviewer = ["claude", "--session-id", SID];
const term = (argv, over = {}) => ({ address: "r1", state: "live", pid: 1, foreground: argv && { pid: 7, argv }, status: null, labels: LEFT, ...over });
const shell = (argv = ["zsh", "-li"]) => term(argv, { foreground: { pid: 1, argv } });

beforeEach(resetFake);

// `now`: what Herdr answers when asked again, after the list was read.
async function cleared(k, status, now = k) {
  fake.exec = (cmd, args) => ({ code: 0, stdout: args[0] === "get" ? JSON.stringify({ ...now, status: now.status && { ...now.status, state: status } }) : "" });
  await clearReviewerLabels([{ address: k.address, status }], [k]);
  return calls(/^hc label/).map((line) => line.split(" ").slice(3).sort());
}

test("a reviewer that goes on is no longer stopped, and its account stays out of Fable", async () => {
  assert.deepEqual(await cleared(term(reviewer, { status: { app: "claude-code" } }), "working"), [["agent.stop=", "relevo.wait-reset="]]);
});

test("one at rest at its limit keeps its labels, followed by a task or not", async () => {
  assert.deepEqual(await cleared(term(reviewer), "done"), []);
  assert.deepEqual(calls(/^hc /), [], "and costs no read");
});

test("once its process ends, the tab's next agent doesn't pass for it", async () => {
  const all = ["agent.account=", "agent.fable=", "agent.stop=", "agent.transcript=", "relevo.reviewer-session=", "relevo.wait-reset="];
  for (const next of [shell(), shell(["-zsh"]), term(["codex"], { status: { app: "codex" } })]) {
    resetFake();
    assert.deepEqual(await cleared(next, "idle"), [all]);
  }
});

test("its labels wait for a slow start: the shell files, the account's launcher, and the shell that runs them", async () => {
  const wrapped = ["zsh", "-lic", '"$@"; exec "$0" -li', "zsh", "sh", "-c", "label"];
  for (const starting of [term(["zsh", "-ilc", "aws sso login && claude"]), term(["aws", "sso", "login"]), term(["bash", "-i"]), shell(wrapped), shell(["sh", "-c", "label"])]) {
    assert.deepEqual(await cleared(starting, "idle"), []);
  }
});

test("nothing is taken from a launch the list caught halfway, a process Herdr can't name, or another agent", async () => {
  assert.deepEqual(await cleared(shell(), "idle", term(reviewer)), []);
  assert.deepEqual(await cleared(term(null), "idle"), []);
  assert.deepEqual(await cleared(term(["claude"], { labels: { "agent.account": "work", "agent.stop": "rate_limit" } }), "working"), []);
});

test("the sidebar looks every few seconds, with Reviews and Runs closed", async (t) => {
  const { Sidebar } = await import("../sidebar.js");
  const k = shell(), bar = new Sidebar(), cx = fakeCx();
  t.after(() => bar.close());
  fake.terminals = [k];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "get" ? { code: 0, stdout: JSON.stringify(k) } : { code: 0, stdout: "" });
  bar.init({}, cx);
  cx.fire(3000);
  await flush();
  assert.equal(calls(/^hc label r1 relevo\.reviewer-session= /).length, 1);
});
