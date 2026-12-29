import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as coordinator from '../runtime/coordinator.mjs';
import { tokenHash } from '../runtime/validation.mjs';
import {
  MAX_FEEDBACK,
  MAX_STORED_PROMPT,
  applyAssignReviewer,
  applyCommitResult,
  applyDecision,
  applyPauseOrResume,
  applyReconcile,
  applyRecover,
  applyRetryReview,
  applyRetryReviewerOpen,
  applyRetryTask,
  applyReviewerOpenFailed,
  applyStopAll,
  assertLocalReviewer,
  assertRetryText,
  buildAttemptPrompt,
  checksLine,
  commitNote,
  failedChecks,
  findBrokenCheck,
  needsVenv,
  proves,
  redactPrompt,
  skippedCheck,
  statusFilePath,
  withoutVenv,
} from '../runtime/coordinator-transitions.mjs';

const makeLogger = () => {
  const events = [];
  return {
    events,
    log(doc, task, type, detail, actor) {
      events.push({ taskId: task?.id ?? null, type, detail, actor });
    },
  };
};

const baseTask = (overrides = {}) => ({
  id: 't1',
  title: 'Ship feature',
  criteria: 'Tests pass',
  root: '/repo',
  state: 'planned',
  paused: false,
  round: 0,
  maxRounds: 2,
  maxMinutes: 20,
  checks: [['npm', 'test']],
  checksResult: [],
  attempts: [],
  decisions: [],
  messages: [],
  executor: { address: 'exec-1', label: 'Exec' },
  reviewer: { address: 'rev-1', label: 'Rev' },
  revision: 'rev-hash',
  ...overrides,
});

const baseDoc = (tasks = [baseTask()], overrides = {}) => ({
  engine: { enabled: false, stops: 0, maxConcurrent: 1 },
  tasks,
  plans: [],
  ...overrides,
});

test('coordinator.mjs preserves its exported API contract', () => {
  assert.deepEqual(
    Object.keys(coordinator).sort(),
    ['attemptDue', 'changeOf', 'checkoutBusy', 'createRuntime', 'slotWait'],
  );
});

test('failedChecks filters non-zero codes, tails stdout/stderr to 2000 chars, and caps at MAX_FEEDBACK', () => {
  const longOut = `head-${'a'.repeat(2500)}-tail`;
  const msg = failedChecks([
    { argv: ['ok'], code: 0, stdout: 'ignored', stderr: '' },
    { argv: ['npm', 'test'], code: 1, stdout: longOut, stderr: 'err' },
  ]);
  assert.match(msg, /^Checks failed: /);
  assert.ok(!msg.includes('ignored'));
  assert.ok(msg.includes('-tail'));
  assert.ok(!msg.includes('head-'));

  const huge = failedChecks(Array.from({ length: 10 }, (_, i) => ({
    argv: [`cmd-${i}`], code: 2, stdout: 'x'.repeat(2000), stderr: 'y'.repeat(2000),
  })));
  assert.equal(huge.length, MAX_FEEDBACK);
});

test('findBrokenCheck matches string spawn error codes and ignores numeric, timeout and cancelled codes', () => {
  assert.equal(findBrokenCheck([{ code: 0 }, { code: 1 }, { code: 'timeout' }, { code: 'cancelled' }]), null);
  const broken = { argv: ['missing-bin'], code: 'ENOENT', stderr: 'not found' };
  assert.deepEqual(findBrokenCheck([{ code: 1 }, { code: 'timeout' }, broken]), broken);
});

test('commitNote, proves, redactPrompt, statusFilePath, assertLocalReviewer and assertRetryText behave as expected', () => {
  assert.deepEqual(commitNote({}), {});
  assert.deepEqual(commitNote({ failure: 'nope' }), { commitError: 'nope' });
  assert.deepEqual(commitNote({ warning: 'stale index' }), { commitWarning: 'stale index' });
  assert.deepEqual(commitNote({ failure: 'f', warning: 'w' }), { commitError: 'f', commitWarning: 'w' });

  const secret = 'tok-123';
  const hashed = { id: 'a1', tokenHash: tokenHash(secret), token: 'ignored-legacy' };
  assert.equal(proves(hashed, { attemptId: 'a1', token: secret }), true);
  assert.equal(proves(hashed, { attemptId: 'a1', token: 'ignored-legacy' }), false);
  assert.equal(proves(hashed, { attemptId: 'other', token: secret }), false);
  const legacy = { id: 'a2', token: 'legacy-tok' };
  assert.equal(proves(legacy, { attemptId: 'a2', token: 'legacy-tok' }), true);
  assert.equal(proves(legacy, { attemptId: 'a2', token: 'wrong' }), false);

  const redacted = redactPrompt(`start ${secret} middle ${secret} end`, secret);
  assert.equal(redacted, 'start <token> middle <token> end');
  const capped = redactPrompt('z'.repeat(MAX_STORED_PROMPT + 50), 'nope');
  assert.equal(capped.length, MAX_STORED_PROMPT + 1);
  assert.ok(capped.endsWith('…'));

  assert.equal(statusFilePath('/tmp/reports', 'att-9'), path.join('/tmp/reports', 'att-9.status.json'));

  assert.doesNotThrow(() => assertLocalReviewer({ address: 'local-agent' }));
  assert.throws(() => assertLocalReviewer({ address: 'remote/agent' }), /Choose a local reviewer/);
  assert.throws(() => assertLocalReviewer(null), /Choose a local reviewer/);

  assert.doesNotThrow(() => assertRetryText('Fix failing test'));
  assert.throws(() => assertRetryText('   '), /Say what the next try should fix/);
});

test('buildAttemptPrompt renders executor, reviewer and pr-reviewer with the given mustFix', () => {
  const reportsDir = '/tmp/state/reports';
  const task = baseTask({
    reviewRules: [{ id: 'r1', text: 'Always check null paths' }],
    worktree: { baseCommit: 'abcdef1234567890' },
  });

  const execPrompt = buildAttemptPrompt({
    task,
    attempt: { id: 'a-exec', role: 'executor', token: 'secret-1' },
    preferences: [],
    reportsDir,
    mustFix: 'blocker',
  });
  assert.ok(execPrompt.includes(path.join(reportsDir, 'a-exec.status.json')));
  assert.ok(execPrompt.includes(path.join(reportsDir, 'a-exec.json')));
  assert.ok(!execPrompt.includes('Always check null paths'));

  const revPrompt = buildAttemptPrompt({
    task,
    attempt: { id: 'a-rev', role: 'reviewer', token: 'secret-2' },
    preferences: [],
    change: '+added line',
    reportsDir,
    mustFix: 'blocker',
  });
  assert.ok(revPrompt.includes('fix every finding at blocker or above'));
  assert.ok(revPrompt.includes('+added line'));
  assert.ok(revPrompt.includes('Always check null paths'));

  const prPrompt = buildAttemptPrompt({
    task: baseTask({
      executor: null,
      pr: { url: 'https://github.com/org/repo/pull/42' },
      prChecks: 'CI green',
    }),
    attempt: { id: 'a-pr', role: 'reviewer', token: 'secret-3' },
    preferences: [],
    change: '+pr change',
    reportsDir,
    mustFix: 'minor',
  });
  assert.ok(prPrompt.includes('https://github.com/org/repo/pull/42'));
  assert.ok(prPrompt.includes('CI green'));
  assert.ok(prPrompt.includes('"proof":"The code path or evidence, briefly"'));
});

test('reviewer assignment, open-failure stale guard, and retry-reviewer-open transitions', () => {
  const logger = makeLogger();
  const task = baseTask({
    state: 'needs_review',
    reviewer: null,
    attempts: [{ id: 'a1', role: 'executor', state: 'reported' }],
    reviewLater: { account: 'codex', label: 'Codex' },
    reviewerOpening: 'a1:0',
  });
  const doc = baseDoc([task]);

  const stale = applyReviewerOpenFailed(doc, { taskId: 't1', opening: 'other', error: 'boom' }, logger);
  assert.deepEqual(stale, { taskId: 't1', stale: true });
  assert.equal(task.reviewerOpenError, undefined);

  const failed = applyReviewerOpenFailed(doc, { taskId: 't1', opening: 'a1:0', error: '  failed to open  ', mark: 'm1' }, logger);
  assert.deepEqual(failed, { taskId: 't1' });
  assert.equal(task.reviewerOpenError, 'failed to open');
  assert.equal(task.reviewerLeft, 'm1');
  assert.equal('reviewerOpening' in task, false);

  const retried = applyRetryReviewerOpen(doc, 't1', logger);
  assert.deepEqual(retried, { taskId: 't1' });
  assert.equal(task.reviewerOpenError, null);
  assert.equal(task.waitsFor, 'Opening its reviewer');
  assert.equal(task.reviewerRetries, 1);

  assert.throws(
    () => applyAssignReviewer(doc, { taskId: 't1', reviewer: { address: 'exec-1', label: 'Same' } }, logger),
    /The reviewer must be another agent/,
  );

  const assigned = applyAssignReviewer(doc, { taskId: 't1', reviewer: { address: 'rev-2', label: '' } }, logger);
  assert.deepEqual(assigned, { taskId: 't1' });
  assert.deepEqual(task.reviewer, { address: 'rev-2', label: 'Codex' });
  assert.equal(doc.engine.enabled, true);
});

test('applyStopAll increments stops, pauses active tasks, and stops running checks only', () => {
  const logger = makeLogger();
  const active = baseTask({ id: 't1', state: 'running', attempts: [{ id: 'a1', state: 'running', checksRun: 'running' }] });
  const done = baseTask({ id: 't2', state: 'accepted', paused: false, attempts: [] });
  const doc = baseDoc([active, done], { engine: { enabled: true, stops: 1, maxConcurrent: 1 } });

  applyStopAll(doc, logger);
  assert.equal(doc.engine.enabled, false);
  assert.equal(doc.engine.stops, 2);
  assert.equal(active.paused, true);
  assert.equal(active.attempts[0].checksRun, 'stopped');
  assert.equal(done.paused, false);
});

test('applyRetryTask, applyRetryReview, applyReconcile, applyCommitResult, and applyRecover', () => {
  const logger = makeLogger();
  const clock = () => Date.parse('2026-04-01T12:00:00Z');

  const stuck = baseTask({ state: 'blocked', round: 2, maxRounds: 2, error: 'stuck', stoppedBy: 'error', stoppedWhy: 'err' });
  const doc = baseDoc([stuck]);
  applyRetryTask(doc, 't1', { text: 'Try again' }, { clock, log: logger.log });
  assert.equal(stuck.maxRounds, 3);
  assert.equal(stuck.state, 'ready');
  assert.equal(stuck.nextRole, 'executor');
  assert.equal(stuck.feedback, 'Try again');
  assert.equal('stoppedBy' in stuck, false);
  assert.equal(doc.engine.enabled, true);

  const revBlocked = baseTask({
    state: 'blocked',
    revision: 'r1',
    checksResult: [{ code: 0 }],
    attempts: [{ id: 'a1', role: 'reviewer', state: 'reported' }],
  });
  applyRetryReview(baseDoc([revBlocked]), 't1', 'r1', logger);
  assert.equal(revBlocked.state, 'needs_review');
  assert.equal(revBlocked.nextRole, 'reviewer');

  const uncertain = baseTask({
    state: 'blocked',
    attempts: [{ id: 'a1', state: 'running', delivery: 'uncertain' }],
  });
  applyReconcile(baseDoc([uncertain]), 't1', 'a1', { clock, log: logger.log });
  assert.equal(uncertain.attempts[0].state, 'abandoned');
  assert.equal(uncertain.attempts[0].delivery, 'reconciled');
  assert.equal(uncertain.paused, true);
  assert.throws(
    () => applyReconcile(baseDoc([uncertain]), 't1', 'wrong', { clock, log: logger.log }),
    /Attempt changed/,
  );

  const wtTask = baseTask({ worktree: { branch: 'relevo/a' } });
  const wtDoc = baseDoc([wtTask]);
  applyCommitResult(wtDoc, wtTask, {}, logger);
  assert.equal(wtTask.worktree.settled, true);
  applyCommitResult(wtDoc, wtTask, { sha: '1234567890', warning: 'index stale' }, logger);
  assert.equal(wtTask.worktree.commit, '1234567890');
  assert.equal(wtTask.worktree.indexStale, true);
  applyCommitResult(wtDoc, wtTask, { failure: 'failed', final: true }, logger);
  assert.equal(wtTask.worktree.cantLand, true);

  const sendingTask = baseTask({
    state: 'running',
    attempts: [{ id: 'a1', delivery: 'sending' }],
    messages: [{ id: 'm1', status: 'sending' }, { id: 'm2', status: 'queued' }],
  });
  applyRecover(baseDoc([sendingTask]), logger);
  assert.equal(sendingTask.attempts[0].delivery, 'uncertain');
  assert.equal(sendingTask.state, 'blocked');
  assert.equal(sendingTask.messages[0].status, 'uncertain');
  assert.equal(sendingTask.messages[1].status, 'queued');
});

test('applyPauseOrResume handles pause, checksStopped resume, reviewOnly reset, and unknown action', () => {
  const logger = makeLogger();
  const stoppedChecks = baseTask({
    state: 'running',
    paused: true,
    attempts: [{ id: 'a1', state: 'running', checksRun: 'stopped', delivery: 'uncertain' }],
  });
  const doc1 = baseDoc([stoppedChecks]);
  applyPauseOrResume(doc1, 't1', 'resume', logger);
  assert.equal(stoppedChecks.paused, false);
  assert.equal(stoppedChecks.state, 'running');
  assert.equal(doc1.engine.enabled, true);

  const secondOpinion = baseTask({ state: 'blocked', reviewOnly: true, feedback: null });
  const doc2 = baseDoc([secondOpinion]);
  applyPauseOrResume(doc2, 't1', 'resume', logger);
  assert.equal(secondOpinion.state, 'ready');
  assert.equal(secondOpinion.nextRole, 'checks');

  applyPauseOrResume(doc2, 't1', 'pause', logger);
  assert.equal(secondOpinion.paused, true);

  assert.throws(
    () => applyPauseOrResume(doc2, 't1', 'bogus', logger),
    /Unknown workflow action/,
  );
});

test('applyDecision handles accept, changes, defer, stale revision, and planScopeIssue', () => {
  const logger = makeLogger();
  const clock = () => Date.parse('2026-04-01T12:00:00Z');

  const tAccept = baseTask({ state: 'needs_you', revision: 'rev-1' });
  const doc = baseDoc([tAccept]);
  assert.throws(
    () => applyDecision(doc, tAccept, { outcome: 'accept', revision: 'old' }, 'rev-1', { clock, planScopeIssue: () => null, log: logger.log }),
    /This review is stale/,
  );
  assert.throws(
    () => applyDecision(doc, tAccept, { outcome: 'accept', revision: 'rev-1' }, 'rev-1', { clock, planScopeIssue: () => 'Goal changed', log: logger.log }),
    /Goal changed/,
  );

  applyDecision(doc, tAccept, { outcome: 'accept', revision: 'rev-1', text: 'Looks good' }, 'rev-1', { clock, planScopeIssue: () => null, log: logger.log });
  assert.equal(tAccept.state, 'accepted');
  assert.equal(tAccept.paused, false);

  const tChanges = baseTask({ state: 'needs_you', revision: 'rev-2' });
  const doc2 = baseDoc([tChanges]);
  applyDecision(doc2, tChanges, { outcome: 'changes', revision: 'rev-2', text: 'Fix edge case' }, 'rev-2', { clock, planScopeIssue: () => null, log: logger.log });
  assert.equal(tChanges.state, 'ready');
  assert.equal(tChanges.nextRole, 'executor');
  assert.equal(tChanges.feedback, 'Fix edge case');
  assert.equal(doc2.engine.enabled, true);

  const tDefer = baseTask({ state: 'needs_you', revision: 'rev-3' });
  applyDecision(baseDoc([tDefer]), tDefer, { outcome: 'defer', revision: 'rev-3' }, 'rev-3', { clock, planScopeIssue: () => null, log: logger.log });
  assert.equal(tDefer.paused, true);
  assert.equal(tDefer.state, 'needs_you');
});

test('without the writer\'s Python environment, only a check that counts on it is skipped, and a skipped check is no failure', () => {
  for (const argv of [['uv', 'run', 'pytest'], ['tox'], ['npm', 'test'], ['/opt/bin/uv', 'run', 'pytest'], ['make', 'test'], ['./check.sh'], ['sh', '-c', 'uv run pytest']]) assert.equal(needsVenv(argv), false, argv.join(' '));
  for (const argv of [['pytest'], ['.venv/bin/pytest'], ['venv/bin/tox'], ['python3.12', '-m', 'pytest'], ['sh', '-c', '. /src/.venv/bin/activate && pytest'], ['poetry', 'run', 'pytest']]) assert.equal(needsVenv(argv), true, argv.join(' '));

  const skipped = skippedCheck(['pytest'], 'now'), passed = { argv: ['npm', 'test'], code: 0 }, failed = { argv: ['npm', 'run', 'lint'], code: 1 };
  assert.equal(findBrokenCheck([skipped]), null);
  assert.doesNotMatch(failedChecks([skipped, failed]), /pytest/);
  assert.equal(checksLine([]), 'No checks configured');
  assert.equal(checksLine([passed, failed]), '1 of 2 checks passed');
  assert.equal(checksLine([passed, skipped]), '1 of 1 checks passed, 1 not run');
  assert.equal(checksLine([skipped]), skipped.stderr);

  for (const stderr of ['sh: .venv/bin/pytest: No such file or directory', 'sh: 1: .venv/bin/pytest: not found', "make: *** No rule to make target `.venv/bin/pytest', needed by `test'.  Stop.", 'error: Failed to spawn: `pytest`']) {
    assert.deepEqual(withoutVenv({ argv: ['npm', 'test'], code: 127, stdout: 'unit ok', stderr, at: 'now' }), { ...skippedCheck(['npm', 'test'], 'now'), stdout: 'unit ok' }, stderr);
  }
  for (const check of [passed, { ...failed, stderr: 'sh: vitest: command not found' }, { ...failed, stdout: '1 failed' }]) assert.equal(withoutVenv(check), check, 'any other result stays');

  const task = baseTask({ state: 'blocked', revision: 'rev-1', maxRounds: 2, checksResult: [passed, skipped], attempts: [{ role: 'reviewer', state: 'reported' }] });
  applyRetryReview(baseDoc([task]), task.id, 'rev-1', { log: () => {} });
  assert.equal(task.state, 'needs_review');
});
