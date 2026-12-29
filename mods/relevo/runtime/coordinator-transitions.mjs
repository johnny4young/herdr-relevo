import path from 'node:path';
import { taskById, uid } from './store.mjs';
import { renderRole } from './roles.mjs';
import { preferenceContext } from '../lib/workflow-preferences.js';
import { formatReviewRulesBlock } from '../lib/review-rules.js';
import { checksStopped, limitHeld, reviewerOpenFailed, reviewerOpening } from '../lib/engine.js';
import { TEXT_MAX } from '../lib/run-report.js';
import { terminalStates, text, recipient, tokenHash, actorRoot } from './validation.mjs';

export const MAX_FEEDBACK = 8000, MAX_STORED_PROMPT = 12000;

// Commands that count on an environment already there, or name one. Any other runs, and how it fails says if it needed it.
const PYTHON = /^(python[\d.]*|pytest|poetry|pipenv|pdm|coverage|mypy)$/;
export const needsVenv = (argv) => PYTHON.test(path.basename(argv[0])) || argv.some((arg) => /venv\/(bin|Scripts)\//.test(arg));
export const skippedCheck = (argv, at) => ({ argv, code: 'skipped', stdout: '', stderr: "checks not run: the Python environment belongs to the writer's folder", at });

export const checkFailed = (check) => check.code !== 0 && check.code !== 'skipped';
// A script, a Makefile or uv that reached for the environment left behind says its path or command wasn't there.
const missedVenv = (check) => checkFailed(check) && /venv\/.*(no such file|not found|ENOENT)|no rule to make target .*venv|^error: Failed to spawn/im.test(`${check.stderr}\n${check.stdout}`);
export const withoutVenv = (check) => (missedVenv(check) ? { ...skippedCheck(check.argv, check.at), stdout: check.stdout } : check);

export function checksLine(checks) {
  const skipped = checks.filter((check) => check.code === 'skipped'), ran = checks.length - skipped.length;
  if (!checks.length) return 'No checks configured';
  if (!ran) return skipped[0].stderr;
  return `${checks.filter((check) => check.code === 0).length} of ${ran} checks passed${skipped.length ? `, ${skipped.length} not run` : ''}`;
}

export const failedChecks = (checks) => `Checks failed: ${JSON.stringify(checks.filter(checkFailed).map((check) => ({
  argv: check.argv, code: check.code, stdout: String(check.stdout ?? '').slice(-2000), stderr: String(check.stderr ?? '').slice(-2000) })))}`.slice(0, MAX_FEEDBACK);

export const findBrokenCheck = (checks) => checks.find((check) => typeof check.code === 'string' && !['timeout', 'cancelled', 'skipped'].includes(check.code)) ?? null;

// What the person hears of an acceptance whose commit did not land, or landed without its index.
export const commitNote = ({ failure, warning }) => ({ ...(failure ? { commitError: failure } : {}), ...(warning ? { commitWarning: warning } : {}) });

export const proves = (attempt, written) => written?.attemptId === attempt.id && (attempt.tokenHash ? tokenHash(written.token) === attempt.tokenHash : written.token === attempt.token);

export function redactPrompt(fullPrompt, token) {
  const stored = fullPrompt.split(token).join('<token>');
  return stored.length > MAX_STORED_PROMPT ? `${stored.slice(0, MAX_STORED_PROMPT)}…` : stored;
}

export const statusFilePath = (reportsDir, attemptId) => path.join(reportsDir, `${attemptId}.status.json`);

// The words of each role live in roles/<role>.md; this only fills them in.
export function buildAttemptPrompt({ task, attempt, preferences, change = '', reportsDir, mustFix }) {
  const proof = { attemptId: attempt.id, token: attempt.token }, reviewer = attempt.role === 'reviewer';
  const prefText = preferenceContext(preferences);
  const rulesBlock = reviewer ? formatReviewRulesBlock(task.reviewRules, uid()) : '';
  const combinedPreferences = [prefText, rulesBlock].filter(Boolean).join('\n\n');
  return renderRole(reviewer && task.pr ? 'pr-reviewer' : attempt.role, {
    ci: task.prChecks ?? '', pr: task.pr?.url ?? '',
    taskId: task.id, attemptId: attempt.id, title: task.title, criteria: task.criteria, root: actorRoot(task, attempt.role),
    feedback: task.feedback ?? '', change, base: (task.reviewBase ?? task.worktree?.baseCommit)?.slice(0, 12) ?? 'HEAD', maxMinutes: String(task.maxMinutes), mustFix,
    checks: task.checks.length ? `Configured checks: ${JSON.stringify(task.checks)}` : 'No automated check command was configured; report that limitation.',
    checkResults: JSON.stringify(task.checksResult.map((check) => ({ argv: check.argv, code: check.code, stdout: check.stdout?.slice(-2000), stderr: check.stderr?.slice(-2000) }))).slice(0, 16000),
    preferences: combinedPreferences,
    statusFile: statusFilePath(reportsDir, attempt.id), statusExample: JSON.stringify({ ...proof, line: 'Fixing the two failing tests', done: 40, left: 15 }),
    reportFile: path.join(reportsDir, `${attempt.id}.json`),
    reportExample: JSON.stringify(reviewer
      ? { ...proof, status: 'changes_requested', summary: 'Your verdict in plain words', findings: [{ level: 'major', where: 'src/file.js:12', issue: task.pr ? 'One or two sentences: what breaks and for whom' : 'What is wrong, with proof', ...(task.pr ? { proof: 'The code path or evidence, briefly' } : {}), fix: 'What to do instead' }], notRun: [], notProven: [] }
      : { ...proof, status: 'completed', summary: 'What the person now sees or can do', details: ['What changed', 'How it was checked'], decidedOnMyOwn: [], notProven: [],
        commit: { subject: 'fix(settings): open the practice step on the Dictation tab', body: 'Why the change, in a few plain lines.' } }),
  });
}

export function assertLocalReviewer(reviewer) {
  if (!recipient(reviewer) || reviewer.address.includes('/')) throw Error('Choose a local reviewer');
}

export function assertRetryText(value) {
  if (!text(value, TEXT_MAX)) throw Error('Say what the next try should fix');
}

export function applyAssignReviewer(doc, payload, { log }) {
  const task = taskById(doc, payload.taskId);
  if (!task.reviewLater || task.reviewer) throw Error('This task already has its reviewer');
  if (['accepted', 'cancelled'].includes(task.state)) throw Error('This task ended while its reviewer opened');
  if (task.executor?.address === payload.reviewer.address) throw Error('The reviewer must be another agent');
  task.reviewer = { address: payload.reviewer.address, label: payload.reviewer.label || task.reviewLater.label };
  task.waitsFor = null; task.reviewerOpenError = null; delete task.reviewerOpening; doc.engine.enabled = true;
  log(doc, task, 'Reviewer opened', task.reviewer.label);
  return { taskId: task.id };
}

export function applyReviewerOpenFailed(doc, payload, { log }) {
  const reason = String(payload.error ?? '').trim().slice(0, 500) || 'It gave no reason';
  const task = taskById(doc, payload.taskId);
  // It has a reviewer by now, or another opening is under way: this failure says nothing about it.
  if (task.state !== 'needs_review' || !task.reviewLater || task.reviewer || payload.opening !== reviewerOpening(task)) return { taskId: task.id, stale: true };
  task.reviewerOpenError = reason; task.waitsFor = null; delete task.reviewerOpening;
  task.reviewerLeft = typeof payload.mark === 'string' ? payload.mark.slice(0, 100) : null;
  log(doc, task, 'Reviewer did not open', reason);
  return { taskId: task.id };
}

export function applyRetryReviewerOpen(doc, taskId, { log }) {
  const task = taskById(doc, taskId);
  if (!reviewerOpenFailed(task)) throw Error('This task has no reviewer to open again');
  task.reviewerOpenError = null; task.waitsFor = 'Opening its reviewer'; task.paused = false;
  task.reviewerRetries = (task.reviewerRetries ?? 0) + 1;
  log(doc, task, 'Retrying reviewer', task.reviewLater.label || task.reviewLater.account, 'Human');
  return { taskId: task.id };
}

export function applyStopAll(doc, { log }) {
  doc.engine.enabled = false;
  // Counted, so checks learn of a stop even when a resume has already enabled the engine again.
  doc.engine.stops = (doc.engine.stops ?? 0) + 1;
  for (const task of doc.tasks.filter((t) => !terminalStates.has(t.state))) {
    task.paused = true;
    const attempt = task.attempts.at(-1);
    if (attempt?.state === 'running' && attempt.checksRun) attempt.checksRun = 'stopped';
  }
  log(doc, null, 'Coordinator stopped', 'No new dispatches. Running agents keep their sessions.', 'Human');
}

export function applyRetryTask(doc, taskId, payload, { clock, log }) {
  const task = taskById(doc, taskId);
  if (!['blocked', 'failed'].includes(task.state) || !task.executor || task.pr || task.worktree?.removed) throw Error('Only a stuck run with its writer can try again');
  if (task.attempts.at(-1)?.state === 'running') throw Error('An attempt is still running');
  task.maxRounds = Math.max(task.maxRounds, task.round + 1); task.error = null; delete task.stoppedBy; delete task.stoppedWhy;
  task.decisions.push({ id: uid(), outcome: 'retry', text: payload.text.slice(0, TEXT_MAX), revision: task.revision, at: new Date(clock()).toISOString() });
  task.state = 'ready'; task.nextRole = 'executor'; task.feedback = payload.text; task.paused = false; doc.engine.enabled = true;
  log(doc, task, 'Human decision', `retry: ${payload.text}`, 'Human');
}

export function applyRetryReview(doc, taskId, current, { log }) {
  const task = taskById(doc, taskId);
  if (task.state !== 'blocked' || task.attempts.at(-1)?.role !== 'reviewer' || task.attempts.at(-1)?.state !== 'reported' || task.revision !== current || task.checksResult.some(checkFailed)) throw Error('A fresh implementation and checks are required before retrying review');
  if (task.attempts.filter((attempt) => attempt.role === 'reviewer').length >= task.maxRounds + 1) throw Error('Review retry budget exhausted');
  task.state = 'needs_review'; task.nextRole = 'reviewer'; task.paused = false; task.error = null; doc.engine.enabled = true;
  log(doc, task, 'Review retry requested', 'Same checked revision; independent reviewer will reassess it', 'Human');
}

export function applyReconcile(doc, taskId, activeId, { clock, log }) {
  const task = taskById(doc, taskId), attempt = task.attempts.at(-1);
  if (attempt?.id !== activeId) throw Error('Attempt changed');
  attempt.state = 'abandoned'; attempt.delivery = 'reconciled'; task.paused = true; attempt.endedAt ??= new Date(clock()).toISOString();
  task.error = 'Attempt reconciled as stopped. Resume starts a fresh bounded attempt.';
  log(doc, task, 'Attempt reconciled by human', `Stopped attempt ${attempt.id}; no resend`, 'Human');
}

export function applyPauseOrResume(doc, taskId, action, { log }) {
  const task = taskById(doc, taskId);
  if (action === 'pause') { task.paused = true; log(doc, task, 'Task paused', 'New dispatches paused; current agent may finish', 'Human'); return; }
  if (!['start', 'resume'].includes(action)) throw Error('Unknown workflow action');
  if (task.planId && (doc.plans ?? []).some((plan) => plan.id === task.planId && plan.state === 'planned')) throw Error('Start this work through Start plan');
  if (terminalStates.has(task.state)) throw Error('Create a new task after acceptance or cancellation');
  // Its report is in and its agent done: only the checks are left, whatever the attempt's delivery or state said before.
  if (checksStopped(task)) {
    task.paused = false; task.error = null; task.state = 'running'; delete task.stoppedBy; delete task.stoppedWhy; doc.engine.enabled = true;
    log(doc, task, 'Task resumed', 'Its stopped checks start again', 'Human');
    return;
  }
  // Only the coordinator starts again: its agent may have reported since, or still goes on after the reset.
  if (limitHeld(task) && (task.paused || !doc.engine.enabled)) {
    task.paused = false; doc.engine.enabled = true;
    log(doc, task, 'Task resumed', 'Its agent is still at a plan limit', 'Human');
    return;
  }
  if (task.attempts.at(-1)?.delivery === 'uncertain') throw Error('Delivery is uncertain. Inspect the agent and reconcile this attempt before resuming.');
  if (task.state === 'blocked' && task.attempts.at(-1)?.state === 'running') throw Error('This attempt may still be running. Await its report or cancel and inspect the session.');
  task.paused = false; task.error = null; delete task.stoppedBy; delete task.stoppedWhy; doc.engine.enabled = true;
  if (['planned', 'blocked', 'failed'].includes(task.state)) {
    if (task.round >= task.maxRounds) throw Error('Attempt budget exhausted. Create a new bounded task.');
    // A second opinion nobody asked to change starts again at its checks, never at the agent whose work it is.
    task.state = 'ready'; task.nextRole = task.reviewOnly && !task.feedback ? 'checks' : 'executor';
  }
  log(doc, task, action === 'start' ? 'Task started' : 'Task resumed', 'Ready work runs when dependencies and agents are available', 'Human');
}

// `settled`: the branch already had what was accepted. `cantLand`: a retry is refused for good, so the run can be archived.
export function applyCommitResult(doc, task, { sha, failure, warning, final }, { log }) {
  if (!sha && !failure) task.worktree.settled = true;
  if (sha) { task.worktree.commit = sha; log(doc, task, 'Changes committed', `${task.worktree.branch} · ${sha.slice(0, 7)}`, 'Human'); }
  if (warning) { task.worktree.indexStale = true; log(doc, task, 'Git index not refreshed', warning, 'Human'); }
  if (final) task.worktree.cantLand = true;
  if (failure) log(doc, task, 'Commit failed', failure, 'Human');
}

export function applyDecision(doc, task, payload, current, { clock, planScopeIssue, log }) {
  if (task.state !== 'needs_you' || !task.revision || payload.revision !== task.revision || current !== task.revision) throw Error('This review is stale or no longer awaiting a decision. Refresh it.');
  if (!['accept', 'changes', 'defer'].includes(payload.outcome)) throw Error('Choose Accept result, Request changes or Defer');
  if (payload.outcome === 'accept') {
    const issue = planScopeIssue(task, doc);
    if (issue) throw Error(issue);
  }
  if (payload.outcome === 'changes' && !task.executor) throw Error('A pull request review has no agent to send changes to; fix it with a run');
  if (payload.outcome === 'changes' && !text(payload.text, TEXT_MAX)) throw Error('Explain the requested changes');
  if (payload.outcome === 'changes' && task.round >= task.maxRounds) throw Error('Attempt budget exhausted. Create a new bounded task for further changes.');
  task.decisions.push({ id: uid(), outcome: payload.outcome, text: String(payload.text ?? '').slice(0, TEXT_MAX), revision: task.revision, at: new Date(clock()).toISOString() });
  if (payload.outcome === 'accept') { task.state = 'accepted'; task.paused = false; }
  else if (payload.outcome === 'changes') { task.state = 'ready'; task.nextRole = 'executor'; task.feedback = payload.text; task.paused = false; doc.engine.enabled = true; }
  else task.paused = true;
  log(doc, task, 'Human decision', `${payload.outcome}: ${payload.text || '(no additional note)'}`, 'Human');
}

export function applyRecover(doc, { log }) {
  for (const task of doc.tasks) {
    const a = task.attempts.at(-1);
    if (a?.delivery === 'sending') { a.delivery = 'uncertain'; task.state = 'blocked'; task.error = 'Coordinator restarted during delivery. Await report or inspect the agent; no resend.'; log(doc, task, 'Delivery requires reconciliation', task.error); }
    for (const m of task.messages) if (m.status === 'sending') m.status = 'uncertain';
  }
}
