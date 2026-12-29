import fs from 'node:fs';
import path from 'node:path';
import { taskById } from './store.mjs';
import { statusOf, terminalStates, waitDeadline } from './validation.mjs';
import { HANDOFF_AT } from '../lib/account-status.js';
import { WAIT_RESET_LABEL, limitResetAt, limitWait, parseWaitReset } from '../lib/limit-wait.js';
import { terminalAccount } from '../lib/handoff.js';
import { quotaOf } from '../lib/providers.js';
import { AUTO_RESUME_MAX_SECONDS, usedOf } from '../lib/quota-routing.js';
import { classifyStopCause } from '../lib/revive.js';
import { limitHeld } from '../lib/engine.js';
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
  const held = limitHeld(task);
  if (task.state !== 'running' && !held) return null;
  const waiting = Number.isFinite(attempt.rateLimitedAt), due = waitDeadline(attempt), nowSec = now / 1000;
  const labels = actor?.labels ?? {}, status = actor ? statusOf(actor) : null, message = actor?.report?.msg;
  // A resting agent's message is its own words, and a permission request can name any limit.
  const said = !['idle', 'done', 'working'].includes(status)
    && (Boolean(quotaOf(message, nowSec)) || (Boolean(actor?.error) && classifyStopCause({ error: actor.error }).stoppedBy === 'limit'));
  const limited = said || (status !== 'working' && labels['agent.stop'] === 'rate_limit');
  if (actor && !limited) return held || waiting ? { kind: 'resume' } : null;
  if (!held && waiting && due != null && now >= due) return { kind: 'stop', why: NOT_RESUMED[labels['agent.resume']] ?? PASSED };
  // A wait with no known end would outlive a closed terminal.
  if (!actor) return !held && waiting && due == null ? { kind: 'stop', why: UNREAD } : held || waiting ? { kind: 'hold' } : null;

  const quota = savedQuota(userHome, terminalAccount({ labels, agent: actor.agent ?? actor.status?.app }), nowSec);
  const asked = limitWait(labels, { status, turn: actor.turn, quota, now: nowSec });
  // A wait chosen before this limit blocked the run is over: only a new one starts it again.
  const chosen = asked.kind === 'waiting' && (!held || asked.markedAt >= (attempt.limitBlockedAt ?? 0));
  if (held && !chosen) return { kind: 'hold' };
  if (!chosen && NOT_RESUMED[labels['agent.resume']]) return { kind: 'stop', why: NOT_RESUMED[labels['agent.resume']] };

  // A message says how long is left, not since when, so the reset first read stands while the wait lasts.
  const known = waiting && !held ? attempt.resetsAt : null, ms = (seconds) => (seconds ? seconds * 1000 : null);
  const resetsAt = (chosen ? ms(parseWaitReset(labels[WAIT_RESET_LABEL])?.resetsAt) : null) ?? known ?? (chosen ? ms(asked.resetsAt) : null)
    ?? ms(quotaOf(message, nowSec)?.resets) ?? ms(limitResetAt(quota, nowSec));
  // Claude Code goes on by itself only within a day; a longer wait is the person's choice.
  if (chosen || (resetsAt != null && resetsAt - now <= AUTO_RESUME_MAX_SECONDS * 1000)) {
    return waiting && !held && resetsAt === (attempt.resetsAt ?? null) ? { kind: 'hold' } : { kind: 'wait', resetsAt };
  }
  // A passing 429 on an account with room keeps the normal deadline; Fable's own limit shows in no window.
  const roomy = (quota?.h5 || quota?.d7) && usedOf(quota) < HANDOFF_AT && !labels['agent.fable'];
  if (!waiting && resetsAt == null && !said && roomy) return null;
  return { kind: 'stop', why: `Plan limit reached${resetsAt != null ? ` (resets ${clock(resetsAt / 1000, nowSec)})` : '; reset time unknown'}. Wait or hand off the agent.` };
}

// The time spent waiting is no agent's work, so the deadline moves by it.
export function endLimitWait(attempt, now) {
  if (Number.isFinite(attempt.rateLimitedAt)) attempt.pausedMs = (attempt.pausedMs ?? 0) + Math.max(0, now - attempt.rateLimitedAt);
  delete attempt.rateLimitedAt; delete attempt.resetsAt; delete attempt.wokeAt; delete attempt.limitBlockedAt;
}

export function applyLimitStep(doc, taskId, attemptId, step, { now, log }) {
  const task = taskById(doc, taskId), attempt = task.attempts.at(-1);
  if (attempt?.id !== attemptId || attempt.state !== 'running' || terminalStates.has(task.state)) return;
  for (const item of [task, attempt]) { delete item.stoppedBy; delete item.stoppedWhy; }
  if (step.kind === 'stop') {
    attempt.rateLimitedAt ??= now; attempt.limitBlockedAt = Math.floor(now / 1000); delete attempt.resetsAt; delete attempt.wokeAt;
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
