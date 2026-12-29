import fs from 'node:fs';
import path from 'node:path';
import { taskById } from './store.mjs';
import { statusOf, terminalStates, waitDeadline } from './validation.mjs';
import { HANDOFF_AT } from '../lib/account-status.js';
import { terminalAccount } from '../lib/handoff.js';
import { quotaOf } from '../lib/providers.js';
import { AUTO_RESUME_MAX_SECONDS, WAIT_ARMED_LABEL, WAIT_RESET_LABEL, limitResetAt, usedOf, waitResetState } from '../lib/quota-routing.js';
import { classifyStopCause } from '../lib/revive.js';
import { clock, fromClaude } from '../lib/time.js';

const NOT_RESUMED = {
  disabled: 'Plan limit reached; auto-resume is disabled. Resume or hand off the agent.',
  stale: 'Plan limit reached; auto-resume expired before resuming. Resume or hand off the agent.',
};
const UNREAD = 'Plan limit reached; its agent could not be read. Inspect it, then wait or hand off.';
const PASSED = 'Plan limit reached; quota reset passed without resuming. Resume or hand off the agent.';

function savedQuota(userHome, account, nowSec) {
  if (!/^[A-Za-z0-9_-]+$/.test(account ?? '')) return null;
  try { return fromClaude(JSON.parse(fs.readFileSync(path.join(userHome, '.cache', 'herdr-relevo', `quota-${account}.json`), 'utf8')), nowSec); } catch { return null; }
}

// What a plan limit does to a running attempt: `wait`, `stop`, `resume`, `hold` (nothing changes, no deadline), or null
// when no limit applies. `actor` is null when its terminal could not be read.
export function limitStep(task, attempt, actor, { now, userHome }) {
  const held = task.state === 'blocked' && task.stoppedBy === 'limit';
  if (task.state !== 'running' && !held) return null;
  const waiting = Number.isFinite(attempt.rateLimitedAt), due = waitDeadline(attempt), nowSec = now / 1000;
  const labels = actor?.labels ?? {}, status = actor ? statusOf(actor) : null, message = actor?.error || actor?.report?.msg || '';
  const said = Boolean(message) && classifyStopCause({ error: message }).stoppedBy === 'limit';
  const limited = status !== 'working' && (labels['agent.stop'] === 'rate_limit' || said);
  if (actor && !limited) return held || waiting ? { kind: 'resume' } : null;
  if (!held && waiting && due != null && now >= due) return { kind: 'stop', why: NOT_RESUMED[labels['agent.resume']] ?? PASSED };
  // A wait with no known end would outlive a closed terminal.
  if (!actor) return !held && waiting && due == null ? { kind: 'stop', why: UNREAD } : held || waiting ? { kind: 'hold' } : null;

  const asked = waitResetState(labels[WAIT_RESET_LABEL], labels[WAIT_ARMED_LABEL], {
    stopError: 'rate_limit', resume: labels['agent.resume'], status, turn: actor.turn ?? 0, now: nowSec,
  });
  const chosen = ['active', 'promote'].includes(asked.kind);
  if (held && !chosen) return { kind: 'hold' };
  if (NOT_RESUMED[labels['agent.resume']]) return { kind: 'stop', why: NOT_RESUMED[labels['agent.resume']] };

  const quota = savedQuota(userHome, terminalAccount({ labels, agent: actor.agent ?? actor.status?.app }), nowSec);
  const resets = (chosen && asked.resetsAt) || quotaOf(message, nowSec)?.resets || limitResetAt(quota, nowSec, { minPct: HANDOFF_AT });
  const resetsAt = resets ? resets * 1000 : attempt.resetsAt ?? null;
  // Claude Code goes on by itself only within a day; a longer wait is the person's choice.
  if (chosen || (resetsAt != null && resetsAt - now <= AUTO_RESUME_MAX_SECONDS * 1000)) {
    return waiting && !held && resetsAt === (attempt.resetsAt ?? null) ? { kind: 'hold' } : { kind: 'wait', resetsAt };
  }
  // A passing 429 on an account with room keeps the normal deadline.
  if (!waiting && resetsAt == null && !said && usedOf(quota) < HANDOFF_AT) return null;
  return { kind: 'stop', why: `Plan limit reached${resetsAt != null ? ` (resets ${clock(resetsAt / 1000, nowSec)})` : '; reset time unknown'}. Wait or hand off the agent.` };
}

// The time spent waiting is no agent's work, so the deadline moves by it.
export function endLimitWait(attempt, now) {
  if (Number.isFinite(attempt.rateLimitedAt)) attempt.pausedMs = (attempt.pausedMs ?? 0) + Math.max(0, now - attempt.rateLimitedAt);
  delete attempt.rateLimitedAt; delete attempt.resetsAt; delete attempt.wokeAt;
}

export function applyLimitStep(doc, taskId, attemptId, step, { now, log }) {
  const task = taskById(doc, taskId), attempt = task.attempts.at(-1);
  if (attempt?.id !== attemptId || attempt.state !== 'running' || terminalStates.has(task.state)) return;
  for (const item of [task, attempt]) { delete item.stoppedBy; delete item.stoppedWhy; }
  if (step.kind === 'stop') {
    attempt.rateLimitedAt ??= now; delete attempt.resetsAt; delete attempt.wokeAt;
    for (const item of [task, attempt]) Object.assign(item, { stoppedBy: 'limit', stoppedWhy: step.why });
    task.state = 'blocked'; task.error = step.why; task.waitsFor = null;
    log(doc, task, 'Task blocked', `[limit] ${step.why}`);
    return;
  }
  const waited = task.state === 'running' && Number.isFinite(attempt.rateLimitedAt);
  task.state = 'running'; task.error = null;
  if (step.kind === 'resume') {
    endLimitWait(attempt, now); task.waitsFor = null;
    log(doc, task, 'Quota wait ended', `${attempt.role} goes on`, attempt.address);
    return;
  }
  attempt.rateLimitedAt ??= now;
  if (step.resetsAt != null) attempt.resetsAt = step.resetsAt; else delete attempt.resetsAt;
  task.waitsFor = `Waiting for quota reset${step.resetsAt != null ? ` (${clock(step.resetsAt / 1000, now / 1000)})` : ''}`;
  if (!waited) log(doc, task, 'Waiting for quota reset', task.waitsFor, attempt.address);
}
