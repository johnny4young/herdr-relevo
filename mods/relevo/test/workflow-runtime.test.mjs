import "./fake/git-env.mjs";
import { test } from "node:test";
import { setImmediate, setTimeout, clearTimeout } from "node:timers";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { attemptDue, changeOf, checkoutBusy, createRuntime, slotWait } from "../runtime/coordinator.mjs";
import { EventEmitter } from "node:events";
import { creditSleep, serve } from "../runtime/cli.mjs";
import { linkedDecision } from "../lib/goal-workflow.js";
import { acquireOwned, transaction } from "../runtime/store.mjs";
import { runChecks } from "../runtime/evidence.mjs";
import { reviewerOpening } from "../lib/engine.js";

async function fixture({ sendCode = 0, checkCode = 0, maxRounds = 3, checksImpl: injectedChecks, fingerprintImpl: injectedFingerprint, onSend, wake, ...more } = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "relevo-runtime-"));
  const home = path.join(base, "home"), root = path.join(base, "repo");
  fs.mkdirSync(home); fs.mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "."], { cwd: root }); execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));
  const sends = [], interrupts = [];
  const actorStatuses = new Map();
  const runCommand = async ([, ...args]) => {
    if (args[0] === "get" && actorStatuses.get(args[2]) === "gone") return { code: 3, stdout: JSON.stringify({ error: { kind: "not_found", message: "no terminal" } }) };
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: actorStatuses.get(args[2]) ?? "idle" }, cwd: root, turn: 1 }) };
    if (args[0] === "send") { sends.push(args); await onSend?.(args); return { code: sendCode, stdout: "", stderr: sendCode ? "offline" : "" }; }
    if (args[0] === "interrupt") { interrupts.push(args[1]); return { code: 0, stdout: "" }; }
    throw new Error(`unexpected hc ${args[0]}`);
  };
  let now = Date.parse("2026-01-02T03:04:05Z");
  let revision = "checkout-r1";
  const runtime = createRuntime({ ...more, home, userHome: home, runCommand, wake, clock: () => now++, fingerprintImpl: injectedFingerprint ?? (async () => revision),
    checksImpl: injectedChecks ?? (async () => [{ argv: ["npm", "test"], code: checkCode, stdout: "", stderr: "" }]) });
  const task = { goalId: "g1", title: "Example task", criteria: "Expected behavior", root,
    executor: { address: "exec-agent", label: "Executor" }, reviewer: { address: "review-agent", label: "Reviewer" },
    checks: [["npm", "test"]], maxRounds, maxMinutes: 10 };
  const created = await runtime.command({ action: "create", task });
  const taskId = created.result.taskId;
  // The state keeps only a hash; the token travels in the prompt sent to the agent.
  const tokenFor = (attempt) => sends.map((args) => args.at(-1)).find((text) => text.includes(attempt.id))?.match(/"token":"([^"]+)"/)?.[1] ?? attempt.token;
  const report = (role, status, summary, attemptOverride, extra = {}) => {
    const current = runtime.read().tasks.find((t) => t.id === taskId), attempt = attemptOverride ?? current.attempts.at(-1);
    const reports = path.join(home, "relevo-workflow", "reports"); fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, `${attempt.id}.json`), JSON.stringify({ attemptId: attempt.id, token: tokenFor(attempt), status, summary, ...extra }));
    return attempt;
  };
  return { base, home, root, runtime, taskId, report, tokenFor, sends, interrupts, setActorStatus(address, status) { actorStatuses.set(address, status); }, setRevision(value) { revision = value; }, setNow(value) { now = value; }, get now() { return now; } };
}

test("executor checks reviewer and explicit human acceptance complete the task", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "running"); assert.equal(f.sends.length, 1);
  f.report("executor", "completed", "Implementation complete"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "running");
  await f.runtime.tick(); assert.equal(f.runtime.read().tasks[0].attempts.at(-1).role, "reviewer");
  f.report("reviewer", "completed", "Reviewed; criteria met"); await f.runtime.tick();
  let current = f.runtime.read().tasks[0]; assert.equal(current.state, "needs_you");
  await f.runtime.command({ action: "decide", taskId: f.taskId, outcome: "accept", revision: current.revision });
  assert.equal(f.runtime.read().tasks[0].state, "accepted");
  const question = { id: "g1", decision: "Accept the result?", decisionLink: { taskId: f.taskId, question: "Accept the result?" } };
  assert.equal(linkedDecision(question, f.runtime.read().tasks).state, "resolved");
});

test("accepting a prerequisite automatically dispatches its already-started dependent task", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const definition = { goalId: 'g1', title: 'Follow-up', criteria: 'Expected follow-up', root: f.root,
    executor: { address: 'exec-agent' }, reviewer: { address: 'review-agent' }, dependsOn: [f.taskId] };
  const child = (await f.runtime.command({ action: 'create', task: definition })).result.taskId;
  const unstarted = (await f.runtime.command({ action: 'create', task: { ...definition, title: 'Later unstarted work' } })).result.taskId;
  await f.runtime.command({ action: 'start', taskId: child });
  await f.runtime.tick(); assert.equal(f.sends.length, 0, 'waits for acceptance');
  await f.runtime.command({ action: 'start', taskId: f.taskId }); await f.runtime.tick();
  f.report('executor', 'completed', 'Implemented'); await f.runtime.tick();
  f.report('reviewer', 'completed', 'Reviewed'); await f.runtime.tick();
  const parent = f.runtime.read().tasks.find((task) => task.id === f.taskId);
  const before = f.sends.length;
  await f.runtime.command({ action: 'decide', taskId: f.taskId, outcome: 'accept', revision: parent.revision });
  await f.runtime.tick();
  assert.equal(f.sends.length, before + 1);
  assert.equal(f.runtime.read().tasks.find((task) => task.id === child).state, 'running');
  assert.equal(f.runtime.read().tasks.find((task) => task.id === unstarted).state, 'planned');
});

test("nested Codex done status is eligible and uses hc's idle send guard", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  f.setActorStatus("exec-agent", "done");
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "running");
  assert.equal(f.sends[0].includes("--if"), false, "hc rejects --if done; normal send uses its permission-prompt guard");
});

test("send uncertainty blocks automatic redispatch and restart reconciliation prevents duplicates", async (t) => {
  const f = await fixture({ sendCode: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "blocked"); assert.equal(f.sends.length, 1);
  await assert.rejects(f.runtime.command({ action: "resume", taskId: f.taskId }), /uncertain/);
  f.runtime.recover(); await f.runtime.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.runtime.read().tasks[0].attempts.length, 1);
});

test("uncertain follow-up delivery is never automatically resent", async (t) => {
  const f = await fixture({ sendCode: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "message", taskId: f.taskId, text: "One-shot update", mode: "now" });
  assert.equal(f.runtime.read().tasks[0].messages[0].status, "uncertain");
  await f.runtime.tick(); await f.runtime.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.runtime.read().tasks[0].messages[0].status, "uncertain");
});

test("an uncertain attempt reserves its checkout and agent from another task", async (t) => {
  const f = await fixture({ sendCode: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const task = { goalId: "g1", title: "Second task", criteria: "Expected outcome", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, checks: [["npm", "test"]] };
  const second = (await f.runtime.command({ action: "create", task })).result.taskId;
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  await f.runtime.command({ action: "start", taskId: second }); await f.runtime.tick();
  const doc = f.runtime.read();
  assert.equal(f.sends.length, 1);
  assert.equal(doc.tasks.find((item) => item.id === second).state, "ready", "waits instead of being blocked");
  assert.equal(doc.tasks.find((item) => item.id === second).error, null);
});

test("configured skills queue bounded prompts and reject unknown skill names", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await assert.rejects(f.runtime.command({ action: "skill", taskId: f.taskId, skill: "unknown-skill" }), /configured skill/);
  await f.runtime.command({ action: "skill", taskId: f.taskId, skill: "fix-ci", mode: "queue" });
  const message = f.runtime.read().tasks[0].messages[0];
  assert.equal(message.status, "queued");
  assert.match(message.text, /configured skill "fix-ci"/);
  assert.match(message.text, /grants no tools or permissions/);
});

test("queued follow-up cannot starve a ready reviewer", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  f.setActorStatus("review-agent", "working"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "needs_review");
  await f.runtime.command({ action: "message", taskId: f.taskId, text: "Please note the follow-up", mode: "queue" });
  f.setActorStatus("review-agent", "idle"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).role, "reviewer");
});

test("send-now follow-up cannot run the executor during an active reviewer attempt", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).role, "reviewer");
  const sendsBeforeFollowup = f.sends.length;
  await f.runtime.command({ action: "message", taskId: f.taskId, text: "Change it now", mode: "now" });
  assert.equal(f.sends.length, sendsBeforeFollowup);
  assert.equal(f.runtime.read().tasks[0].messages[0].status, "queued");
});

test("stale checkout revision prevents human acceptance", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  f.report("reviewer", "completed", "Looks good"); await f.runtime.tick();
  const pending = f.runtime.read().tasks[0];
  f.setRevision("checkout-r2");
  await assert.rejects(f.runtime.command({ action: "decide", taskId: f.taskId, outcome: "accept", revision: pending.revision }), /stale/);
  assert.equal(f.runtime.read().tasks[0].state, "needs_you");
});

test("reviewer findings at the attempt cap block further correction dispatch", async (t) => {
  const f = await fixture({ maxRounds: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Done"); await f.runtime.tick();
  f.report("reviewer", "changes_requested", "The empty state needs an explanation"); await f.runtime.tick();
  const task = f.runtime.read().tasks[0];
  assert.equal(task.state, "blocked");
  assert.match(task.error, /No attempts left/);
  assert.equal(task.round, 1);
  assert.equal(f.sends.length, 2);
});

test("reviewer corrections get one bounded executor retry and require the current revision", async (t) => {
  const f = await fixture({ maxRounds: 2 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Initial work"); await f.runtime.tick();
  f.report("reviewer", "changes_requested", "Fix the empty state"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "running");
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).role, "executor");
  f.report("executor", "completed", "Correction applied");
  f.setActorStatus("review-agent", "working"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "needs_review");
  f.setRevision("changed-before-review"); f.setActorStatus("review-agent", "idle"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "blocked");
  assert.match(f.runtime.read().tasks[0].error, /Checkout changed after checks/);
});

test("a second reviewer correction exhausts the bounded retry budget", async (t) => {
  const f = await fixture({ maxRounds: 2 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Initial work"); await f.runtime.tick();
  f.report("reviewer", "changes_requested", "First finding"); await f.runtime.tick();
  f.report("executor", "completed", "First correction"); await f.runtime.tick();
  f.report("reviewer", "changes_requested", "Second finding"); await f.runtime.tick();
  const task = f.runtime.read().tasks[0];
  assert.equal(task.state, "blocked");
  assert.match(task.error, /No attempts left/);
  assert.equal(task.round, 2);
  assert.deepEqual(task.attempts.filter((attempt) => attempt.role === "executor").map((attempt) => attempt.tests), [{ passed: 1, total: 1 }, { passed: 1, total: 1 }], "each attempt keeps its own test count");
});

test("a stuck run tries once more in place, with what to fix, and a long prompt is kept whole", async (t) => {
  const f = await fixture({ maxRounds: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await assert.rejects(f.runtime.command({ action: "retry", taskId: f.taskId, text: "Fix it" }), /Only a stuck run/);
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Initial work"); await f.runtime.tick();
  f.report("reviewer", "changes_requested", "First finding"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "blocked");
  await assert.rejects(f.runtime.command({ action: "retry", taskId: f.taskId, text: " " }), /what the next try should fix/);
  const ask = `Fix these findings.\n\n${"1. [major] a.js:3 — It leaks. ".repeat(300)}`;
  assert.ok(ask.length > 4000);
  await f.runtime.command({ action: "retry", taskId: f.taskId, text: ask });
  const task = f.runtime.read().tasks[0];
  assert.deepEqual([task.state, task.maxRounds, task.error, task.decisions.at(-1).outcome], ["ready", 2, null, "retry"]);
  await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).role, "executor", "the same writer, in the same checkout");
  const sent = f.sends.at(-1).at(-1);
  assert.ok(sent.includes(ask.trim()), "the request reaches the writer whole");
});

test("a failed required check at the attempt cap blocks acceptance and further dispatch", async (t) => {
  const f = await fixture({ checkCode: 1, maxRounds: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Done"); await f.runtime.tick();
  const task = f.runtime.read().tasks[0];
  assert.equal(task.state, "blocked");
  assert.match(task.error, /No attempts left/);
  assert.equal(task.checksResult[0].code, 1);
  assert.equal(task.attempts.length, 1);
  assert.deepEqual(task.attempts[0].tests, { passed: 0, total: 1 });
});

test("human requested changes route the next attempt to the executor", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Done"); await f.runtime.tick();
  f.report("reviewer", "completed", "Reviewed"); await f.runtime.tick();
  const pending = f.runtime.read().tasks[0];
  await f.runtime.command({ action: "decide", taskId: f.taskId, outcome: "changes", text: "Clarify empty state", revision: pending.revision });
  await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).role, "executor");
  assert.match(f.sends.at(-1).at(-1), /Requested corrections: Clarify empty state/);
});

test("a stale member makes a decision batch leave every selected task untouched", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const second = (await f.runtime.command({ action: "create", task: { goalId: "g1", title: "Second task", criteria: "Expected outcome", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" } } })).result.taskId;
  transaction(f.home, (doc) => {
    doc.tasks[0].state = "needs_you"; doc.tasks[0].revision = "checkout-r1";
    const other = doc.tasks.find((item) => item.id === second); other.state = "needs_you"; other.revision = "stale-revision";
  });
  await assert.rejects(f.runtime.command({ action: "batch", ids: [f.taskId, second], outcome: "accept", preview: false,
    revisions: { [f.taskId]: "checkout-r1", [second]: "stale-revision" } }), /stale/);
  const tasks = f.runtime.read().tasks;
  assert.deepEqual(tasks.map((item) => item.state), ["needs_you", "needs_you"]);
  assert.deepEqual(tasks.map((item) => item.decisions), [[], []]);
});

test("timeout interrupts once, requires explicit reconciliation, and ignores a late old report", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const old = f.runtime.read().tasks[0].attempts.at(-1);
  f.setActorStatus("exec-agent", "working");
  f.setNow(Date.parse(old.at) + 11 * 60_000); await f.runtime.tick(); await f.runtime.tick();
  assert.deepEqual(f.interrupts, ["exec-agent"]);
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).timedOut, true);
  await assert.rejects(f.runtime.command({ action: "resume", taskId: f.taskId }), /uncertain/);
  await assert.rejects(f.runtime.command({ action: "reconcile", taskId: f.taskId, attemptId: old.id, confirmStopped: false }), /explicitly confirm/);
  f.setActorStatus("exec-agent", "idle");
  await f.runtime.command({ action: "reconcile", taskId: f.taskId, attemptId: old.id, confirmStopped: true });
  await f.runtime.command({ action: "resume", taskId: f.taskId }); await f.runtime.tick();
  const next = f.runtime.read().tasks[0].attempts.at(-1); assert.notEqual(next.id, old.id);
  f.report("executor", "completed", "Late report", old);
  await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).id, next.id);
  assert.equal(f.runtime.read().tasks[0].state, "running");
  assert.equal(f.sends.length, 2);
});

for (const action of ['pause', 'stop']) test(`${action} during dispatch preparation preserves the task without sending or consuming a round`, async (t) => {
  let started, release, armed = false;
  const preparing = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const f = await fixture({ fingerprintImpl: async () => { if (armed) { started(); await gate; } return 'checkout-r1'; } });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: 'start', taskId: f.taskId });
  armed = true;
  const dispatching = f.runtime.tick(); await preparing;

  await f.runtime.command({ action, taskId: f.taskId });
  release(); await dispatching;

  const task = f.runtime.read().tasks[0];
  assert.equal(task.state, 'ready');
  assert.equal(task.paused, true);
  assert.equal(task.error, null);
  assert.equal(task.round, 0);
  assert.equal(task.attempts.length, 0);
  assert.equal(f.sends.length, 0);
  await f.runtime.command({ action: 'resume', taskId: f.taskId }); await f.runtime.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.runtime.read().tasks[0].round, 1);
});

test('stopping required checks preserves the report and resumes validation without another implementation round', { timeout: 20_000 }, async (t) => {
  let started, runs = 0;
  const checking = new Promise((resolve) => { started = resolve; });
  const f = await fixture({ maxRounds: 1, checksImpl: async (_root, _checks, { signal }) => {
    runs++;
    if (runs > 1) return [{ code: 0, stdout: '', stderr: '' }];
    started();
    return await new Promise((resolve) => signal.addEventListener('abort', () => resolve([{ code: 'cancelled' }]), { once: true }));
  } });
  // A failed assertion must not leave a file watcher keeping this process alive.
  t.after(() => { f.runtime.stopChecks(); fs.rmSync(f.base, { recursive: true, force: true }); });
  await f.runtime.command({ action: 'start', taskId: f.taskId }); await f.runtime.tick();
  const attempt = f.report('executor', 'completed', 'Implementation complete');
  const collecting = f.runtime.tick(); await checking;

  await f.runtime.command({ action: 'stop' }); await collecting;

  const task = f.runtime.read().tasks[0];
  assert.equal(task.state, 'running');
  assert.equal(task.paused, true);
  assert.equal(task.error, null);
  assert.deepEqual(task.checksResult, []);
  assert.equal(task.attempts[0].state, 'running');
  assert.equal(task.attempts[0].id, attempt.id);
  await f.runtime.command({ action: 'resume', taskId: f.taskId }); await f.runtime.tick();
  const resumed = f.runtime.read().tasks[0];
  assert.equal(runs, 2);
  assert.equal(resumed.round, 1);
  assert.equal(resumed.attempts[0].id, attempt.id);
  assert.equal(resumed.attempts[0].state, 'reported');
  assert.equal(resumed.attempts.at(-1).role, 'reviewer');
  assert.equal(f.sends.length, 2, 'one executor and one reviewer, with no implementation retry');
});

// Holds back the state folder's file events; the returned function delivers them, and an uncalled one loses them.
function holdStateEvents(t) {
  const originalWatch = fs.watch, held = [];
  fs.watch = (directory, ...rest) => {
    if (path.basename(String(directory)) !== "relevo-workflow") return originalWatch(directory, ...rest);
    const watcher = originalWatch(directory, (...event) => { held.push(() => rest.at(-1)(...event)); });
    watcher.unref();
    return watcher;
  };
  t.after(() => { fs.watch = originalWatch; });
  return () => { for (const deliver of held.splice(0)) deliver(); };
}
const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
const until = async (done, ms) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (done()) return true; await new Promise((resolve) => setTimeout(resolve, 25)); }
  return done();
};

const SECRETS = ".local/state/relevo/secrets";
// Runs the task's checks: `prepare` changes it once its writer is done.
async function toChecks(f, prepare) {
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  await prepare?.();
  const results = () => f.runtime.read().tasks.find((x) => x.id === f.taskId).checksResult ?? [];
  for (let i = 0; i < 200 && !results().length; i++) { await f.runtime.tick(); await new Promise((resolve) => setTimeout(resolve, 50)); }
  return results();
}

test("a run's check gets its own repository's secrets and no more, whatever started the coordinator", { timeout: 120_000 }, async (t) => {
  const cli = path.join(import.meta.dirname, "../runtime/secret-cli.mjs");
  const terminal = (over) => ({ state: "live", labels: {}, ...over });
  const starts = {
    "a panel": [null, {}],
    "a terminal that ended": ["t2", {}],
    "an agent's terminal": ["t2", { t2: terminal({ status: { app: "claude-code" }, foreground: { pid: 2, cwd: "other", argv: ["claude"] } }) }],
  };
  for (const [from, [parent, above]] of Object.entries(starts)) {
    // This process stands for the coordinator.
    const checksImpl = (root, checks, options) => runChecks(root, checks, { ...options, env: { ...process.env, HOME: f.home, HC_TERMINAL_ID: "t1",
      PATH: `${f.base}:${process.env.PATH}`, RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: path.join(f.home, "vault.json") } });
    const f = await fixture({ checksImpl }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    const other = path.join(f.base, "other"); execFileSync("git", ["init", "-q", other]);
    fs.writeFileSync(path.join(f.base, "hc"), `#!/bin/sh\ncat '${f.base}'/"$3.json"\n`, { mode: 0o755 });
    const argv = ["node", "/opt/relevo/mods/relevo/runtime/cli.mjs", "--home", f.home, "serve"];
    const terms = { ...above, t1: terminal({ pid: process.pid, parent, argv, foreground: { pid: process.pid, cwd: f.base, argv } }) };
    for (const [id, term] of Object.entries(terms)) {
      if (term.foreground.cwd === "other") term.foreground.cwd = other;
      fs.writeFileSync(path.join(f.base, `${id}.json`), JSON.stringify(term));
    }
    fs.writeFileSync(path.join(f.home, "vault.json"), JSON.stringify({ "repo:repo::OWN": "fake-own", "repo:other::OTHER": "fake-other" }), { mode: 0o600 });
    const links = path.join(f.home, SECRETS, "links.json"), entry = (dir, scope) => [fs.realpathSync(dir), { origin: null, scopes: [scope] }];
    fs.mkdirSync(path.dirname(links), { recursive: true });
    fs.writeFileSync(links, JSON.stringify(Object.fromEntries([entry(f.root, "repo:repo"), entry(other, "repo:other")])));
    const secret = (...args) => [process.execPath, cli, ...args];
    transaction(f.home, (doc) => { doc.tasks[0].checks = [
      secret("run", "OWN", "--", process.execPath, "-e", "console.log(process.env.OWN.length)"),
      ["sh", "-c", `cd '${other}' && RELEVO_REPO=other "$0" "$1" list; true`, process.execPath, cli],
      secret("list", "--repo", "other"),
      ...(parent ? [] : [["set", "OWN"], ["rm", "OWN"], ["names"], ["ask", "NEW", "--why", "x"], ["cancel", "NEW"]].map((args) => secret(...args))),
    ]; });
    const results = (await toChecks(f)).map((c) => [c.argv[2], c.code, c.code === 0 ? c.stdout : c.stderr]);
    assert.deepEqual(results.slice(0, 2).map(([, code, out]) => [code, out]), [[0, "8\n"], [0, "OWN\trepo:repo\n"]], from);
    assert.match(results[2][2], /This check works in repo and cannot use secrets for other/, from);
    for (const [name, code, err] of results.slice(3)) assert.match(`${code} ${err}`, /^1 A run's check can only use relevo-secret list and run\./, `${name}, ${from}`);
    assert.deepEqual(fs.readdirSync(path.join(f.home, SECRETS, "checks")), [], "no record outlives its check");
  }
});

test("a check's repository is the one Relevo recorded for its run, not the folder it runs in", { timeout: 120_000 }, async (t) => {
  const { prepareSnapshotReview, prepareWorktree } = await import("../runtime/worktree.mjs");
  const shapes = {
    "in place": async () => ({}),
    "a run's worktree": async (f) => { const wt = await prepareWorktree({ root: f.root, title: "one", home: f.home }); return { root: wt.path, worktree: wt }; },
    "a second opinion on one": async (f) => {
      const wt = await prepareWorktree({ root: f.root, title: "two", home: f.home }), snap = await prepareSnapshotReview({ root: wt.path, home: f.home, base: wt.base });
      transaction(f.home, (doc) => { doc.tasks.push({ ...doc.tasks[0], id: "the-run", state: "needs_you", root: wt.path, worktree: wt }); });
      return { root: snap.path, reviewSource: wt.path, reviewBase: snap.base };
    },
    "a second opinion on a worktree that is gone": async (f) => {
      const tree = path.join(f.base, "gone"); execFileSync("git", ["worktree", "add", "-q", "--detach", tree], { cwd: f.root });
      const snap = await prepareSnapshotReview({ root: tree, home: f.home });
      execFileSync("git", ["worktree", "remove", tree], { cwd: f.root });
      return { root: snap.path, reviewSource: tree, reviewBase: snap.base, kept: snap.path };
    },
    "a pull request": async (f) => {
      const tree = path.join(f.base, "pr-7"); execFileSync("git", ["worktree", "add", "-q", "--detach", tree], { cwd: f.root });
      return { root: tree, pr: { url: "https://github.com/me/app/pull/7", number: 7, headRef: "feat/x", clone: f.root, isCrossRepository: false } };
    },
  };
  const pr = shapes["a pull request"];
  for (const [from, isCrossRepository] of [["a fork", true], ["nobody knows where", undefined]]) {
    shapes[`a pull request from ${from}`] = async (f) => { const over = await pr(f); return { ...over, pr: { ...over.pr, isCrossRepository }, kept: undefined }; };
  }
  for (const [name, shape] of Object.entries(shapes)) {
    let kept;
    const f = await fixture({ refreshSnapshotImpl: async () => null, checksImpl: async (_root, _checks, { started }) => {
      const ended = started(process.pid), file = path.join(f.home, SECRETS, "checks", `${process.pid}.json`);
      kept = [JSON.parse(fs.readFileSync(file, "utf8")), fs.statSync(file).mode & 0o777]; ended();
      return [{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }];
    } });
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    let folder;
    await toChecks(f, async () => {
      const over = await shape(f); folder = "kept" in over ? over.kept : f.root; delete over.kept;
      transaction(f.home, (doc) => { Object.assign(doc.tasks[0], over, { repoSlug: "acme/repo" }); });
    });
    const { coordinator, ...repo } = kept[0];
    assert.deepEqual([repo, coordinator.pid, kept[1]], [folder ? { at: { folder: fs.realpathSync(folder), root: fs.realpathSync(f.root), git: null }, now: null, slug: "acme/repo" } : { fork: true }, process.pid, 0o600], name);
  }
});

for (const action of ["cancel", "stop"]) test(`a ${action} whose file event is lost still stops the processes of the checks`, { timeout: 30_000 }, async (t) => {
  holdStateEvents(t);
  let pids = [], settled = false;
  const checksImpl = (root, checks, options) => runChecks(root, checks, { ...options, env: process.env }).finally(() => { settled = true; });
  const f = await fixture({ checksImpl });
  t.after(() => { f.runtime.stopChecks(); for (const pid of pids) if (!gone(pid)) process.kill(pid, "SIGKILL"); fs.rmSync(f.base, { recursive: true, force: true }); });
  const pidFile = path.join(f.base, "pids");
  // Both ignore SIGTERM, so only the group's SIGKILL ends them.
  transaction(f.home, (doc) => { doc.tasks[0].checks = [["sh", "-c", `trap '' TERM; sleep 60 & echo $$ $! > "${pidFile}"; wait`]]; });
  const other = createRuntime({ home: f.home, runCommand: async () => ({ code: 0, stdout: "" }), fingerprintImpl: async () => "checkout-r1" });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  const collecting = f.runtime.tick();
  assert.ok(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"), 10_000), "the check must start");
  pids = fs.readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
  assert.equal(pids.length, 2); await collecting;

  await other.command({ action, taskId: f.taskId });
  assert.ok(await until(() => settled && pids.every(gone), 6000), "the check's whole process group must end");
});

test("a stop whose file event comes after the resume still ends the old checks before new ones start", { timeout: 20_000 }, async (t) => {
  const deliver = holdStateEvents(t), order = [];
  let started;
  const checking = new Promise((resolve) => { started = resolve; });
  const f = await fixture({ maxRounds: 1, checksImpl: async (_root, _checks, { signal }) => {
    order.push("start");
    if (order.length > 1) return [{ code: 0, stdout: "", stderr: "" }];
    started();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    order.push("end");
    return [{ code: "cancelled" }];
  } });
  t.after(() => { f.runtime.stopChecks(); fs.rmSync(f.base, { recursive: true, force: true }); });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  const collecting = f.runtime.tick(); await checking;
  // With no event yet, only this timer keeps the process alive until the tick answers.
  const alive = setTimeout(() => {}, 15_000); t.after(() => clearTimeout(alive));
  await f.runtime.command({ action: "stop" });
  await f.runtime.command({ action: "resume", taskId: f.taskId });
  await collecting; await f.runtime.tick(); deliver();

  assert.deepEqual(order, ["start", "end", "start"]);
  const task = f.runtime.read().tasks[0];
  assert.equal(task.attempts[0].state, "reported");
  assert.equal(task.error, null);
});

// The coordinator's loop around a fixture's state, with no timer of its own to notice what a lost event hides.
function serveFixture(t, f, checksImpl, options = {}) {
  const processRef = new EventEmitter();
  const serving = serve(f.home, { processRef, eventWatch: () => ({ close() {} }), intervalMs: 60_000, ...options,
    runtimeFactory: ({ home, wake }) => createRuntime({ home, wake, checksImpl, fingerprintImpl: async () => "checkout-r1",
      runCommand: async () => ({ code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd: f.root, turn: 1 }) }) }) });
  t.after(async () => { processRef.emit("SIGTERM"); await serving; fs.rmSync(f.base, { recursive: true, force: true }); });
  return { processRef, serving, lock: path.join(f.home, "relevo-workflow", "engine.lock") };
}
const opinion = async (f) => (await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Second opinion", criteria: "Is it right?", root: f.root,
  executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, checks: [["npm", "test"]], reviewOnly: true } })).result.taskId;

test("with every file event lost, a second opinion's checks run again after a stop and a resume", { timeout: 20_000 }, async (t) => {
  const originalWatch = fs.watch;
  fs.watch = () => ({ close() {}, on() {} }); t.after(() => { fs.watch = originalWatch; });
  const f = await fixture(); let runs = 0;
  const id = await opinion(f), task = () => f.runtime.read().tasks.find((x) => x.id === id);
  serveFixture(t, f, async (_root, _checks, { signal }) => {
    if (++runs > 1) return [{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }];
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return [{ code: "cancelled" }];
  });
  assert.ok(await until(() => runs === 1, 5000), "the checks must start");
  await f.runtime.command({ action: "stop" });
  await f.runtime.command({ action: "resume", taskId: id });
  assert.ok(await until(() => task().state !== "ready", 5000), `still ${task().state}/${task().nextRole} after ${runs} run(s)`);
  assert.equal(runs, 2); assert.equal(task().checksResult[0].code, 0);
  assert.ok(f.runtime.read().events.some((event) => event.taskId === id && event.type === "Checks observed"));
});

test("one failed read of the state doesn't stop healthy checks", { timeout: 20_000 }, async (t) => {
  holdStateEvents(t);
  let signal, finish;
  const f = await fixture({ checksImpl: (_root, _checks, options) => new Promise((resolve) => {
    signal = options.signal; finish = () => resolve([{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }]);
    signal.addEventListener("abort", () => resolve([{ code: "cancelled" }]), { once: true });
  }) });
  const originalRead = fs.readFileSync;
  t.after(() => { fs.readFileSync = originalRead; f.runtime.stopChecks(); fs.rmSync(f.base, { recursive: true, force: true }); });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete"); await f.runtime.tick();
  let failures = 0, later = 0;
  fs.readFileSync = (file, ...rest) => {
    if (path.basename(String(file)) === "state.json" && failures++ === 0) throw Object.assign(Error("too many open files"), { code: "EMFILE" });
    if (path.basename(String(file)) === "state.json") later++;
    return originalRead(file, ...rest);
  };
  assert.ok(await until(() => signal.aborted || later > 0, 6000), "the state must be read again");
  fs.readFileSync = originalRead;
  assert.equal(signal.aborted, false);
  finish(); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts[0].state, "reported");
});

test("starting another task doesn't restart the checks of a stopped one", { timeout: 20_000 }, async (t) => {
  let runs = 0;
  const f = await fixture({ checksImpl: async (_root, _checks, { signal }) => {
    if (++runs > 1) return [{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }];
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return [{ code: "cancelled" }];
  } });
  t.after(() => { f.runtime.stopChecks(); fs.rmSync(f.base, { recursive: true, force: true }); });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete"); await f.runtime.tick();
  const other = (await f.runtime.command({ action: "create", task: { goalId: "g1", title: "Other", criteria: "x", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, dependsOn: [f.taskId] } })).result.taskId;
  await f.runtime.command({ action: "stop" });
  await f.runtime.command({ action: "start", taskId: other });
  await f.runtime.tick(); await f.runtime.tick();
  assert.equal(runs, 1); assert.equal(f.runtime.read().tasks[0].paused, true);
  await f.runtime.command({ action: "resume", taskId: f.taskId }); await f.runtime.tick();
  assert.equal(runs, 2); assert.equal(f.runtime.read().tasks[0].attempts[0].state, "reported");
});

// Runs in checkouts of their own, each with its two agents: `exec-<name>` and `review-<name>`.
async function crew(t, checksImpl, names = ["a", "b", "c"]) {
  const f = await fixture(), ids = {}, roots = {}, sends = [], interrupts = [], closed = new Set(), working = new Set(), answers = new Map();
  for (const name of names) {
    roots[name] = path.join(f.base, `repo-${name}`);
    execFileSync("git", ["clone", "-q", f.root, roots[name]]);
  }
  const runCommand = async ([, ...args]) => {
    if (args[0] === "send") { sends.push(args); return { code: 0, stdout: "" }; }
    if (args[0] === "interrupt") { interrupts.push(args[1]); return { code: 0, stdout: "" }; }
    if (answers.has(args[2])) return answers.get(args[2]);
    if (closed.has(args[2])) return { code: 3, stdout: JSON.stringify({ error: { kind: "not_found" } }) };
    return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: working.has(args[2]) ? "working" : "idle" }, cwd: roots[args[2].split("-")[1]], turn: 1 }) };
  };
  const runtime = createRuntime({ home: f.home, runCommand, checksImpl, fingerprintImpl: async () => "checkout-r1" });
  const task = (name) => runtime.read().tasks.find((x) => x.id === ids[name]);
  const add = async (name, agents = name) => {
    ids[name] = (await runtime.command({ action: "create", start: true, task: { goalId: "g1", title: `Run ${name}`, criteria: "x", root: roots[agents],
      executor: { address: `exec-${agents}` }, reviewer: { address: `review-${agents}` }, checks: [["npm", "test"]], maxMinutes: 10 } })).result.taskId;
  };
  const report = (name) => {
    const { id } = task(name).attempts.at(-1), token = sends.map((args) => args.at(-1)).find((text) => text.includes(id)).match(/"token":"([^"]+)"/)[1];
    const reports = path.join(f.home, "relevo-workflow", "reports"); fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, `${id}.json`), JSON.stringify({ attemptId: id, token, status: "completed", summary: "Done" }));
  };
  t.after(() => { runtime.stopChecks(); fs.rmSync(f.base, { recursive: true, force: true }); });
  return { f, runtime, runCommand, task, add, report, interrupts, closed, working, answers, command: (action, name) => runtime.command({ action, ...(name ? { taskId: ids[name] } : {}) }) };
}
const passing = [{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }];
// Checks of each checkout hang until aborted the first time, and pass after that.
const hangOnce = (runs = {}) => ({ runs, checksImpl: async (root, _checks, { signal }) => {
  const name = path.basename(root).split("-")[1];
  runs[name] = (runs[name] ?? 0) + 1;
  if (runs[name] > 1) return passing;
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  return [{ code: "cancelled" }];
} });

test("paused runs whose agents finish still run their checks and free their slots", { timeout: 20_000 }, async (t) => {
  const c = await crew(t, async () => passing);
  await c.add("a"); await c.add("b"); await c.runtime.tick(); await c.add("c"); await c.runtime.tick();
  assert.match(c.task("c").waitsFor, /free slot/);
  await c.command("pause", "a"); await c.command("pause", "b"); c.report("a"); c.report("b");
  await c.runtime.tick(); await c.runtime.tick();
  assert.deepEqual(["a", "b", "c"].map((name) => c.task(name).state), ["needs_review", "needs_review", "running"]);
  c.closed.add("exec-a"); await c.runtime.tick();
  assert.equal(c.task("a").error, null);
  await c.command("resume", "a"); assert.equal(c.task("a").paused, false);
});

test("runs whose checks a stop ended free their slots, survive a closed terminal and check again on resume", { timeout: 20_000 }, async (t) => {
  const { runs, checksImpl } = hangOnce(), c = await crew(t, checksImpl);
  await c.add("a"); await c.add("b"); await c.runtime.tick(); c.report("a"); c.report("b"); await c.runtime.tick();
  assert.deepEqual(runs, { a: 1, b: 1 });
  await c.command("stop"); await c.add("c"); await c.runtime.tick();
  assert.equal(c.task("c").state, "running", c.task("c").waitsFor);
  c.closed.add("exec-a"); await c.runtime.tick();
  assert.equal(c.task("a").error, null); assert.deepEqual(runs, { a: 1, b: 1 });
  await c.command("resume", "a"); await c.runtime.tick();
  assert.equal(runs.a, 2); assert.equal(c.task("a").attempts[0].state, "reported"); assert.equal(c.task("a").attempts.length, 2);
  assert.equal(c.task("b").paused, true); assert.equal(runs.b, 1);
});

test("a stopped run keeps its checkout until it is resumed, so another run's work never joins its review", { timeout: 20_000 }, async (t) => {
  const { runs, checksImpl } = hangOnce(), c = await crew(t, checksImpl, ["a"]);
  await c.add("a"); await c.runtime.tick(); c.report("a"); await c.runtime.tick();
  // Started at once: its checks may still be ending.
  await c.command("stop"); await c.add("next", "a"); await c.runtime.tick();
  assert.equal(c.task("next").attempts.length, 0);
  assert.match(c.task("next").waitsFor, /^Waits for “Run a”, whose checks were stopped.*Resume or cancel/);
  await c.command("resume", "a"); await c.runtime.tick();
  assert.equal(runs.a, 2); assert.equal(c.task("a").attempts[0].state, "reported");
});

test("cancelling a stopped run frees its checkout once its checks have ended, with no interrupt", { timeout: 20_000 }, async (t) => {
  let end;
  const c = await crew(t, async () => { await new Promise((resolve) => { end = resolve; }); return passing; }, ["a"]);
  await c.add("a"); await c.runtime.tick(); c.report("a"); await c.runtime.tick();
  await c.command("stop"); await c.command("cancel", "a"); await c.add("next", "a"); await c.runtime.tick();
  assert.deepEqual([c.task("a").state, c.task("a").error, c.interrupts.length], ["cancelled", null, 0]);
  assert.equal(c.task("next").attempts.length, 0); assert.match(c.task("next").waitsFor, /^Waits for the checks of “Run a” to end/);
  end(); await new Promise((resolve) => setTimeout(resolve, 20)); await c.runtime.tick();
  assert.equal(c.task("next").state, "running", c.task("next").waitsFor);
});

test("a resumed run waits while its agent does more work for it, but not for another run", { timeout: 20_000 }, async (t) => {
  const { runs, checksImpl } = hangOnce(), c = await crew(t, checksImpl, ["a"]);
  await c.add("a"); await c.runtime.tick(); c.report("a"); await c.runtime.tick(); await c.command("stop");
  transaction(c.f.home, (doc) => { doc.tasks.find((x) => x.id === c.task("a").id).attempts[0].at = "2020-01-01T00:00:00.000Z"; });
  c.working.add("exec-a"); await c.command("resume", "a"); await c.runtime.tick();
  assert.equal(runs.a, 1, "its agent is writing the checkout");
  assert.deepEqual([c.task("a").error, c.interrupts.length], [null, 0], "more work is not the old attempt running late");
  await c.command("cancel", "a");
  assert.equal(c.task("a").attempts[0].delivery, "uncertain", "a working agent is not proof it stopped");
  await c.add("next", "a"); await c.runtime.tick();
  assert.match(c.task("next").waitsFor, /^Waits for “Run a”, cancelled.*Reconcile/);

  const d = hangOnce(), other = await crew(t, d.checksImpl, ["a"]);
  await other.add("a"); await other.runtime.tick(); other.report("a"); await other.runtime.tick(); await other.command("stop");
  transaction(other.f.home, (doc) => { doc.tasks.push({ ...doc.tasks.find((x) => x.id === other.task("a").id), id: "elsewhere", root: other.f.root, paused: false,
    attempts: [{ ...other.task("a").attempts[0], id: "its-attempt", checksRun: undefined }] }); });
  other.working.add("exec-a"); await other.command("resume", "a"); await other.runtime.tick();
  assert.equal(d.runs.a, 2);
});

for (const action of ["pause", "stop"]) test(`a run past its limit after a ${action} doesn't keep the coordinator ticking`, { timeout: 20_000 }, async (t) => {
  const { checksImpl } = hangOnce(), c = await crew(t, action === "stop" ? checksImpl : async () => passing);
  await c.add("a"); await c.runtime.tick();
  if (action === "pause") await c.command("pause", "a");
  c.report("a"); if (action === "stop") { await c.runtime.tick(); await c.command("stop"); }
  transaction(c.f.home, (doc) => { doc.engine.enabled = true; doc.tasks.find((x) => x.id === c.task("a").id).attempts[0].at = new Date(Date.now() - 3600_000).toISOString(); });
  let ticks = 0;
  const processRef = new EventEmitter();
  const serving = serve(c.f.home, { processRef, eventWatch: () => ({ close() {} }), intervalMs: 20, runtimeFactory: ({ home, wake }) => {
    const runtime = createRuntime({ home, wake, checksImpl: async () => passing, fingerprintImpl: async () => "checkout-r1", runCommand: c.runCommand });
    return { ...runtime, tick: () => { ticks++; return runtime.tick(); } };
  } });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  processRef.emit("SIGTERM"); await serving;
  assert.ok(ticks <= 5, `${ticks} ticks in 1.5 s`);
  assert.equal(c.task("a").error, null);
});

test("a resume that comes while the coordinator ends its checks starts the work again", { timeout: 20_000 }, async (t) => {
  const f = await fixture(); let runs = 0, aborted = false;
  const id = await opinion(f), task = () => f.runtime.read().tasks.find((x) => x.id === id);
  const { serving, lock } = serveFixture(t, f, async (_root, _checks, { signal }) => {
    if (++runs > 1) return passing;
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    aborted = true; await new Promise((resolve) => setTimeout(resolve, 600));
    return [{ code: "cancelled" }];
  }, { intervalMs: 50 });
  let over = false; void serving.then(() => { over = true; });
  assert.ok(await until(() => runs === 1, 5000), "the checks must start");
  await new Promise((resolve) => setTimeout(resolve, 700));
  await f.runtime.command({ action: "stop" });
  assert.ok(await until(() => aborted, 5000)); await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(lock), true);
  await f.runtime.command({ action: "resume", taskId: id });
  assert.ok(await until(() => task().state !== "ready", 5000), `still ${task().state} after ${runs} run(s)`);
  assert.deepEqual([runs, over, fs.existsSync(lock)], [2, false, true]);
});

test("a coordinator that would start again leaves the work to one that already took the lock", { timeout: 20_000 }, async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const id = await opinion(f), dir = path.join(f.home, "relevo-workflow"), lock = path.join(dir, "engine.lock");
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  let coordinators = 0, taken = null;
  const work = { engine: { enabled: true }, tasks: [{ id, state: "ready", attempts: [] }] };
  const errors = { guard: "guard", unsafe: "unsafe", incomplete: "incomplete", held: "held" };
  await serve(f.home, { processRef: new EventEmitter(), eventWatch: () => ({ close() {} }), check: () => true, runtimeFactory: () => {
    coordinators++;
    return { recover() {}, tick: async () => {}, read: () => {
      if (fs.existsSync(lock) && !taken) return { engine: { enabled: false }, tasks: [] };
      // The old one has just released it, and the command that resumed the run starts another first.
      taken ??= acquireOwned(dir, "engine", { errors });
      return work;
    } };
  } });
  assert.ok(taken, "the state must be read again after the release");
  assert.equal(coordinators, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token, taken.token);
});

test("a resumed run checks its work when its agent's terminal has finished", { timeout: 20_000 }, async (t) => {
  const { runs, checksImpl } = hangOnce(), c = await crew(t, checksImpl, ["a"]);
  await c.add("a"); await c.runtime.tick(); c.report("a"); await c.runtime.tick(); await c.command("stop");
  c.answers.set("exec-a", { code: 0, stdout: JSON.stringify({ state: "finished", exit: 0 }) });
  await c.command("resume", "a"); await c.runtime.tick();
  assert.equal(runs.a, 2); assert.equal(c.task("a").attempts[0].state, "reported");
});

const live = (status) => ({ code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: status } }) });
for (const [name, answer, reason] of [
  ["waits for a permission answer", live("blocked"), "Waits for exec-a, which needs a permission answer."],
  ["got more work", live("working"), "Waits for exec-a to finish more work."],
  ["shows another state", live("starting"), "Waits for exec-a, which is starting."],
  ["can't be read", { code: 1, stdout: "", stderr: "timed out" }, "Waits for exec-a: its terminal could not be read."],
]) test(`a resumed run says why it waits when its agent ${name}, then goes on`, { timeout: 20_000 }, async (t) => {
  const { runs, checksImpl } = hangOnce(), c = await crew(t, checksImpl, ["a"]);
  await c.add("a"); await c.runtime.tick(); c.report("a"); await c.runtime.tick(); await c.command("stop");
  c.answers.set("exec-a", answer);
  await c.command("resume", "a"); await c.runtime.tick();
  assert.equal(runs.a, 1); assert.equal(c.task("a").state, "running"); assert.equal(c.task("a").waitsFor, reason);
  c.answers.clear(); await c.runtime.tick();
  assert.equal(runs.a, 2); assert.equal(c.task("a").attempts[0].state, "reported"); assert.notEqual(c.task("a").waitsFor, reason);
});

test("the coordinator's timer picks up a resume whose wake was lost, and then rests", { timeout: 20_000 }, async (t) => {
  const f = await fixture(); let checks = 0, ticks = 0;
  const id = await opinion(f), processRef = new EventEmitter(), originalWatch = fs.watch;
  await f.runtime.command({ action: "pause", taskId: id });
  fs.watch = () => ({ close() {}, on() {} });
  const serving = serve(f.home, { processRef, eventWatch: () => ({ close() {} }), intervalMs: 30, runtimeFactory: ({ home, wake }) => {
    const runtime = createRuntime({ home, wake, checksImpl: async () => { checks++; return passing; }, fingerprintImpl: async () => "checkout-r1",
      runCommand: async () => ({ code: 0, stdout: JSON.stringify({ state: "live", status: "working", cwd: f.root, turn: 1 }) }) });
    return { ...runtime, tick: () => { ticks++; return runtime.tick(); } };
  } });
  t.after(async () => { fs.watch = originalWatch; processRef.emit("SIGTERM"); await serving; fs.rmSync(f.base, { recursive: true, force: true }); });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await f.runtime.command({ action: "resume", taskId: id });
  assert.ok(await until(() => checks === 1, 3000), "the checks must start");
  // A slow machine takes longer to get there: wait for the ticks to stop, then watch that they stay stopped.
  let seen = ticks, since = Date.now();
  assert.ok(await until(() => { if (ticks !== seen) { seen = ticks; since = Date.now(); } return Date.now() - since >= 500; }, 8000), "the coordinator must come to rest");
  const before = ticks; await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(ticks, before, "a wait that changes nothing causes no ticks");
});

for (const borrowed of [false, true]) test(`a second opinion goes to its reviewer once its ${borrowed ? "borrowed results are read" : "one-second checks end"}`, { timeout: 20_000 }, async (t) => {
  const f = await fixture(), id = await opinion(f), task = () => f.runtime.read().tasks.find((x) => x.id === id);
  if (borrowed) transaction(f.home, (doc) => {
    const other = doc.tasks.find((x) => x.id === f.taskId); other.state = "needs_you"; other.checksResult = passing;
    doc.tasks.find((x) => x.id === id).checksFrom = f.taskId;
  });
  serveFixture(t, f, async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); return passing; });
  assert.ok(await until(() => task().attempts.length === 1, 5000), `still ${task().state} with no reviewer`);
  assert.equal(task().attempts[0].role, "reviewer"); assert.equal(task().checksResult.length, 1);
});

for (const [name, stuck] of [["until its stopped checks have ended", false], ["no longer than its limit when they never end", true]])
  test(`a stopping coordinator holds its lock ${name}`, { timeout: 20_000 }, async (t) => {
    const f = await fixture(); let ended = false, started = false;
    await opinion(f);
    const { processRef, serving, lock } = serveFixture(t, f, async (_root, _checks, { signal }) => {
      started = true;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      await new Promise((resolve) => stuck || setTimeout(resolve, 400));
      ended = true;
      return [{ code: "cancelled" }];
    }, { checksEndMs: stuck ? 600 : 10_000 });
    assert.ok(await until(() => started, 5000), "the checks must start");
    // Past the tick that started them, so only the checks can hold the lock.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const at = Date.now(); processRef.emit("SIGTERM");
    assert.equal(fs.existsSync(lock), true, "the checkout is still in use");
    await serving;
    assert.equal(ended, !stuck); assert.equal(fs.existsSync(lock), false);
    assert.ok(Date.now() - at < 3000);
  });

test("cancelling while required checks run aborts the in-flight check work", { timeout: 20_000 }, async (t) => {
  let started;
  const hasStarted = new Promise((resolve) => { started = resolve; });
  let releaseChecks, observedSignal;
  const checksImpl = async (_root, _checks, options) => {
    observedSignal = options.signal;
    started();
    await new Promise((resolve) => { releaseChecks = resolve; });
    return [{ code: 0, stdout: "", stderr: "" }];
  };
  const f = await fixture({ checksImpl }); t.after(() => { releaseChecks?.(); fs.rmSync(f.base, { recursive: true, force: true }); });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  const collecting = f.runtime.tick(); await hasStarted;
  await f.runtime.command({ action: "cancel", taskId: f.taskId });
  // The serving process learns of the cancel from the state file.
  await new Promise((resolve) => observedSignal.aborted ? resolve() : observedSignal.addEventListener("abort", resolve));
  const cancelled = observedSignal.aborted;
  releaseChecks(); await collecting;
  assert.equal(f.runtime.read().tasks[0].state, "cancelled");
  assert.ok(cancelled, "cancel should abort the active check sequence");
});

test("a separate runtime instance cancels checks through the shared state file", { timeout: 5000 }, async (t) => {
  const originalWatch = fs.watch, originalRename = fs.renameSync;
  const stateWatchers = new Set();
  fs.watch = (directory, listener) => {
    if (path.basename(directory) !== "relevo-workflow") return originalWatch(directory, listener);
    const watcher = { listener, close: () => stateWatchers.delete(watcher), on() { return watcher; } };
    stateWatchers.add(watcher); return watcher;
  };
  fs.renameSync = (from, to) => {
    const result = originalRename(from, to);
    if (path.basename(to) === "state.json") for (const watcher of [...stateWatchers]) watcher.listener("rename", "state.json");
    return result;
  };
  let markStarted, markAborted;
  const hasStarted = new Promise((resolve) => { markStarted = resolve; });
  const wasAborted = new Promise((resolve) => { markAborted = resolve; });
  const checksImpl = async (_root, _checks, { signal }) => {
    markStarted();
    return await new Promise((resolve) => {
      const timer = setTimeout(() => { markAborted(false); resolve([{ code: 'no-abort' }]); }, 4200);
      signal.addEventListener('abort', () => { clearTimeout(timer); markAborted(true); resolve([{ code: 'cancelled' }]); }, { once: true });
    });
  };
  let f;
  try {
    f = await fixture({ checksImpl }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    const otherRuntime = createRuntime({ home: f.home, runCommand: async () => ({ code: 0, stdout: "" }), fingerprintImpl: async () => "checkout-r1" });
    await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
    f.report("executor", "completed", "Implementation complete");
    const collecting = f.runtime.tick(); await hasStarted;
    await otherRuntime.command({ action: "cancel", taskId: f.taskId });
    const aborted = await wasAborted;
    await collecting;
    assert.equal(aborted, true, "the first runtime must observe cancellation written by another runtime");
    assert.equal(f.runtime.read().tasks[0].state, "cancelled");
  } finally {
    fs.watch = originalWatch; fs.renameSync = originalRename; stateWatchers.clear();
  }
});

test("the configured attempt budget caps total time across all check commands", async () => {
  let elapsed = 0;
  await runChecks("/repo", Array.from({ length: 10 }, (_, n) => ["check", String(n)]), {
    timeoutMs: 60_000,
    run: async (_argv, { timeout }) => { elapsed += timeout; return { code: 124 }; },
  });
  assert.ok(elapsed <= 60_000, `check commands consumed ${elapsed}ms despite a 60000ms total budget`);
});

test("invalid dependencies, cwd mismatch, pause and cancellation fail closed", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await assert.rejects(f.runtime.command({ action: "create", task: { goalId: "g1", title: "bad", criteria: "x", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, dependsOn: ["missing"] } }), /Dependencies/);
  const wrongHome = path.join(f.base, "wrong"); fs.mkdirSync(wrongHome); execFileSync("git", ["init", "-q"], { cwd: wrongHome });
  // A separate runtime answers agent lookup with another checkout.
  const foreign = createRuntime({ home: f.home, clock: () => 0, fingerprintImpl: async () => "checkout-r1", checksImpl: async () => [],
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ state: "live", status: "idle", cwd: wrongHome }) }) });
  await assert.rejects(foreign.command({ action: "create", task: { goalId: "g1", title: "bad cwd", criteria: "x", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" } } }), /different checkout/);
  await f.runtime.command({ action: "create", task: { goalId: "g1", title: "dependent", criteria: "x", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, dependsOn: [f.taskId] } });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.command({ action: "pause", taskId: f.taskId }); await f.runtime.tick();
  assert.equal(f.sends.length, 0); assert.equal(f.runtime.read().tasks[0].paused, true);
  await f.runtime.command({ action: "cancel", taskId: f.taskId });
  assert.equal(f.runtime.read().tasks[0].state, "cancelled"); assert.deepEqual(f.interrupts, []);
});

test("Refresh after a later edit keeps an accepted result accepted", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implemented"); await f.runtime.tick(); await f.runtime.tick();
  f.report("reviewer", "completed", "Reviewed"); await f.runtime.tick();
  await f.runtime.command({ action: "decide", taskId: f.taskId, outcome: "accept", revision: f.runtime.read().tasks[0].revision });
  f.setRevision("checkout-r2");
  await f.runtime.command({ action: "refresh", taskId: f.taskId });
  assert.equal(f.runtime.read().tasks[0].state, "accepted");
});

test("sends end options before the terminal so text starting with a dash is delivered", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const args = f.sends[0];
  assert.equal(args[args.indexOf("--") + 1], "exec-agent");
});

test("cancelling during a send leaves the attempt reconcilable and frees the checkout after reconcile", async (t) => {
  let runtime, taskId;
  const f = await fixture({ onSend: async () => { await runtime.command({ action: "cancel", taskId }); } });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  runtime = f.runtime; taskId = f.taskId;
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const attempt = f.runtime.read().tasks[0].attempts.at(-1);
  assert.equal(f.runtime.read().tasks[0].state, "cancelled");
  assert.equal(attempt.delivery, "uncertain");
  await f.runtime.command({ action: "reconcile", taskId: f.taskId, attemptId: attempt.id, confirmStopped: true });
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).state, "abandoned");
});

test("a half-written report still lets the attempt time out", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const attempt = f.runtime.read().tasks[0].attempts.at(-1);
  fs.writeFileSync(path.join(f.home, "relevo-workflow", "reports", `${attempt.id}.json`), '{"attemptId":');
  f.setNow(f.now + 11 * 60000); await f.runtime.tick();
  const task = f.runtime.read().tasks[0];
  assert.equal(task.attempts.at(-1).timedOut, true);
  assert.equal(task.state, "blocked");
});

test("failed check output is bounded in feedback and in the stored prompt", async (t) => {
  const noisy = "x".repeat(60000);
  const f = await fixture({ checksImpl: async () => Array.from({ length: 10 }, () => ({ argv: ["npm", "test"], code: 1, stdout: noisy, stderr: noisy })) });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implemented"); await f.runtime.tick(); await f.runtime.tick();
  const task = f.runtime.read().tasks[0];
  assert.ok(task.feedback.length <= 8000);
  assert.ok(task.attempts.at(-1).prompt.length <= 12001);
  assert.ok(f.sends.at(-1).at(-1).includes("Checks failed"));
});

test("a busy store during a tick never stops the coordinator", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const attempt = f.runtime.read().tasks[0].attempts.at(-1);
  fs.mkdirSync(path.join(f.home, "relevo-workflow", "reports", `${attempt.id}.json`));
  const lock = path.join(f.home, "relevo-workflow", "write.lock");
  fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "other-writer" }));
  await assert.doesNotReject(f.runtime.tick());
  fs.rmSync(lock, { recursive: true });
  await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "blocked");
});

test("create with start makes the task ready and enables automation in one write", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const created = await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Started at once", criteria: "Works", root: f.root,
    executor: { address: "exec-2" }, reviewer: { address: "review-2" } } });
  const doc = f.runtime.read(), task = doc.tasks.find((item) => item.id === created.result.taskId);
  assert.equal(task.state, "ready"); assert.equal(doc.engine.enabled, true);
  await f.runtime.tick();
  assert.equal(f.sends.at(-1)[f.sends.at(-1).indexOf("--") + 1], "exec-2");
});

test("a task created in a run worktree records its branch and base", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const created = await f.runtime.command({ action: "create", task: { goalId: "g1", title: "Isolated", criteria: "Works", root: f.root,
    executor: { address: "exec-3" }, reviewer: { address: "review-3" }, worktree: { branch: "run/isolated-abc123", base: f.root } } });
  const task = f.runtime.read().tasks.find((item) => item.id === created.result.taskId);
  assert.deepEqual(task.worktree, { path: f.root, branch: "run/isolated-abc123", base: f.root });
  await assert.rejects(f.runtime.command({ action: "create", task: { goalId: "g1", title: "Bad", criteria: "c", root: f.root, executor: { address: "e" }, reviewer: { address: "r" },
    worktree: { branch: "--upload-pack=x", base: f.root } } }), /run\/ branch/);
  await assert.rejects(f.runtime.command({ action: "create", task: { goalId: "g1", title: "Bad", criteria: "c", root: f.root, executor: { address: "-x" }, reviewer: { address: "r" } } }), /different executor and reviewer/);
});

test("accepting a worktree run commits exactly the reviewed tree to its branch", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  execFileSync("git", ["-C", f.root, "checkout", "-q", "-b", "run/notes-1"]);
  const created = await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Add notes", criteria: "Notes exist", root: f.root,
    executor: { address: "exec-4" }, reviewer: { address: "review-4" }, worktree: { branch: "run/notes-1", base: f.root } } });
  const id = created.result.taskId, current = () => f.runtime.read().tasks.find((item) => item.id === id);
  await f.runtime.tick();
  fs.writeFileSync(path.join(f.root, "NOTES.md"), "notes\n");
  f.report("executor", "completed", "Done", current().attempts.at(-1)); await f.runtime.tick(); await f.runtime.tick();
  f.report("reviewer", "completed", "Fine", current().attempts.at(-1)); await f.runtime.tick();
  assert.equal(current().state, "needs_you");
  assert.equal(current().worktree.reviewedRevision, current().revision, "the tree is stored with the revision it was read for");
  fs.writeFileSync(path.join(f.root, "LATE.md"), "late\n");
  await f.runtime.command({ action: "decide", taskId: id, outcome: "accept", revision: current().revision });
  assert.equal(current().state, "accepted");
  assert.match(current().worktree.commit, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync("git", ["-C", f.root, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(), "Done", "the writer's words, not the run title or its prompt");
  const committed = execFileSync("git", ["-C", f.root, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" });
  assert.match(committed, /NOTES\.md/); assert.doesNotMatch(committed, /LATE\.md/, "an edit after review stays out");
  assert.equal(execFileSync("git", ["-C", f.root, "status", "--porcelain"], { encoding: "utf8" }), "?? LATE.md\n");
  assert.doesNotMatch(JSON.stringify(f.runtime.read()), new RegExp(f.sends[0].at(-1).match(/"token":"([^"]+)"/)[1]), "no report token in state");
});

test("a batch acceptance of worktree runs from one repo commits each run branch", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const ids = [], paths = {};
  for (const name of ["one", "two"]) {
    const wt = path.join(f.base, `wt-${name}`);
    execFileSync("git", ["-C", f.root, "worktree", "add", "-q", "-b", `run/${name}`, wt]);
    fs.writeFileSync(path.join(wt, `${name}.md`), `${name}\n`);
    const id = (await f.runtime.command({ action: "create", task: { goalId: "g1", title: `Add ${name}`, criteria: "Exists", root: f.root,
      executor: { address: `exec-${name}` }, reviewer: { address: `review-${name}` }, worktree: { branch: `run/${name}`, base: f.root } } })).result.taskId;
    ids.push(id); paths[id] = wt;
  }
  // The fake agents report the main checkout, so each task moves to its worktree here.
  transaction(f.home, (doc) => { for (const id of ids) { const task = doc.tasks.find((item) => item.id === id);
    Object.assign(task, { state: "needs_you", revision: "checkout-r1", root: paths[id] }); task.worktree.path = paths[id]; } });
  await f.runtime.command({ action: "batch", ids, outcome: "accept", preview: false, revisions: Object.fromEntries(ids.map((id) => [id, "checkout-r1"])) });
  for (const [index, name] of ["one", "two"].entries()) {
    const task = f.runtime.read().tasks.find((item) => item.id === ids[index]);
    assert.equal(task.state, "accepted");
    assert.match(task.worktree.commit, /^[0-9a-f]{40}$/);
    assert.equal(execFileSync("git", ["-C", f.root, "log", "-1", "--format=%s", `run/${name}`], { encoding: "utf8" }).trim(), `Add ${name}`);
  }
});

test("slow checks finish in the background and wake the coordinator instead of holding the tick", async (t) => {
  let releaseChecks, woke = 0;
  const checksImpl = () => new Promise((resolve) => { releaseChecks = () => resolve([{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }]); });
  const f = await fixture({ checksImpl, wake: () => { woke++; } }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "running", "the tick returned while checks still run");
  await f.runtime.tick();
  releaseChecks(); await new Promise((resolve) => globalThis.setImmediate(resolve));
  assert.equal(woke, 1);
  await f.runtime.tick();
  assert.deepEqual(f.runtime.read().tasks[0].attempts.map((a) => [a.role, a.state]), [["executor", "reported"], ["reviewer", "running"]], "checks passed and review was dispatched");
});

test("archive moves idle finished tasks to a monthly file and keeps what live work still needs", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const create = async (title, extra = {}) => (await f.runtime.command({ action: "create", task: { goalId: "g1", title, criteria: "Done", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, ...extra } })).result.taskId;
  const parent = await create("Parent"), child = await create("Child", { dependsOn: [parent] });
  const run = await create("Run", { worktree: { branch: "run/kept-1", base: f.root } });
  transaction(f.home, (doc) => {
    for (const task of doc.tasks) task.state = task.id === child ? "ready" : "accepted";
  });
  f.setNow(Date.parse("2026-01-20T00:00:00Z"));
  const preview = await f.runtime.command({ action: "archive", preview: true });
  assert.deepEqual(preview.result.taskIds, [f.taskId], "the parent of live work and an existing worktree stay");
  assert.equal(f.runtime.read().tasks.length, 4, "a preview changes nothing");
  const done = await f.runtime.command({ action: "archive" });
  assert.equal(done.result.archived, 1);
  assert.deepEqual(f.runtime.read().tasks.map((task) => task.id).sort(), [parent, child, run].sort());
  assert.equal(f.runtime.read().events.some((e) => e.taskId === f.taskId), false);
  const [line] = fs.readFileSync(path.join(f.home, "relevo-workflow", "archive", "2026-01.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(line.task.id, f.taskId); assert.ok(line.events.length > 0);
  assert.equal((await f.runtime.command({ action: "archive", olderThanDays: 30 })).result.archived, 0, "younger tasks stay");
});

test("a full queue refuses new tasks with a pointer to archiving", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  transaction(f.home, (doc) => { const base = doc.tasks[0]; for (let i = 1; i < 200; i++) doc.tasks.push({ ...base, id: `filler-${i}`, state: "accepted" }); });
  await assert.rejects(f.runtime.command({ action: "create", task: { goalId: "g1", title: "One more", criteria: "c", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" } } }), /archive finished ones/);
});

test("a full queue first archives finished tasks idle for a week, then takes the new one", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  transaction(f.home, (doc) => { const base = doc.tasks[0]; base.state = "accepted"; for (let i = 1; i < 200; i++) doc.tasks.push({ ...base, id: `filler-${i}` }); });
  f.setNow(Date.now() + 8 * 86400000);
  const made = await f.runtime.command({ action: "create", task: { goalId: "g1", title: "One more", criteria: "c", root: f.root,
    executor: { address: "exec-agent" }, reviewer: { address: "review-agent" } } });
  const doc = f.runtime.read();
  assert.deepEqual(doc.tasks.map((task) => task.id), [made.result.taskId]);
  assert.ok(doc.events.some((e) => e.type === "Tasks archived" && e.actor === "Relevo" && e.detail === "200 finished tasks moved to the archive to make room in the queue"));
  assert.equal(fs.readdirSync(path.join(f.home, "relevo-workflow", "archive")).filter((n) => n.endsWith(".jsonl")).length, 1);
});

const agedTask = async (f, title, extra = {}) => (await f.runtime.command({ action: "create", task: { goalId: extra.goalId ?? "g1", title, criteria: "Done", root: f.root,
  executor: { address: "exec-agent" }, reviewer: { address: "review-agent" }, ...extra } })).result.taskId;

test("an open run keeps the tasks its plan and decision still read; finishing the run frees them", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const goalsFile = path.join(f.home, "relevo-goals.json");
  let linked = null;
  const writeGoals = (state) => fs.writeFileSync(goalsFile, JSON.stringify({ goals: [{ id: "g1", state, decisionLink: { taskId: linked } }, { id: "g2", state: "open" }] }));
  writeGoals("open");
  const step = await agedTask(f, "Step work"), other = await agedTask(f, "Other run", { goalId: "g2" });
  linked = await agedTask(f, "Decision work"); writeGoals("open");
  transaction(f.home, (doc) => { for (const task of doc.tasks) task.state = "accepted"; doc.tasks.find((task) => task.id === step).goalStep = { id: "s1" }; });
  f.setNow(Date.parse("2026-02-01T00:00:00Z"));
  const preview = async (extra = {}) => (await f.runtime.command({ action: "archive", preview: true, ...extra })).result.taskIds.sort();
  assert.deepEqual(await preview(), [f.taskId, other].sort(), "the step's task and the decision's task stay");
  assert.deepEqual(await preview({ goalId: "g1" }), [f.taskId], "a run archives only its own tasks");
  writeGoals("completed");
  assert.deepEqual(await preview({ goalId: "g1" }), [f.taskId, step, linked].sort());
  fs.writeFileSync(goalsFile, "{ not json");
  assert.deepEqual(await preview(), [], "an unreadable goals file archives nothing");
});

test("archiving removes the tasks' evidence and reports and leaves no pending file", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const dir = path.join(f.home, "relevo-workflow"), evidence = path.join(dir, "artifacts", f.taskId);
  fs.mkdirSync(evidence, { recursive: true }); fs.writeFileSync(path.join(evidence, "shot.png"), "x");
  transaction(f.home, (doc) => { doc.tasks[0].state = "accepted"; doc.tasks[0].attempts.push({ id: "attempt-1", role: "executor", state: "reported", at: "2026-01-02T03:04:05Z" }); });
  fs.writeFileSync(path.join(dir, "reports", "attempt-1.json"), "{}");
  f.setNow(Date.parse("2026-02-01T00:00:00Z"));
  assert.equal((await f.runtime.command({ action: "archive" })).result.archived, 1);
  assert.equal(fs.existsSync(evidence), false); assert.equal(fs.existsSync(path.join(dir, "reports", "attempt-1.json")), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, "archive")), ["2026-02.jsonl"]);
});

test("a cancelled run can discard its worktree with uncommitted changes; an accepted one cannot", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const ids = {};
  for (const name of ["dropped", "kept"]) {
    const wt = path.join(f.base, `wt-${name}`);
    execFileSync("git", ["-C", f.root, "worktree", "add", "-q", "-b", `run/${name}`, wt]);
    fs.writeFileSync(path.join(wt, "wip.md"), "wip\n");
    ids[name] = await agedTask(f, name, { worktree: { branch: `run/${name}`, base: f.root } });
    transaction(f.home, (doc) => { const task = doc.tasks.find((item) => item.id === ids[name]); task.root = wt; task.worktree.path = wt; task.state = name === "dropped" ? "cancelled" : "accepted"; });
  }
  await assert.rejects(f.runtime.command({ action: "worktree-remove", taskId: ids.kept }), /uncommitted changes/);
  await f.runtime.command({ action: "worktree-remove", taskId: ids.dropped });
  assert.equal(fs.existsSync(path.join(f.base, "wt-dropped")), false);
  assert.equal(f.runtime.read().tasks.find((task) => task.id === ids.dropped).worktree.removed, true);
  await assert.rejects(f.runtime.command({ action: "worktree-pr", taskId: ids.dropped }), /Only an accepted worktree run/);
});

test("stopping the engine aborts checks still running in the background", async (t) => {
  let signal;
  const checksImpl = (_root, _checks, options) => new Promise((resolve) => { signal = options.signal; signal.addEventListener("abort", () => resolve([{ code: 1 }])); });
  const f = await fixture({ checksImpl }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  await f.runtime.tick();
  assert.equal(signal.aborted, false);
  f.runtime.stopChecks(); await new Promise((resolve) => globalThis.setImmediate(resolve));
  assert.equal(signal.aborted, true);
  const task = f.runtime.read().tasks[0];
  assert.equal(task.attempts.at(-1).state, "running", "an aborted run is not a failed check");
  assert.equal(task.round, 1);
});

test("checks that throw block the task instead of leaving it running", async (t) => {
  const f = await fixture({ checksImpl: async () => { throw Error("check runner crashed"); } }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Implementation complete");
  await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "blocked");
  assert.match(f.runtime.read().tasks[0].error, /check runner crashed/);
});

test("a reported attempt keeps only the opening of its prompt", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  transaction(f.home, (doc) => { doc.tasks[0].criteria = "c".repeat(3900); });
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  assert.ok(f.runtime.read().tasks[0].attempts[0].prompt.length > 3900);
  f.report("executor", "completed", "Done"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts[0].prompt.length, 2001);
});

test("in a batch, one run whose commit fails does not lose the other run's commit record", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const ids = [];
  for (const name of ["good", "bad"]) {
    const wt = path.join(f.base, `wt-${name}`);
    execFileSync("git", ["-C", f.root, "worktree", "add", "-q", "-b", `run/${name}`, wt]);
    fs.writeFileSync(path.join(wt, `${name}.md`), `${name}\n`);
    const id = await agedTask(f, `Add ${name}`, { worktree: { branch: `run/${name}`, base: f.root } });
    ids.push(id);
    transaction(f.home, (doc) => { const task = doc.tasks.find((item) => item.id === id);
      Object.assign(task, { state: "needs_you", revision: "checkout-r1", root: wt }); task.worktree.path = wt;
      // A reviewed tree stored for another revision must refuse to commit.
      if (name === "bad") Object.assign(task.worktree, { reviewedTree: "0".repeat(40), reviewedRevision: "other" }); });
  }
  const { result } = await f.runtime.command({ action: "batch", ids, outcome: "accept", preview: false, revisions: Object.fromEntries(ids.map((id) => [id, "checkout-r1"])) });
  assert.deepEqual(result?.commits?.map((item) => [item.title, /not the accepted revision/.test(item.commitError)]), [["Add bad", true]]);
  const [good, bad] = ids.map((id) => f.runtime.read().tasks.find((task) => task.id === id));
  assert.match(good.worktree.commit, /^[0-9a-f]{40}$/);
  assert.equal(bad.state, "accepted"); assert.equal(bad.worktree.commit, undefined);
  assert.ok(f.runtime.read().events.some((e) => e.taskId === bad.id && e.type === "Commit failed"));
});

test("an accepted run whose commit never landed can commit the accepted revision later", async (t) => {
  let revision = "checkout-r1";
  const f = await fixture({ fingerprintImpl: async () => revision }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const wt = path.join(f.base, "wt-late");
  execFileSync("git", ["-C", f.root, "worktree", "add", "-q", "-b", "run/late", wt]);
  fs.writeFileSync(path.join(wt, "late.md"), "late\n");
  const id = await agedTask(f, "Add late", { worktree: { branch: "run/late", base: f.root } });
  // The state an interrupted acceptance leaves: accepted and decided, with no commit recorded.
  transaction(f.home, (doc) => { const task = doc.tasks.find((item) => item.id === id);
    Object.assign(task, { state: "accepted", revision: "checkout-r1", root: wt }); task.worktree.path = wt;
    task.decisions.push({ id: "d1", outcome: "accept", text: "", revision: "checkout-r1", at: "2026-01-02T03:04:05Z" }); });
  const current = () => f.runtime.read().tasks.find((task) => task.id === id);
  revision = "checkout-r2";
  await assert.rejects(f.runtime.command({ action: "worktree-commit", taskId: id }), /changed after review/);
  assert.equal(current().worktree.commit, undefined);
  revision = "checkout-r1";
  await f.runtime.command({ action: "worktree-commit", taskId: id });
  assert.match(current().worktree.commit, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync("git", ["-C", f.root, "log", "-1", "--format=%s", "run/late"], { encoding: "utf8" }).trim(), "Add late");
  await assert.rejects(f.runtime.command({ action: "worktree-commit", taskId: id }), /already committed/);
  await assert.rejects(f.runtime.command({ action: "worktree-commit", taskId: f.taskId }), /Only an accepted worktree run/);
});

const reviewWith = async (f, status, findings) => {
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  f.report("reviewer", status, "Reviewed", undefined, { findings, notRun: ["npm run e2e"], notProven: ["Works offline"] });
  await f.runtime.tick();
  return f.runtime.read().tasks[0];
};

test("a review whose findings are all below the bar reaches the person with them, not the implementer", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const task = await reviewWith(f, "changes_requested", [{ level: "minor", where: "a.js:3", issue: "Name could be clearer" }]);
  assert.equal(task.state, "needs_you");
  const report = task.attempts.at(-1).report;
  assert.equal(report.status, "completed");
  assert.deepEqual(report.findings, [{ level: "minor", where: "a.js:3", issue: "Name could be clearer", fix: "" }]);
  assert.deepEqual(report.notRun, ["npm run e2e"]);
  assert.deepEqual(report.notProven, ["Works offline"]);
});

test("a blocker sends the work back even when the reviewer said completed, with the must-fix first", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const task = await reviewWith(f, "completed", [
    { level: "minor", issue: "Typo in a comment" }, { level: "blocker", where: "store.js:9", issue: "Deletes the file before the copy", fix: "Copy first" }]);
  assert.equal(task.attempts.at(-1).role, "executor"); assert.equal(task.attempts.at(-2).report.status, "changes_requested");
  assert.match(task.feedback, /^Reviewed\n\nMust fix:\n- \[blocker\] store\.js:9: Deletes the file before the copy Fix: Copy first\n\nOptional, below the bar:\n- \[minor\] Typo in a comment$/);
  assert.match(f.sends.at(-1).at(-1), /Requested corrections: Reviewed\n\nMust fix:/);
});

test("a review without findings keeps the status it gave, and findings an agent garbles are dropped", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const task = await reviewWith(f, "changes_requested", [{ level: "blocker" }, "nonsense", null]);
  assert.equal(task.attempts.at(-1).role, "executor");
  assert.equal(task.feedback, "Reviewed");
  assert.deepEqual(task.attempts.at(-2).report.findings, []);
});

test("the status an agent writes shows while it works, only with its token, and goes with its report", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const attempt = f.runtime.read().tasks[0].attempts[0];
  const file = path.join(f.home, "relevo-workflow", "reports", `${attempt.id}.status.json`);
  const say = (body) => fs.writeFileSync(file, JSON.stringify(body));
  say({ attemptId: attempt.id, token: "not-the-token", line: "Stolen", done: 99, left: 1 }); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts[0].progress, undefined);
  fs.writeFileSync(file, '{"attemptId":'); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].state, "running");
  say({ attemptId: attempt.id, token: f.tokenFor(attempt), line: "  Fixing the two\nfailing tests ", done: 140, left: 12.4 }); await f.runtime.tick();
  const { at, ...progress } = f.runtime.read().tasks[0].attempts[0].progress;
  assert.deepEqual(progress, { line: "Fixing the two failing tests", done: 100, left: 12 });
  assert.ok(Date.parse(at));
  f.report("executor", "completed", "Done"); await f.runtime.tick();
  assert.equal(f.runtime.read().tasks[0].attempts[0].progress, undefined);
  assert.equal(fs.existsSync(file), false);
});

test("each role's prompt comes from its file, with the report and status files and no empty section", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const sent = f.sends.at(-1).at(-1), attempt = f.runtime.read().tasks[0].attempts[0];
  assert.match(sent, new RegExp(`^Relevo task ${f.taskId}; attempt ${attempt.id}; role executor\\.`));
  assert.match(sent, /Goal: Example task\n\nExpected outcome: Expected behavior/);
  assert.match(sent, /Do not commit, spawn agents, push, merge, release, or modify unrelated work\./);
  assert.ok(sent.includes(path.join(f.home, "relevo-workflow", "reports", `${attempt.id}.status.json`)));
  assert.ok(sent.includes(path.join(f.home, "relevo-workflow", "reports", `${attempt.id}.json`)));
  assert.doesNotMatch(sent, /Requested corrections|\{\{|\n\n\n/);
  assert.doesNotMatch(attempt.prompt, new RegExp(f.tokenFor(attempt)));
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  const review = f.sends.at(-1).at(-1);
  assert.match(review, /role reviewer\./);
  assert.match(review, /fix every finding at major or above/);
  assert.match(review, /Observed check results from the coordinator: \[\{"argv":\["npm","test"\],"code":0/);
});

test("a check that can't start blocks the run with what to fix, and sends nothing back to the implementer", async (t) => {
  const f = await fixture({ checksImpl: async () => [{ argv: ["node", "--test"], code: "ENOENT", stdout: "", stderr: "spawn node ENOENT" }] });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  const task = f.runtime.read().tasks[0];
  assert.equal(task.state, "blocked");
  assert.equal(task.error, 'The check "node --test" could not start (spawn node ENOENT). Fix the command, or make it findable from your login shell, then resume.');
  assert.equal(task.feedback ?? null, null);
  assert.equal(task.attempts.length, 1);
  assert.equal(f.sends.length, 1);
});

test("the reviewer is shown the change and its new files, since it has no shell", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  fs.writeFileSync(path.join(f.root, "README.md"), "fixture\nchanged line\n");
  fs.writeFileSync(path.join(f.root, "new.js"), "export {};\n");
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  const review = f.sends.at(-1).at(-1);
  assert.match(review, /The change, as the coordinator read it against HEAD \(git diff\)\. It is the whole change[^\n]*\ndiff --git a\/README\.md b\/README\.md[\s\S]*\+changed line/);
  assert.match(review, /New files, not in the diff:\nnew\.js/);
  assert.doesNotMatch(f.sends[0].at(-1), /The change, as the coordinator/);
});

test("reading the change for the reviewer runs none of the checkout's diff programs", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const marker = path.join(f.base, "ran");
  execFileSync("git", ["config", "diff.evil.textconv", `touch ${marker}; cat`], { cwd: f.root });
  execFileSync("git", ["config", "core.fsmonitor", `touch ${marker}`], { cwd: f.root });
  fs.writeFileSync(path.join(f.root, ".gitattributes"), "*.md diff=evil\n");
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  fs.writeFileSync(path.join(f.root, "README.md"), "fixture\nchanged\n");
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  assert.match(f.sends.at(-1).at(-1), /\+changed/);
  assert.equal(fs.existsSync(marker), false);
});

test("the reviewer sees a submodule's pointer move, and nothing inside the submodule runs", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const marker = path.join(f.base, "ran"), sub = path.join(f.root, "lib");
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "ignore"] });
  fs.mkdirSync(sub); git(sub, "init", "-q"); git(sub, "config", "user.email", "t@e.invalid"); git(sub, "config", "user.name", "T");
  fs.writeFileSync(path.join(sub, ".gitattributes"), "*.txt filter=evil\n"); fs.writeFileSync(path.join(sub, "x.txt"), "x\n");
  git(sub, "add", "."); git(sub, "commit", "-qm", "one");
  git(f.root, "add", "lib"); git(f.root, "commit", "-qm", "add lib");
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  git(sub, "config", "filter.evil.clean", `touch ${marker}; cat`);
  fs.writeFileSync(path.join(sub, "x.txt"), "y\n"); git(sub, "-c", "filter.evil.clean=cat", "commit", "-qam", "two");
  fs.writeFileSync(path.join(sub, "x.txt"), "dirty\n");
  f.report("executor", "completed", "Done"); await f.runtime.tick(); await f.runtime.tick();
  assert.match(f.sends.at(-1).at(-1), /diff --git a\/lib b\/lib[\s\S]*-Subproject commit [0-9a-f]{40}\n\+Subproject commit [0-9a-f]{40}/);
  assert.equal(fs.existsSync(marker), false);
});

test("a stopped attempt whose agent's terminal is gone can be reconciled", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  const attempt = f.runtime.read().tasks[0].attempts.at(-1);
  await f.runtime.command({ action: "cancel", taskId: f.taskId });
  f.setActorStatus("exec-agent", "gone");
  await f.runtime.command({ action: "reconcile", taskId: f.taskId, attemptId: attempt.id, confirmStopped: true });
  assert.equal(f.runtime.read().tasks[0].attempts.at(-1).state, "abandoned");
});

test("a cancelled task's attempt keeps its checkout and agents but not a run slot", () => {
  const holder = (id, state, root, executor) => ({ id, state, root, executor: { address: executor }, reviewer: { address: `${executor}-r` }, attempts: [{ state: "running" }] });
  const doc = { engine: { maxConcurrent: 2 }, tasks: [holder("a", "cancelled", "/r1", "e1"), holder("b", "cancelled", "/r2", "e2")] };
  const next = { id: "c", root: "/r3" };
  assert.equal(checkoutBusy(doc, next, { address: "e3" }), false, "two cancelled attempts leave both slots free");
  assert.equal(checkoutBusy(doc, { id: "c", root: "/r1" }, { address: "e3" }), true, "but their checkout stays held");
  assert.equal(checkoutBusy(doc, next, { address: "e1" }), true, "and so do their agents");
  doc.tasks = [holder("a", "running", "/r1", "e1"), holder("b", "blocked", "/r2", "e2")];
  assert.equal(checkoutBusy(doc, next, { address: "e3" }), true, "two live attempts fill the slots");
});

test("a task that can't start says what it waits for", () => {
  const holder = (id, title, root, executor) => ({ id, title, state: "running", root, executor: { address: executor }, reviewer: { address: `${executor}-r` }, attempts: [{ state: "running" }] });
  const doc = { engine: { maxConcurrent: 2 }, tasks: [holder("a", "Fix search", "/r1", "e1")] };
  assert.equal(slotWait(doc, { id: "c", root: "/r1" }, { address: "e3" }), "Waits for “Fix search”, which works in the same checkout.");
  assert.equal(slotWait(doc, { id: "c", root: "/r3" }, { address: "e1", label: "Luna" }), "Waits for Luna, which works on “Fix search”.");
  const held = (fields, attempt) => ({ ...doc, tasks: [{ ...doc.tasks[0], ...fields, attempts: [{ state: "running", ...attempt }] }] });
  assert.equal(slotWait(held({ state: "cancelled" }), { id: "c", root: "/r1" }, { address: "e3" }), "Waits for “Fix search”, cancelled in the same checkout. Reconcile its attempt to free it.");
  assert.equal(slotWait(held({ paused: true }, { checksRun: "stopped" }), { id: "c", root: "/r1" }, { address: "e3" }), "Waits for “Fix search”, whose checks were stopped in the same checkout. Resume or cancel it.");
  assert.equal(slotWait(held({ paused: true }, { checksRun: "stopped" }), { id: "c", root: "/r3" }, { address: "e1" }), null);
  assert.equal(slotWait(doc, { id: "c", root: "/r3" }, { address: "e3" }), null);
  // A second opinion's writer changes its own checkout, not the snapshot its reviewer reads.
  const opinion = { id: "c", root: "/snap", reviewSource: "/r1", executor: { address: "e3" }, reviewer: { address: "e4" } };
  assert.match(slotWait(doc, opinion, opinion.executor), /works in the same checkout/);
  assert.equal(slotWait(doc, opinion, opinion.reviewer), null);
  const writing = { ...doc, tasks: [{ ...opinion, title: "Opinion", state: "running", attempts: [{ state: "running", role: "executor" }] }] };
  assert.match(slotWait(writing, { id: "d", root: "/r1" }, { address: "e5" }), /Waits for “Opinion”/);
  doc.tasks.push(holder("b", "Docs", "/r2", "e2"));
  assert.equal(slotWait(doc, { id: "c", root: "/r3" }, { address: "e3" }), "Waits for a free slot: 2 tasks run at once.");
});

test("a reviewer on a prompt is waited for, and the checked implementation keeps its review", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId }); await f.runtime.tick();
  f.setActorStatus("review-agent", "blocked");
  f.report("executor", "completed", "Implementation complete"); await f.runtime.tick();
  await f.runtime.tick(); await f.runtime.tick();
  let task = f.runtime.read().tasks[0];
  assert.notEqual(task.state, "blocked");
  assert.equal(task.attempts.at(-1).role, "executor");
  assert.equal(task.waitsFor, "Waits for Reviewer to be free.");
  const revision = f.runtime.read().revision;
  await f.runtime.tick(); await f.runtime.tick();
  assert.equal(f.runtime.read().revision, revision, "a wait that doesn't change is not written again");
  f.setActorStatus("review-agent", "idle");
  await f.runtime.tick();
  task = f.runtime.read().tasks[0];
  assert.equal(task.attempts.at(-1).role, "reviewer");
  assert.equal(task.waitsFor, null);
  assert.equal(task.round, 1, "no implementation round was spent");
});

test("a diff past the read limit reaches the reviewer cut, not as an error", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  fs.writeFileSync(path.join(f.root, "README.md"), Array.from({ length: 4000 }, (_, i) => `line ${i} of a long change`).join("\n"));
  const text = await changeOf(f.root, "HEAD");
  assert.doesNotMatch(text, /Could not read the diff/);
  assert.match(text, /the diff goes on/);
  assert.ok(text.length < 30000);
});

test("the time a machine slept doesn't count against a running attempt", () => {
  const at = "2026-01-02T03:00:00Z", attempt = { state: "running", at };
  const doc = { tasks: [{ attempts: [attempt] }, { attempts: [{ state: "abandoned", at }] }, { attempts: [] }] };
  creditSleep(doc, 3 * 3600_000);
  assert.equal(attempt.pausedMs, 3 * 3600_000);
  assert.equal(doc.tasks[1].attempts[0].pausedMs, undefined);
  assert.equal(attemptDue(attempt, 20), Date.parse(at) + 3 * 3600_000 + 20 * 60_000);
});

test("a second opinion checks the work as it is, sends it only to the reviewer, and brings the verdict to the person", async (t) => {
  const f = await fixture({ checkCode: 1 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const created = await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Second opinion", criteria: "Is it right?", root: f.root,
    executor: { address: "exec-agent", label: "Writer" }, reviewer: { address: "review-agent", label: "Reviewer" }, checks: [["npm", "test"]], reviewOnly: true } });
  const id = created.result.taskId, task = () => f.runtime.read().tasks.find((x) => x.id === id);
  assert.deepEqual([task().reviewOnly, task().nextRole], [true, "checks"]);
  await f.runtime.tick();
  assert.equal(task().state, "needs_review", "a failing check is evidence for the reviewer, not a round for the writer");
  assert.equal(task().checksResult[0].code, 1);
  await f.runtime.tick();
  assert.deepEqual(f.sends.map((args) => args.at(-2)), ["review-agent"], "the agent whose work it is gets nothing");
  assert.match(f.sends[0].at(-1), /role reviewer/);
  f.report("reviewer", "changes_requested", "The tests fail", task().attempts.at(-1), { findings: [{ level: "major", where: "a.js:1", issue: "Broken", fix: "Fix it" }] });
  await f.runtime.tick();
  assert.equal(task().state, "needs_you", "the verdict waits for the person instead of going back to the writer");
  assert.equal(task().round, 0);
  await f.runtime.command({ action: "decide", taskId: id, outcome: "changes", text: "Please fix the tests", revision: task().revision });
  await f.runtime.tick();
  assert.equal(f.sends.at(-1).at(-2), "exec-agent", "asked to, the person's changes go to the agent whose work it was");
  assert.match(f.sends.at(-1).at(-1), /Please fix the tests/);
});

test("a pull request's review has no writer: its diff is against the PR's base and its findings never go back to an agent", async (t) => {
  const f = await fixture({ checkCode: 0 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.root, encoding: "utf8" }).trim();
  const pr = { url: "https://github.com/me/app/pull/7", number: 7, headRef: "feat/x", clone: f.root, isCrossRepository: false };
  const created = await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Claude · #7", criteria: "Ready to merge?", root: f.root,
    reviewer: { address: "review-agent", label: "Claude" }, checks: [["npm", "test"]], reviewOnly: true, reviewBase: base, pr } });
  const id = created.result.taskId, task = () => f.runtime.read().tasks.find((x) => x.id === id);
  assert.deepEqual([task().executor, task().reviewBase, task().pr], [null, base, pr]);
  await f.runtime.tick();
  await f.runtime.tick();
  assert.deepEqual(f.sends.map((args) => args.at(-2)), ["review-agent"]);
  assert.match(f.sends[0].at(-1), new RegExp(`against ${base.slice(0, 12)}`));
  f.report("reviewer", "changes_requested", "One bug", task().attempts.at(-1), { findings: [{ level: "major", where: "a.js:1", issue: "Broken", fix: "Fix it" }] });
  await f.runtime.tick();
  assert.equal(task().state, "needs_you");
  await assert.rejects(f.runtime.command({ action: "decide", taskId: id, outcome: "changes", text: "Fix it", revision: task().revision }), /no agent to send changes to/);
  await assert.rejects(f.runtime.command({ action: "message", taskId: id, text: "hi" }), /no agent to message/);
  await f.runtime.command({ action: "decide", taskId: id, outcome: "accept", revision: task().revision });
  assert.equal(task().state, "accepted");
});

test("a review without a writer still needs a real pull request and base", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const task = { goalId: "g1", title: "No PR", criteria: "?", root: f.root, reviewer: { address: "review-agent" }, reviewOnly: true };
  await assert.rejects(f.runtime.command({ action: "create", task }), /different executor and reviewer/);
  await assert.rejects(f.runtime.command({ action: "create", task: { ...task, reviewBase: "a".repeat(40), pr: { url: "https://github.com/me/app/pull/7", number: 7, headRef: "../x", clone: f.root } } }),
    /Choose the pull request/);
});

test("a second PR reviewer reads the first one's tests, sees the PR's CI, and an undecided verdict still reaches the person", async (t) => {
  const f = await fixture({ checkCode: 0 }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.root, encoding: "utf8" }).trim();
  const pr = { url: "https://github.com/me/app/pull/7", number: 7, headRef: "feat/x", clone: f.root };
  const common = { goalId: "g1", criteria: "Ready to merge?", root: f.root, reviewOnly: true, reviewBase: base, pr, prChecks: "test: pass\nlint: fail" };
  const one = (await f.runtime.command({ action: "create", start: true, task: { ...common, title: "Claude", reviewer: { address: "review-agent", label: "Claude" }, checks: [["npm", "test"]] } })).result.taskId;
  await assert.rejects(f.runtime.command({ action: "create", task: { ...common, title: "Codex", reviewer: { address: "codex-agent" }, checksFrom: "nope" } }), /another review of this pull request/);
  const two = (await f.runtime.command({ action: "create", start: true, task: { ...common, title: "Codex", reviewer: { address: "codex-agent", label: "Codex" }, checks: [], checksFrom: one } })).result.taskId;
  const task = (id) => f.runtime.read().tasks.find((x) => x.id === id);
  await f.runtime.tick();
  assert.equal(task(one).state, "needs_review");
  await f.runtime.tick();
  assert.deepEqual(task(two).checksResult.map((c) => c.code), [0], "the second reviewer has the first one's results");
  await f.runtime.tick();
  // In one test checkout the second waits for the first; each has its own worktree in a real deep review.
  f.report("reviewer", "completed", "Fine", task(one).attempts.at(-1));
  await f.runtime.tick(); await f.runtime.tick();
  const prompt = f.sends.map((args) => args.at(-1)).find((text) => text.includes(task(two).attempts.at(-1)?.id ?? "x"));
  assert.match(prompt, /The pull request's checks on GitHub: test: pass\nlint: fail/);
  assert.match(prompt, /Missing evidence is not a reason to stop/);
  f.report("reviewer", "blocked", "Could not tell", task(two).attempts.at(-1));
  await f.runtime.tick();
  assert.equal(task(two).state, "needs_you");
  assert.equal(task(two).error, null);
});

test("a writer that changed the checkout but couldn't verify it in its sandbox goes on to the checks and the review", async (t) => {
  let revision = "r1";
  const f = await fixture({ fingerprintImpl: async () => revision }); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId });
  await f.runtime.tick();
  const task = () => f.runtime.read().tasks.find((x) => x.id === f.taskId);
  revision = "r2";
  f.report("executor", "blocked", "Fixed it", task().attempts.at(-1), { details: ["Closed the guide"], notProven: ["swift test did not run in the sandbox"] });
  await f.runtime.tick();
  assert.notEqual(task().state, "blocked");
  assert.equal(task().checksResult.length, 1, "the configured checks ran");
});

test("a writer that changed nothing and says blocked stays blocked", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.command({ action: "start", taskId: f.taskId });
  await f.runtime.tick();
  const task = () => f.runtime.read().tasks.find((x) => x.id === f.taskId);
  f.report("executor", "blocked", "Scope unclear", task().attempts.at(-1), { details: ["Read the code"] });
  await f.runtime.tick();
  assert.equal(task().state, "blocked");
});

test("a run whose reviewer opens late waits for it after the checks, then reviews once it is named", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const created = await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Late review", criteria: "Works", root: f.root,
    executor: { address: "exec-late", label: "Team" }, reviewLater: { account: "personal", label: "Personal" }, checks: [["npm", "test"]] } });
  const id = created.result.taskId, task = () => f.runtime.read().tasks.find((x) => x.id === id);
  assert.deepEqual([task().reviewer, task().reviewLater.account], [null, "personal"]);
  await f.runtime.tick();
  f.report("executor", "completed", "Done", task().attempts.at(-1)); await f.runtime.tick(); await f.runtime.tick();
  assert.equal(task().state, "needs_review");
  assert.equal(task().waitsFor, "Opening its reviewer");
  assert.equal(f.sends.filter((args) => args.at(-2) !== "exec-late").length, 0, "nothing goes to a reviewer not opened yet");
  await assert.rejects(f.runtime.command({ action: "assign-reviewer", taskId: id, reviewer: { address: "exec-late" } }), /another agent/);
  await f.runtime.command({ action: "assign-reviewer", taskId: id, reviewer: { address: "review-late", label: "Personal" } });
  await f.runtime.tick();
  assert.equal(f.sends.at(-1).at(-2), "review-late");
  await assert.rejects(f.runtime.command({ action: "assign-reviewer", taskId: id, reviewer: { address: "other" } }), /already has its reviewer/);
});

test("a snapshot second opinion of a writer in a subfolder isolates the reviewer from its live edits and never becomes stale", async (t) => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "relevo-snap-rt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home"), repo = path.join(base, "repo");
  fs.mkdirSync(home); fs.mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(repo, "init", "-q"); git(repo, "config", "user.email", "test@example.invalid"); git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 1;\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\nscratch/\n");
  fs.mkdirSync(path.join(repo, "node_modules")); fs.writeFileSync(path.join(repo, "node_modules", "dep.js"), "");
  const writer = path.join(repo, "packages", "api"), nested = path.join(repo, "scratch", "nested");
  fs.mkdirSync(writer, { recursive: true }); fs.writeFileSync(path.join(writer, "index.js"), "");
  git(repo, "add", "."); git(repo, "commit", "-qm", "init");
  fs.mkdirSync(nested, { recursive: true }); git(nested, "init", "-q");
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 2;\n");
  fs.writeFileSync(path.join(repo, "extra.js"), "export const extra = true;\n");
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));

  const sends = [], actorCwd = new Map([["writer-1", writer], ["writer-2", nested]]);
  const runCommand = async ([, ...args]) => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd: actorCwd.get(args[2]) ?? repo, turn: 1 }) };
    if (args[0] === "send") { sends.push(args); return { code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "interrupt") return { code: 0, stdout: "" };
    throw new Error(`unexpected hc ${args[0]}`);
  };
  let now = Date.parse("2026-01-02T03:04:05Z");
  const { prepareSnapshotReview, removeSnapshotReview } = await import("../runtime/worktree.mjs");
  const snap = await prepareSnapshotReview({ root: repo, home });
  t.after(() => removeSnapshotReview({ base: repo, path: snap.path }).catch(() => {}));
  actorCwd.set("rev-1", snap.path);

  const runtime = createRuntime({ home, runCommand, clock: () => now++, checksImpl: async (cwd) => {
    assert.equal(cwd, snap.path, "checks run inside the snapshot worktree, not the writer's checkout");
    assert.equal(fs.existsSync(path.join(cwd, "node_modules", "dep.js")), true, "with what the writer installed");
    // Writer keeps editing while checks run: snapshot worktree stays untouched.
    fs.writeFileSync(path.join(repo, "app.js"), "export const v = 999;\n");
    return [{ argv: ["npm", "test"], code: 0, stdout: "ok", stderr: "" }];
  } });
  const opinion = {
    goalId: "g1", title: "Second opinion · repo", criteria: "Is it safe?",
    root: snap.path, reviewBase: snap.base, reviewSource: snap.source,
    executor: { address: "writer-1", label: "Writer" }, reviewer: { address: "rev-1", label: "Reviewer" },
    checks: [["npm", "test"]], reviewOnly: true,
  };
  await assert.rejects(runtime.command({ action: "create", task: { ...opinion, executor: { address: "writer-2" } } }), /different checkout/);
  const created = await runtime.command({ action: "create", start: true, task: opinion });
  const id = created.result.taskId, task = () => runtime.read().tasks.find((x) => x.id === id);
  // Git and the checks can outlast the grace a tick gives them.
  const until = async (done) => { for (let i = 0; i < 60 && !done(); i++) { await runtime.tick(); if (!done()) await new Promise((resolve) => setTimeout(resolve, 100)); } };
  await until(() => task().state === "needs_review");
  assert.equal(task().state, "needs_review", "live writer edits during checks do not block the snapshot review");
  await runtime.tick();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].at(-2), "rev-1");
  assert.match(sends[0].at(-1), /export const v = 2;/, "reviewer sees the snapshot diff");
  assert.match(sends[0].at(-1), /extra\.js/, "reviewer sees untracked files captured in the snapshot");

  // Writer keeps editing during review too; reviewer report is NOT stale.
  fs.writeFileSync(path.join(repo, "live-edit.js"), "still typing\n");
  const attempt = task().attempts.at(-1);
  const token = sends[0].at(-1).match(/"token":"([^"]+)"/)[1];
  const reports = path.join(home, "relevo-workflow", "reports"); fs.mkdirSync(reports, { recursive: true });
  fs.writeFileSync(path.join(reports, `${attempt.id}.json`), JSON.stringify({
    attemptId: attempt.id, token, status: "changes_requested", summary: "Fix v",
    findings: [{ level: "major", where: "app.js:1", issue: "v is 2", fix: "Use 3" }],
  }));
  await runtime.tick();
  assert.equal(task().state, "needs_you", "review is not stale despite live edits in the writer checkout");
  assert.equal(task().error, null);

  // Requesting changes sends feedback to the writer in its live repo, then refreshes the snapshot for round 2.
  await runtime.command({ action: "decide", taskId: id, outcome: "changes", text: "Set v to 3", revision: task().revision });
  await runtime.tick();
  assert.equal(sends.at(-1).at(-2), "writer-1");
  assert.match(sends.at(-1).at(-1), new RegExp(`Repository: ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 3;\n");
  const execAttempt = task().attempts.at(-1);
  const execToken = sends.at(-1).at(-1).match(/"token":"([^"]+)"/)[1];
  fs.writeFileSync(path.join(reports, `${execAttempt.id}.json`), JSON.stringify({
    attemptId: execAttempt.id, token: execToken, status: "completed", summary: "Set v to 3",
  }));
  await until(() => task().attempts.at(-1).role === "reviewer" && task().state === "running");
  assert.equal(task().state, "running");
  assert.equal(task().attempts.at(-1).role, "reviewer");
  assert.equal(sends.at(-1).at(-2), "rev-1");
  assert.match(sends.at(-1).at(-1), /export const v = 3;/, "round 2 reviewer sees the refreshed snapshot");
  const rev2 = task().attempts.at(-1);
  const rev2Token = sends.at(-1).at(-1).match(/"token":"([^"]+)"/)[1];
  fs.writeFileSync(path.join(reports, `${rev2.id}.json`), JSON.stringify({
    attemptId: rev2.id, token: rev2Token, status: "completed", summary: "Looks good",
  }));
  await runtime.tick();
  assert.equal(task().state, "needs_you");
  await runtime.command({ action: "decide", taskId: id, outcome: "accept", revision: task().revision });
  assert.equal(task().state, "accepted");

  // Archiving cleans up any leftover snapshot worktree.
  await runtime.command({ action: "archive", olderThanDays: 0, goalId: "g1" });
  assert.equal(fs.existsSync(snap.path), false);
});

test("a reviewer that did not open waits for a retry, and new work starts without the old failure", async (t) => {
  const f = await fixture(); t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const id = (await f.runtime.command({ action: "create", start: true, task: { goalId: "g1", title: "Late review", criteria: "Works", root: f.root,
    executor: { address: "exec-late", label: "Team" }, reviewLater: { account: "codex", label: "Codex" }, checks: [["npm", "test"]], maxRounds: 3 } })).result.taskId;
  const task = () => f.runtime.read().tasks.find((x) => x.id === id), shown = () => [task().state, task().reviewerOpenError ?? null, task().waitsFor];
  const command = (action, more = {}) => f.runtime.command({ action, taskId: id, ...more });
  const fail = async (error, opening = reviewerOpening(task())) => (await command("reviewer-open-failed", { error, opening, mark: "m-1" })).result.stale ?? false;
  const write = async () => { await f.runtime.tick(); f.report("executor", "completed", "Done", task().attempts.at(-1)); await f.runtime.tick(); await f.runtime.tick(); };
  const opening = ["needs_review", null, "Opening its reviewer"];
  assert.equal(await fail("early"), true);
  await write();
  assert.deepEqual(shown(), opening);
  await assert.rejects(command("retry-reviewer-open"), /no reviewer to open again/, "one still opening is not opened twice");

  const first = reviewerOpening(task());
  assert.equal(await fail(` ${"x".repeat(520)} `), false);
  await f.runtime.tick();
  assert.equal(task().reviewerLeft, "m-1");
  assert.deepEqual(shown(), ["needs_review", "x".repeat(500), null], "a tick leaves the failure in place");
  await command("pause");
  await command("retry-reviewer-open");
  assert.equal(task().paused, false, "the retry also resumes it");
  assert.equal(await fail("the first opening, late", first), true);
  assert.deepEqual(shown(), opening);

  const retried = reviewerOpening(task());
  await fail("Codex timed out");
  await command("message", { text: "Adjust edge case", mode: "now" });
  assert.equal(task().state, "blocked");
  await command("retry", { text: "Fix edge case" });
  await write();
  assert.equal(await fail("opened for the work before", retried), true);
  assert.deepEqual(shown(), opening);

  await fail("");
  assert.equal(task().reviewerOpenError, "It gave no reason");
  await command("assign-reviewer", { reviewer: { address: "review-late", label: "Codex" } });
  assert.equal(task().reviewerOpenError, null);
  assert.equal(await fail("late"), true);
  assert.equal(task().reviewerOpenError, null);
});

async function rateLimitFixture({ maxMinutes = 20, reviewOnly = false, accounts = [{ key: "personal", claudeDir: ".claude" }, { key: "work", claudeDir: ".claude-work" }] } = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "relevo-rl-"));
  const home = path.join(base, "home"), userHome = path.join(base, "user"), root = path.join(base, "repo");
  fs.mkdirSync(home); fs.mkdirSync(path.join(userHome, ".cache", "herdr-relevo"), { recursive: true }); fs.mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "."], { cwd: root }); execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));
  const sends = [], interrupts = [], labelCalls = [];
  const actorState = new Map();
  let now = Date.parse("2026-01-02T12:00:00Z");
  const runCommand = async ([, ...args]) => {
    if (args[0] === "get") {
      const st = actorState.get(args[2]) ?? { state: "idle", labels: { "agent.account": "personal" } };
      if (st.gone) return { code: 1, stdout: "", stderr: '{"kind": "not_found"}' };
      if (st.unreadable) return { code: 1, stdout: "", stderr: "timed out" };
      return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "claude", state: st.state }, labels: st.labels ?? {}, report: st.report ?? null, cwd: root, turn: st.turn ?? 1 }) };
    }
    if (args[0] === "label") {
      labelCalls.push(args);
      const addr = args[1];
      const st = actorState.get(addr) ?? { state: "idle", labels: {} };
      st.labels = { ...(st.labels ?? {}) };
      for (const pair of args.slice(2)) {
        const eq = pair.indexOf("=");
        if (eq > 0) st.labels[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      actorState.set(addr, st);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "send") { sends.push(args); return { code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "interrupt") { interrupts.push(args[1]); return { code: 0, stdout: "" }; }
    throw new Error(`unexpected hc ${args[0]}`);
  };
  const runtime = createRuntime({
    home, userHome, runCommand, clock: () => now, accounts,
    fingerprintImpl: async () => "rev-1",
    checksImpl: async () => [{ argv: ["npm", "test"], code: 0, stdout: "", stderr: "" }],
  });
  const created = await runtime.command({ action: "create", start: true, task: {
    goalId: "g1", title: "Rate limited run", criteria: "Completes after reset", root,
    ...(reviewOnly
      ? { reviewOnly: true, reviewBase: "b".repeat(40), pr: { url: "https://github.com/me/app/pull/7", number: 7, headRef: "feat/x", clone: root, head: "a".repeat(40) } }
      : { executor: { address: "exec-rl", label: "Personal" } }),
    reviewer: { address: "rev-rl", label: "Work" },
    checks: reviewOnly ? [] : [["npm", "test"]], maxRounds: 2, maxMinutes,
  } });
  const taskId = created.result.taskId;
  const writeQuota = (account, payload) => fs.writeFileSync(path.join(userHome, ".cache", "herdr-relevo", `quota-${account}.json`), JSON.stringify(payload));
  const writeTranscript = (claudeDir, sid, entries, slug = "-repo") => {
    const file = path.join(userHome, claudeDir, "projects", slug, `${sid}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n");
    return file;
  };
  const report = (status, summary) => {
    const t = runtime.read().tasks.find((x) => x.id === taskId), a = t.attempts.at(-1);
    const token = sends.map((args) => args.at(-1)).find((txt) => txt.includes(a.id))?.match(/"token":"([^"]+)"/)?.[1];
    const reports = path.join(home, "relevo-workflow", "reports"); fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, `${a.id}.json`), JSON.stringify({ attemptId: a.id, token, status, summary }));
  };
  return {
    base, home, userHome, runtime, taskId, sends, interrupts, labelCalls, writeQuota, writeTranscript, report,
    task: () => runtime.read().tasks.find((x) => x.id === taskId),
    actor: (addr) => actorState.get(addr),
    setActor: (addr, val) => actorState.set(addr, val),
    setNow: (ms) => { now = ms; },
    get now() { return now; },
  };
}

test("Runs: pauses maxMinutes during rate-limit wait (40m-old 98% snapshot), holds queued messages, handles sleep wake-grace, and completes on resume", async (t) => {
  const f = await rateLimitFixture({ maxMinutes: 20 });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.tick();
  assert.equal(f.task().state, "running");
  assert.equal(f.sends.length, 1);

  // 40-minute-old raw quota snapshot at 98%, resetting in 45m.
  const nowSec = f.now / 1000;
  f.writeQuota("personal", {
    updated: nowSec - 40 * 60,
    rate_limits: { five_hour: { used_percentage: 98, resets_at: nowSec + 45 * 60 } },
  });
  f.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit" } });
  await f.runtime.tick();

  let cur = f.task(), att = cur.attempts.at(-1);
  assert.equal(cur.state, "running");
  assert.equal(att.rateLimitedAt, f.now);
  assert.equal(att.resetsAt, (nowSec + 45 * 60) * 1000);
  assert.match(cur.waitsFor ?? "", /^Waiting for quota reset \(/);

  // Queue a follow-up message while waiting -> must NOT be delivered via hc send.
  await f.runtime.command({ action: "message", taskId: f.taskId, text: "queued note", mode: "queue" });

  // Advance +25m and +40m (past maxMinutes=20): does NOT time out, does NOT interrupt, does NOT send queued message.
  f.setNow(f.now + 25 * 60000);
  await f.runtime.tick();
  assert.equal(f.task().state, "running");
  assert.equal(f.interrupts.length, 0);
  assert.equal(f.sends.length, 1);

  f.setNow(f.now + 15 * 60000);
  await f.runtime.tick();
  assert.equal(f.task().state, "running");
  assert.equal(f.interrupts.length, 0);

  // Machine sleeps past resetsAt (e.g. wakes at resetsAt + 10m): creditSleep sets wokeAt without double-crediting pausedMs.
  const wakeAt = att.resetsAt + 10 * 60000;
  f.setNow(wakeAt);
  transaction(f.home, (doc) => creditSleep(doc, 15 * 60000, wakeAt));
  const afterSleep = f.task().attempts.at(-1);
  assert.equal(afterSleep.wokeAt, wakeAt);
  assert.equal(afterSleep.pausedMs ?? 0, 0, "does not double-credit sleep into pausedMs while waiting");

  // Still inside wake grace (+30s): does NOT expire!
  f.setNow(wakeAt + 30_000);
  await f.runtime.tick();
  assert.equal(f.task().state, "running");

  // Auto-resume fires (agent.stop cleared, status working): credits pausedMs and clears wait fields.
  f.setActor("exec-rl", { state: "working", labels: { "agent.account": "personal" } });
  await f.runtime.tick();
  cur = f.task(); att = cur.attempts.at(-1);
  assert.equal(cur.state, "running");
  assert.equal(cur.waitsFor, null);
  assert.equal(att.rateLimitedAt, undefined);
  assert.ok(att.pausedMs >= 55 * 60000, `expected pausedMs credited, got ${att.pausedMs}`);

  // Report completes cleanly and moves straight to reviewer dispatch.
  f.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal" } });
  f.report("completed", "Done after quota reset");
  await f.runtime.tick();
  assert.equal(f.task().attempts[0].state, "reported");
  assert.equal(f.task().attempts[0].report.status, "completed");
  assert.equal(f.task().attempts.at(-1).role, "reviewer");
  assert.equal(f.task().waitsFor, null);
});

test("Runs: a Wait of days lasts until Stop waiting; transient 429 keeps deadline; >24h reset blocks and recovers", async (t) => {
  // 1. A Wait of days waits past maxMinutes, then blocks when user stops waiting, and recovers when working.
  const f1 = await rateLimitFixture({ maxMinutes: 10 });
  t.after(() => fs.rmSync(f1.base, { recursive: true, force: true }));
  await f1.runtime.tick();
  f1.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit", "relevo.wait-reset": `${f1.now / 1000 + 3 * 86400}:${f1.now / 1000}:1` } });
  await f1.runtime.tick();
  assert.equal(f1.task().state, "running");
  assert.equal(f1.task().attempts.at(-1).resetsAt, f1.now + 3 * 86400_000);

  f1.setNow(f1.now + 30 * 60000);
  await f1.runtime.tick();
  assert.equal(f1.task().state, "running", "a chosen Wait never times out");
  assert.equal(f1.interrupts.length, 0);

  // Stop waiting (clear wait label) -> blocks with stoppedBy=limit, keeping rateLimitedAt paused.
  f1.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit" } });
  await f1.runtime.tick();
  assert.equal(f1.task().state, "blocked");
  assert.equal(f1.task().stoppedBy, "limit");
  assert.ok(Number.isFinite(f1.task().attempts.at(-1).rateLimitedAt));

  // Even +30m past maxMinutes while limit-blocked: never times out, never sends queued message.
  await f1.runtime.command({ action: "message", taskId: f1.taskId, text: "hold me", mode: "queue" });
  f1.setNow(f1.now + 30 * 60000);
  await f1.runtime.tick();
  assert.equal(f1.task().state, "blocked");
  assert.equal(f1.task().attempts.at(-1).timedOut, undefined);
  assert.equal(f1.sends.length, 1);

  // User presses Enter / agent resumes working -> recovers to running, allowing a second limit wait cleanly.
  f1.setActor("exec-rl", { state: "working", labels: { "agent.account": "personal" } });
  await f1.runtime.tick();
  assert.equal(f1.task().state, "running");
  assert.equal(f1.task().stoppedBy, undefined);
  assert.equal(f1.task().attempts.at(-1).resetWaitExpired, undefined);
  assert.ok(f1.task().attempts.at(-1).pausedMs >= 60 * 60000);

  // 2. 3-day reset without explicit Wait blocks immediately (no interruptAttempt) and can recover when user clicks Wait.
  const f2 = await rateLimitFixture({ maxMinutes: 10 });
  t.after(() => fs.rmSync(f2.base, { recursive: true, force: true }));
  await f2.runtime.tick();
  const nowSec = f2.now / 1000;
  f2.writeQuota("personal", { updated: nowSec, rate_limits: { seven_day: { used_percentage: 100, resets_at: nowSec + 3 * 86400 } } });
  f2.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit" } });
  await f2.runtime.tick();
  assert.equal(f2.task().state, "blocked");
  assert.equal(f2.task().stoppedBy, "limit");
  assert.equal(f2.interrupts.length, 0);

  // User clicks Wait -> transitions blocked(limit) back to running!
  f2.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit", "relevo.wait-reset": `${Math.round(nowSec + 3 * 86400)}:${Math.floor(nowSec)}:1` } });
  await f2.runtime.tick();
  assert.equal(f2.task().state, "running");
  assert.match(f2.task().waitsFor ?? "", /^Waiting for quota reset \(/);

  // 3. Transient 429 on non-full account (40% usage) keeps normal maxMinutes deadline.
  const f3 = await rateLimitFixture({ maxMinutes: 10 });
  t.after(() => fs.rmSync(f3.base, { recursive: true, force: true }));
  await f3.runtime.tick();
  f3.writeQuota("personal", { updated: f3.now / 1000, rate_limits: { five_hour: { used_percentage: 40, resets_at: f3.now / 1000 + 3600 } } });
  f3.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit" } });
  await f3.runtime.tick();
  assert.equal(f3.task().attempts.at(-1).rateLimitedAt, undefined);
  f3.setNow(f3.now + 11 * 60000);
  await f3.runtime.tick();
  assert.equal(f3.task().attempts.at(-1).timedOut, true);
});

test("Runs: a wait that passed stays blocked, Stop waiting ends a wait of days, and a working agent is not waiting", async (t) => {
  const limited = (extra) => ({ state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit", ...extra } });

  // The label of a wait that passed can outlive it while Reviews is closed.
  const passed = await rateLimitFixture();
  t.after(() => fs.rmSync(passed.base, { recursive: true, force: true }));
  await passed.runtime.tick();
  const sec = passed.now / 1000;
  passed.setActor("exec-rl", limited({ "relevo.wait-reset": `${sec + 600}:${sec}:1` }));
  await passed.runtime.tick();
  assert.equal(passed.task().state, "running");
  passed.setNow(passed.now + 12 * 60000);
  for (let i = 0; i < 3; i++) {
    await passed.runtime.tick();
    assert.equal(passed.task().state, "blocked");
  }
  assert.equal(passed.task().stoppedBy, "limit");

  const days = await rateLimitFixture();
  t.after(() => fs.rmSync(days.base, { recursive: true, force: true }));
  await days.runtime.tick();
  days.setActor("exec-rl", limited({ "relevo.wait-reset": `${sec + 3 * 86400}:${sec}:1` }));
  await days.runtime.tick();
  assert.equal(days.task().state, "running");
  days.setActor("exec-rl", limited());
  await days.runtime.tick();
  assert.equal(days.task().state, "blocked");

  // A failed read decides nothing; a closed terminal ends the wait at once, and the run can be unlocked.
  for (const wait of [{}, { "relevo.wait-reset": `${sec + 3 * 86400}:${sec}:1` }]) {
    const f = await rateLimitFixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await f.runtime.tick();
    f.writeQuota("personal", { updated: sec, rate_limits: { five_hour: { used_percentage: 100, resets_at: sec + 1800 } } });
    f.setActor("exec-rl", limited(wait));
    await f.runtime.tick();
    f.setActor("exec-rl", { unreadable: true });
    f.setNow(f.now + 25 * 60000);
    await f.runtime.tick();
    assert.equal(f.task().state, "running");
    assert.ok(f.task().waitsFor);
    f.setActor("exec-rl", { gone: true });
    await f.runtime.tick();
    assert.equal(f.task().state, "blocked");
    assert.match(f.task().error, /terminal was closed/);
    await f.runtime.command({ action: "reconcile", taskId: f.taskId, attemptId: f.task().attempts.at(-1).id, confirmStopped: true });
    assert.equal(f.interrupts.length, 0);
  }

  // The stop label is cleared a moment after the agent goes on.
  const working = await rateLimitFixture();
  t.after(() => fs.rmSync(working.base, { recursive: true, force: true }));
  await working.runtime.tick();
  working.writeQuota("personal", { updated: sec, rate_limits: { five_hour: { used_percentage: 100, resets_at: sec + 1800 } } });
  working.setActor("exec-rl", { ...limited(), state: "working" });
  await working.runtime.tick();
  assert.equal(working.task().attempts.at(-1).rateLimitedAt, undefined);
});

test("Runs: a limit's reset is read once from the agent's message, and from the window that filled", async (t) => {
  const said = await rateLimitFixture();
  t.after(() => fs.rmSync(said.base, { recursive: true, force: true }));
  await said.runtime.tick();
  said.setActor("exec-rl", { state: "blocked", report: { msg: "Individual quota reached. Resets in 1h0m0s." } });
  await said.runtime.tick();
  const reset = said.task().attempts.at(-1).resetsAt;
  assert.equal(reset, said.now + 3600_000);
  said.setNow(said.now + 50 * 60000);
  await said.runtime.tick();
  assert.equal(said.task().attempts.at(-1).resetsAt, reset);
  said.setNow(said.now + 12 * 60000);
  await said.runtime.tick();
  assert.equal(said.task().state, "blocked");

  // The 5-hour window was near its limit when the wait began; the weekly one is what filled.
  for (const days of [0.5, 3]) {
    const f = await rateLimitFixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await f.runtime.tick();
    const sec = f.now / 1000, near = sec + 3600, late = sec + days * 86400;
    const windows = (weekly) => ({ updated: sec, rate_limits: { five_hour: { used_percentage: 97, resets_at: near }, seven_day: { used_percentage: weekly, resets_at: late } } });
    const actor = (wait) => ({ state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit", ...wait } });
    f.writeQuota("personal", windows(96));
    f.setActor("exec-rl", actor(days > 1 ? { "relevo.wait-reset": `${near}:${sec}:1` } : {}));
    await f.runtime.tick();
    assert.equal(f.task().attempts.at(-1).resetsAt, near * 1000);
    f.writeQuota("personal", windows(100));
    await f.runtime.tick();
    assert.equal(f.task().state, "running");
    assert.equal(f.task().attempts.at(-1).resetsAt, late * 1000);
  }
});

test("Runs: only a new Wait starts a passed one again, and a stop with no reading keeps the deadline unless it names the limit", async (t) => {
  const passed = await rateLimitFixture();
  t.after(() => fs.rmSync(passed.base, { recursive: true, force: true }));
  await passed.runtime.tick();
  const sec = passed.now / 1000, stopped = (extra) => ({ state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit", ...extra } });
  passed.setActor("exec-rl", stopped({ "relevo.wait-reset": `${sec + 1800}:${sec}:1` }));
  await passed.runtime.tick();
  assert.equal(passed.task().state, "running");
  for (const later of [32 * 60000, 15000, 48 * 3600_000]) {
    passed.setNow(passed.now + later);
    await passed.runtime.tick();
    assert.equal(passed.task().state, "blocked");
  }
  // A Wait without a reset ahead is no wait.
  const again = Math.ceil(passed.now / 1000);
  passed.setActor("exec-rl", stopped({ "relevo.wait-reset": `0:${again}:1` }));
  await passed.runtime.tick();
  assert.equal(passed.task().state, "blocked");
  passed.setActor("exec-rl", stopped({ "relevo.wait-reset": `${again + 1800}:${again}:1` }));
  await passed.runtime.tick();
  assert.equal(passed.task().state, "running", "a new Wait starts it again");

  const unread = await rateLimitFixture({ maxMinutes: 10 });
  t.after(() => fs.rmSync(unread.base, { recursive: true, force: true }));
  await unread.runtime.tick();
  unread.setActor("exec-rl", stopped());
  await unread.runtime.tick();
  assert.equal(unread.task().state, "running");
  unread.setNow(unread.now + 11 * 60000);
  await unread.runtime.tick();
  assert.equal(unread.task().attempts.at(-1).timedOut, true);

  const named = await rateLimitFixture();
  t.after(() => fs.rmSync(named.base, { recursive: true, force: true }));
  await named.runtime.tick();
  named.setActor("exec-rl", stopped({ "agent.fable": "1" }));
  await named.runtime.tick();
  assert.equal(named.task().stoppedBy, "limit");
});

test("Runs: an agent's own words about a rate limit are not a limit", async (t) => {
  for (const actor of [{ state: "done", report: { msg: "I added the rate limit middleware" } }, { state: "blocked", report: { msg: "Allow editing the rate limit test?" } }]) {
    const f = await rateLimitFixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await f.runtime.tick();
    f.setActor("exec-rl", actor);
    await f.runtime.tick();
    assert.equal(f.task().state, "running", actor.state);
    assert.equal(f.task().attempts.at(-1).rateLimitedAt, undefined);
  }
});

test("Runs: a run stopped by a limit can be reconciled, and starts again after Stop all", async (t) => {
  const held = async () => {
    const f = await rateLimitFixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await f.runtime.tick();
    f.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "agent.stop": "rate_limit", "agent.resume": "disabled" } });
    await f.runtime.tick();
    assert.equal(f.task().stoppedBy, "limit");
    return f;
  };
  // Its report arrives anyway: what ends the task then is not the limit.
  const reported = await held();
  reported.report("blocked", "The migration needs a decision");
  await reported.runtime.tick();
  assert.equal(reported.task().error, "The migration needs a decision");
  for (const item of [reported.task(), reported.task().attempts.at(-1)]) assert.deepEqual([item.stoppedBy, item.stoppedWhy], [undefined, undefined]);

  const closed = await held();
  closed.setActor("exec-rl", { gone: true });
  closed.setNow(closed.now + 24 * 3600_000);
  await closed.runtime.tick();
  await closed.runtime.command({ action: "reconcile", taskId: closed.taskId, attemptId: closed.task().attempts.at(-1).id, confirmStopped: true });
  closed.setActor("exec-rl", { state: "idle", labels: { "agent.account": "personal" } });
  await closed.runtime.command({ action: "resume", taskId: closed.taskId });
  await closed.runtime.tick();
  assert.equal(closed.task().state, "running");
  assert.equal(closed.sends.length, 2);

  // At the limit it can go on by itself in the same checkout, so it has not stopped.
  const resting = await held();
  const unlock = () => resting.runtime.command({ action: "reconcile", taskId: resting.taskId, attemptId: resting.task().attempts.at(-1).id, confirmStopped: true });
  await assert.rejects(unlock(), /can go on by itself at the reset/);
  resting.setActor("exec-rl", { unreadable: true });
  await assert.rejects(unlock(), /Could not read agent/);
  assert.equal(resting.task().attempts.at(-1).state, "running");
  resting.setActor("exec-rl", { state: "idle", labels: { "agent.account": "personal" } });
  await unlock();
  assert.equal(resting.task().attempts.at(-1).state, "abandoned");

  const off = await held();
  await assert.rejects(off.runtime.command({ action: "resume", taskId: off.taskId }), /may still be running/);
  await off.runtime.command({ action: "stop" });
  off.report("completed", "Done before the stop");
  await off.runtime.command({ action: "resume", taskId: off.taskId });
  assert.equal(off.runtime.read().engine.enabled, true);
  await off.runtime.tick();
  assert.equal(off.task().attempts[0].state, "reported");
});

test("a tick that comes before the first beat after a sleep already counts it", async (t) => {
  const f = await rateLimitFixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await f.runtime.tick();
  let now = f.now, wake, seen;
  const processRef = new EventEmitter(), timers = { ...globalThis, setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {} };
  const serving = serve(f.home, { processRef, timers, clock: () => now, eventWatch: (_addresses, schedule) => { wake = schedule; return { close() {} }; },
    runtimeFactory: () => ({ recover() {}, read: () => f.runtime.read(), tick: async () => { seen = f.task().attempts.at(-1).pausedMs ?? 0; } }) });
  await new Promise((resolve) => setImmediate(resolve));
  now += 3600_000;
  wake();
  processRef.emit("SIGTERM");
  await serving;
  assert.ok(seen > 3500_000, String(seen));
});

test("a second opinion never runs a check in the writer's Python environment, in any round", async (t) => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "relevo-venv-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home"), repo = path.join(base, "repo"), app = path.join(repo, "app.py");
  fs.mkdirSync(home); fs.mkdirSync(path.join(repo, ".venv", "bin"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".venv/\n"); fs.writeFileSync(app, "v = 1\n");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: ".venv/bin/pytest" } }));
  git("add", "."); git("commit", "-qm", "init");
  // Like an editable install: the environment's scripts run the project from the writer's folder.
  fs.writeFileSync(path.join(repo, ".venv", "pyvenv.cfg"), "");
  fs.writeFileSync(path.join(repo, ".venv", "bin", "pytest"), `#!/bin/sh\ncat '${app}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));
  const { prepareSnapshotReview, removeSnapshotReview } = await import("../runtime/worktree.mjs");
  const snap = await prepareSnapshotReview({ root: repo, home });
  t.after(() => removeSnapshotReview({ base: repo, path: snap.path }).catch(() => {}));
  fs.writeFileSync(app, "v = 2\n");

  const sends = [];
  const runCommand = async ([, ...args]) => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd: args[2] === "rev-1" ? snap.path : repo, turn: 1 }) };
    if (args[0] === "send") sends.push(args.at(-1));
    return { code: 0, stdout: "", stderr: "" };
  };
  let now = Date.parse("2026-01-02T03:04:05Z");
  const runtime = createRuntime({ home, userHome: home, runCommand, clock: () => now++, checksImpl: runChecks });
  const id = (await runtime.command({ action: "create", start: true, task: {
    goalId: "g1", title: "Second opinion · py", criteria: "Safe?", root: snap.path, reviewBase: snap.base, reviewSource: snap.source,
    executor: { address: "writer-1", label: "Writer" }, reviewer: { address: "rev-1", label: "Reviewer" },
    checks: [[".venv/bin/pytest"], ["sh", "-c", "cat app.py"], ["npm", "test"]], reviewOnly: true,
  } })).result.taskId;
  const task = () => runtime.read().tasks.find((x) => x.id === id);
  const until = async (done) => { for (let i = 0; i < 60 && !done(); i++) { await runtime.tick(); if (!done()) await new Promise((resolve) => setTimeout(resolve, 100)); } };
  const report = (attempt, body) => {
    const reports = path.join(home, "relevo-workflow", "reports"); fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, `${attempt.id}.json`), JSON.stringify({ attemptId: attempt.id, token: sends.at(-1).match(/"token":"([^"]+)"/)[1], ...body }));
  };
  const results = () => task().checksResult.map((c) => [c.argv[0], c.code, c.code === 0 ? c.stdout : c.stderr]);
  const reason = "checks not run: the Python environment belongs to the writer's folder";

  await until(() => sends.length === 1);
  assert.deepEqual(results(), [["sh", 0, "v = 1\n"], ["npm", "skipped", reason], [".venv/bin/pytest", "skipped", reason]]);
  assert.ok(sends[0].includes(reason), "the reviewer is told");

  report(task().attempts.at(-1), { status: "changes_requested", summary: "Fix v", findings: [{ level: "major", where: "app.py:1", issue: "bad", fix: "use 3" }] });
  await until(() => task().state === "needs_you");
  await runtime.command({ action: "decide", taskId: id, outcome: "changes", text: "Set v to 3", revision: task().revision });
  await until(() => sends.length === 2);
  fs.writeFileSync(app, "v = 3\n");
  report(task().attempts.at(-1), { status: "completed", summary: "Set v to 3" });
  await until(() => sends.length === 3);
  assert.equal(task().attempts.at(-1).role, "reviewer", "a check that did not run sends nothing back to the writer");
  assert.deepEqual(results(), [["sh", 0, "v = 3\n"], ["npm", "skipped", reason], [".venv/bin/pytest", "skipped", reason]]);
  assert.deepEqual(task().attempts.find((a) => a.role === "executor").tests, { passed: 1, total: 1 });
});

test("Runs: hookless Claude reviewer learns Fable and general rate limits from its session transcript, stays idempotent, and resists spoofs", async (t) => {
  const SID = "11111111-2222-4333-8444-555555555555";
  const f = await rateLimitFixture({ reviewOnly: true });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  f.setActor("rev-rl", { state: "idle", labels: { "agent.account": "work", "relevo.reviewer-session": SID, "agent.model": "fable" } });
  await f.runtime.tick();
  await f.runtime.tick();
  assert.equal(f.task().state, "running");

  const stopMs = f.now + 10_000, stopSec = Math.floor(stopMs / 1000);
  f.setNow(stopMs);
  const file = f.writeTranscript(".claude-work", SID, [{
    type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(stopMs).toISOString(),
    message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached · resets Mon 12:00am" }] },
  }]);
  f.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID, "agent.model": "fable" } });
  await f.runtime.tick();

  assert.equal(f.task().state, "blocked");
  assert.equal(f.task().stoppedBy, "limit");
  assert.match(f.task().stoppedWhy, /Wait or start another review\.$/);
  assert.equal(f.labelCalls.length, 1);
  assert.equal(f.actor("rev-rl").labels["agent.stop"], "rate_limit");
  assert.equal(f.actor("rev-rl").labels["agent.fable"], String(stopSec));
  assert.equal(f.actor("rev-rl").labels["agent.transcript"], file);

  // Subsequent ticks are idempotent: no redundant hc label calls.
  await f.runtime.tick();
  assert.equal(f.labelCalls.length, 1);

  // Non-Fable rate limit sets agent.stop=rate_limit and clears prior agent.fable.
  const genMs = stopMs + 20_000;
  f.setNow(genMs);
  f.writeQuota("work", { updated: genMs / 1000, rate_limits: { five_hour: { used_percentage: 100, resets_at: genMs / 1000 + 3600 } } });
  f.writeTranscript(".claude-work", SID, [{
    type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(genMs).toISOString(),
    message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your session limit · resets 3:45pm" }] },
  }]);
  await f.runtime.tick();
  assert.equal(f.actor("rev-rl").labels["agent.stop"], "rate_limit");
  assert.equal(f.actor("rev-rl").labels["agent.fable"], "");

  // Negative controls on the same fixture: spoofed user prompt, spoofed normal assistant reply, symlinked transcript,
  // invalid sessionId, hooked executor, and hooked reviewer reporting without relevo.reviewer-session.
  for (const [label, runCase] of [
    ["spoofed user prompt", async (fx) => {
      fx.writeTranscript(".claude-work", SID, [{ type: "user", timestamp: new Date(fx.now + 5000).toISOString(), message: { content: "Fable limit reached" } }]);
      fx.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
      await fx.runtime.tick();
      assert.equal(fx.task().state, "running");
      assert.equal(fx.actor("rev-rl").labels["agent.stop"], undefined);
    }],
    ["spoofed normal assistant reply", async (fx) => {
      fx.writeTranscript(".claude-work", SID, [{ type: "assistant", timestamp: new Date(fx.now + 5000).toISOString(), message: { model: "claude-fable-5-1", content: [{ type: "text", text: "Fable limit reached" }] } }]);
      fx.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
      await fx.runtime.tick();
      assert.equal(fx.task().state, "running");
      assert.equal(fx.actor("rev-rl").labels["agent.stop"], undefined);
    }],
    ["symlinked jsonl", async (fx) => {
      const target = path.join(fx.base, "outside.jsonl");
      fs.writeFileSync(target, `${JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(fx.now + 5000).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } })}\n`);
      const dir = path.join(fx.userHome, ".claude-work", "projects", "-repo");
      fs.mkdirSync(dir, { recursive: true });
      fs.symlinkSync(target, path.join(dir, `${SID}.jsonl`));
      fx.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
      await fx.runtime.tick();
      assert.equal(fx.task().state, "running");
      assert.equal(fx.labelCalls.length, 0);
    }],
    ["invalid sessionId", async (fx) => {
      fx.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": "../escape" } });
      await fx.runtime.tick();
      assert.equal(fx.task().state, "running");
      assert.equal(fx.labelCalls.length, 0);
    }],
    ["hooked reviewer without relevo.reviewer-session", async (fx) => {
      fx.writeTranscript(".claude-work", SID, [{ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(fx.now + 5000).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
      fx.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "agent.stop": "rate_limit" } });
      fx.report("completed", "Looks good");
      await fx.runtime.tick();
      assert.equal(fx.task().state, "needs_you");
      assert.equal(fx.labelCalls.length, 0, "never races with relevo-labels.sh on hooked reviewers");
    }],
  ]) {
    const fx = await rateLimitFixture({ reviewOnly: true });
    t.after(() => fs.rmSync(fx.base, { recursive: true, force: true }));
    fx.setActor("rev-rl", { state: "idle", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
    await fx.runtime.tick();
    await fx.runtime.tick();
    assert.equal(fx.task().state, "running", label);
    await runCase(fx);
  }

  // Hooked executor negative control: role === "executor" is never probed even if a synthetic limit exists.
  const execFx = await rateLimitFixture({ reviewOnly: false });
  t.after(() => fs.rmSync(execFx.base, { recursive: true, force: true }));
  execFx.setActor("exec-rl", { state: "idle", labels: { "agent.account": "personal" } });
  await execFx.runtime.tick();
  execFx.writeTranscript(".claude", SID, [{ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(execFx.now + 5000).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
  execFx.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal", "relevo.reviewer-session": SID } });
  await execFx.runtime.tick();
  assert.equal(execFx.task().state, "running");
  assert.equal(execFx.labelCalls.length, 0);
});

test("Runs: a run's limited reviewer goes on in its own tab, or is unlocked with that tab open", async (t) => {
  const SID = "33333333-4444-4555-8666-777777777777", labels = { "agent.account": "work", "relevo.reviewer-session": SID };
  const held = async () => {
    const f = await rateLimitFixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    f.setActor("rev-rl", { state: "idle", labels });
    await f.runtime.tick();
    f.report("completed", "Written");
    f.setActor("exec-rl", { state: "done", labels: { "agent.account": "personal" } });
    for (let i = 0; i < 4 && f.task().attempts.at(-1).role !== "reviewer"; i++) await f.runtime.tick();
    assert.equal(f.task().attempts.at(-1).role, "reviewer");
    f.writeTranscript(".claude-work", SID, [{ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(f.now + 5000).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
    f.setActor("rev-rl", { state: "done", labels });
    await f.runtime.tick();
    assert.equal(f.task().state, "blocked");
    assert.match(f.task().stoppedWhy, /Wait or go on in its tab\.$/);
    return f;
  };
  const went = await held();
  went.setActor("rev-rl", { state: "working", labels: went.actor("rev-rl").labels });
  await went.runtime.tick();
  assert.equal(went.task().state, "running");
  went.report("completed", "Clean");
  went.setActor("rev-rl", { state: "done", labels });
  await went.runtime.tick();
  assert.equal(went.task().state, "needs_you");

  const unlocked = await held(), last = () => unlocked.task().attempts.at(-1);
  await unlocked.runtime.command({ action: "reconcile", taskId: unlocked.taskId, attemptId: last().id, confirmStopped: true });
  assert.equal(last().state, "abandoned");
  await unlocked.runtime.command({ action: "resume", taskId: unlocked.taskId });
  await unlocked.runtime.tick();
  assert.deepEqual([last().role, unlocked.task().round], ["executor", 2], "a new round");

  const closed = await held(), now = closed.now / 1000;
  closed.actor("rev-rl").labels["relevo.wait-reset"] = `${now + 1800}:${now}:1`;
  await closed.runtime.tick();
  assert.equal(closed.task().state, "running");
  closed.setActor("rev-rl", { gone: true });
  await closed.runtime.tick();
  assert.match(closed.task().stoppedWhy, /can't open another reviewer\.$/);
});

test("Runs: hookless reviewer recovery, report-path single-write cleanup, stale limits, server_error, and unreadable tail", async (t) => {
  const SID = "22222222-3333-4444-8555-666666666666";

  // (a) Fable limit -> same-second real assistant answer + valid report clears agent.stop and relevo.wait-reset in one hc label.
  const a = await rateLimitFixture({ reviewOnly: true });
  t.after(() => fs.rmSync(a.base, { recursive: true, force: true }));
  a.setActor("rev-rl", { state: "idle", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
  await a.runtime.tick();
  await a.runtime.tick();
  assert.equal(a.task().state, "running");
  const t1 = a.now + 5000, t1Sec = Math.floor(t1 / 1000);
  a.setNow(t1);
  a.writeTranscript(".claude-work", SID, [{ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(t1).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
  a.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
  await a.runtime.tick();
  assert.equal(a.task().state, "blocked");
  a.actor("rev-rl").labels["relevo.wait-reset"] = `${t1Sec + 3600}:${t1Sec}:1`;
  a.labelCalls.length = 0;
  // Same-second answer + report.
  a.writeTranscript(".claude-work", SID, [
    { type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(t1).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } },
    { type: "assistant", timestamp: new Date(t1).toISOString(), message: { model: "claude-fable-5-1", content: [{ type: "text", text: "Done reviewing." }] } },
  ]);
  a.report("completed", "Clean");
  await a.runtime.tick();
  assert.equal(a.task().state, "needs_you");
  assert.equal(a.labelCalls.length, 1, "single hc label write on report path");
  assert.equal(a.actor("rev-rl").labels["agent.stop"], "");
  assert.equal(a.actor("rev-rl").labels["relevo.wait-reset"], "");

  // (b) Valid report followed by a Fable limit on the closing message preserves agent.fable, clears agent.stop, and completes.
  const b = await rateLimitFixture({ reviewOnly: true });
  t.after(() => fs.rmSync(b.base, { recursive: true, force: true }));
  b.setActor("rev-rl", { state: "idle", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
  await b.runtime.tick();
  await b.runtime.tick();
  assert.equal(b.task().state, "running");
  const tb = b.now + 5000, tbSec = Math.floor(tb / 1000);
  b.setNow(tb);
  const bFile = b.writeTranscript(".claude-work", SID, [{ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(tb).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
  b.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID, "agent.stop": "rate_limit" } });
  b.report("completed", "Report written before closing Fable error");
  await b.runtime.tick();
  assert.equal(b.task().state, "needs_you");
  assert.equal(b.labelCalls.length, 1);
  assert.equal(b.actor("rev-rl").labels["agent.fable"], String(tbSec));
  assert.equal(b.actor("rev-rl").labels["agent.transcript"], bFile);
  assert.equal(b.actor("rev-rl").labels["agent.stop"], "");

  // (c) Stale earlier limit (at < attemptStartSec), (d) server_error, (e) newer user prompt clear agent.stop, while unreadable tail preserves it.
  const c = await rateLimitFixture({ reviewOnly: true });
  t.after(() => fs.rmSync(c.base, { recursive: true, force: true }));
  c.setActor("rev-rl", { state: "idle", labels: { "agent.account": "work", "relevo.reviewer-session": SID } });
  await c.runtime.tick();
  await c.runtime.tick();
  assert.equal(c.task().state, "running");
  // Stale limit from 10 minutes before attempt start clears stale agent.stop.
  c.writeTranscript(".claude-work", SID, [{ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(c.now - 600_000).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
  c.setActor("rev-rl", { state: "done", labels: { "agent.account": "work", "relevo.reviewer-session": SID, "agent.stop": "rate_limit" } });
  await c.runtime.tick();
  assert.equal(c.actor("rev-rl").labels["agent.stop"], "");

  // rate_limit followed by server_error clears agent.stop.
  const tc = c.now + 5000;
  c.setNow(tc);
  c.writeTranscript(".claude-work", SID, [{ type: "assistant", isApiErrorMessage: true, error: "server_error", timestamp: new Date(tc).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } }]);
  c.actor("rev-rl").labels["agent.stop"] = "rate_limit";
  await c.runtime.tick();
  assert.equal(c.actor("rev-rl").labels["agent.stop"], "");

  // Newer user prompt clears agent.stop.
  c.writeTranscript(".claude-work", SID, [
    { type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(tc).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] } },
    { type: "user", timestamp: new Date(tc + 1000).toISOString(), message: { content: "continue" } },
  ]);
  c.actor("rev-rl").labels["agent.stop"] = "rate_limit";
  await c.runtime.tick();
  assert.equal(c.actor("rev-rl").labels["agent.stop"], "");

  // Unreadable/empty tail preserves existing agent.stop.
  c.writeTranscript(".claude-work", SID, ["{broken"]);
  c.actor("rev-rl").labels["agent.stop"] = "rate_limit";
  c.actor("rev-rl").labels["agent.fable"] = String(Math.floor(tc / 1000));
  await c.runtime.tick();
  assert.equal(c.actor("rev-rl").labels["agent.stop"], "rate_limit");
});
