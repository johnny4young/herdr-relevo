// While runs are open, the Inbox asks the coordinator CLI now and then to come back if it died.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";

const { Inbox } = await import("../inbox.js");
const { needsEngine } = await import("../lib/engine.js");
beforeEach(resetFake);

const wakes = () => fake.execs.filter((l) => l.includes('"action":"wake"')).length;

test("runs still open ask for the coordinator at most once a minute; none open, or paused, never", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.workflowEngine = { enabled: true };
  inbox.workflowTasks = [{ id: "a", state: "running", attempts: [{ state: "running" }] }];
  inbox.wakeEngine(cx); inbox.wakeEngine(cx); await flush();
  assert.equal(wakes(), 1);
  inbox.wokeAt = 0; inbox.workflowEngine = { enabled: false }; inbox.wakeEngine(cx); await flush();
  assert.equal(wakes(), 1, "paused");
  inbox.workflowEngine = { enabled: true }; inbox.workflowTasks = [{ id: "a", state: "accepted" }]; inbox.wakeEngine(cx); await flush();
  assert.equal(wakes(), 1, "nothing open");
});

test("work needs the coordinator while an attempt is out or work waits to start", () => {
  assert.equal(needsEngine([{ state: "running", attempts: [] }]), true);
  assert.equal(needsEngine([{ state: "blocked", attempts: [{ state: "running" }] }]), true);
  assert.equal(needsEngine([{ state: "ready", paused: true }]), false);
  assert.equal(needsEngine([{ state: "cancelled", attempts: [{ state: "running" }] }]), false);
  assert.equal(needsEngine([{ state: "planned", messages: [{ status: "queued" }] }]), true);
  const stopped = { state: "running", attempts: [{ state: "running", checksRun: "stopped" }] };
  assert.deepEqual([needsEngine([{ ...stopped, paused: true }]), needsEngine([stopped])], [false, true]);
  assert.equal(needsEngine([]), false);
});

test("a task whose reviewer failed to open does not keep the coordinator awake, even with a queued message", () => {
  const failed = {
    state: "needs_review",
    paused: false,
    reviewLater: { account: "codex", label: "Codex" },
    reviewer: null,
    reviewerOpenError: "Codex did not start",
    messages: [{ status: "queued" }],
    attempts: [{ state: "reported" }],
  };
  assert.equal(needsEngine([failed]), false);
  assert.equal(needsEngine([{ ...failed, reviewerOpenError: null }]), true);
  assert.equal(needsEngine([{ ...failed, reviewer: { address: "r1", label: "Codex" }, reviewerOpenError: null }]), true);
});

test("the run state is read whole past readTextFile's 1 MiB, and nothing runs when there is no state", async () => {
  const { readRunState } = await import("../runtime-cli.js");
  fake.read = () => { throw Error("over 1 MiB"); };
  fake.exec = (cmd) => (cmd === "cat" ? { code: 0, stdout: '{"tasks":[]}' } : null);
  assert.equal(await readRunState("12"), '{"tasks":[]}');
  for (const answer of [{ code: 1, stderr: "cat: Operation not permitted" }, { code: 0, stdout: "" }]) {
    fake.exec = (cmd) => (cmd === "cat" ? answer : null);
    await assert.rejects(readRunState("12"), /could not be read/, "a state that can't be read is not an empty one");
  }
  fake.read = () => null; fake.execs = [];
  assert.equal(await readRunState(null), null);
  assert.deepEqual(fake.execs, []);
});
