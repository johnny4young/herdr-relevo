import fs from 'node:fs';
import path from 'node:path';
import { taskById } from './store.mjs';
import { statusOf, terminalStates, waitDeadline } from './validation.mjs';
import { HANDOFF_AT } from '../lib/account-status.js';
import { correctedReset, limitResetAt, limitWait } from '../lib/limit-wait.js';
import { terminalAccount } from '../lib/handoff.js';
import { allAccounts } from '../lib/launch.js';
import { quotaOf } from '../lib/providers.js';
import { AUTO_RESUME_MAX_SECONDS, usedOf } from '../lib/quota-routing.js';
import { classifyStopCause } from '../lib/revive.js';
import { limitHeld } from '../lib/engine.js';
import { clock, fromClaude } from '../lib/time.js';

const NOT_RESUMED = {
  disabled: 'Plan limit reached; auto-resume is disabled. Resume or hand off the agent.',
  stale: 'Plan limit reached; auto-resume expired before resuming. Resume or hand off the agent.',
};
const CLOSED = 'Plan limit reached, and its terminal was closed. Unlock the task to go on.';
const PASSED = 'Plan limit reached; quota reset passed without resuming. Resume or hand off the agent.';

function savedQuota(userHome, account, nowSec) {
  if (!/^[A-Za-z0-9_-]+$/.test(account ?? '')) return null;
  try { return fromClaude(JSON.parse(fs.readFileSync(path.join(userHome, '.cache', 'herdr-relevo', `quota-${account}.json`), 'utf8')), nowSec); } catch { return null; }
}

// What `hc get` says of a terminal: `gone`, `unreadable` (a timeout, a bad answer), or `known`, with its `actor`.
export function seenTerminal(read) {
  if (read?.code !== 0) return { state: /"kind":\s*"(not_found|finished)"/.test(`${read?.stdout}${read?.stderr}`) ? 'gone' : 'unreadable' };
  let actor = null;
  try { actor = JSON.parse(read.stdout); } catch { /* unreadable */ }
  if (!actor || typeof actor !== 'object') return { state: 'unreadable' };
  return actor.state && actor.state !== 'live' ? { state: 'gone' } : { state: 'known', actor };
}

// What a plan limit does to a running attempt: `wait`, `stop`, `resume`, `hold` (nothing changes, no deadline), or null
// when no limit applies. A gone terminal ends its wait; an unreadable one decides nothing.
export function limitStep(task, attempt, seen, { now, userHome }) {
  const held = limitHeld(task);
  if (task.state !== 'running' && !held) return null;
  const waiting = Number.isFinite(attempt.rateLimitedAt), nowSec = now / 1000;
  if (seen.state === 'gone') return held ? { kind: 'hold' } : waiting ? { kind: 'stop', why: CLOSED } : null;
  if (seen.state === 'unreadable') return held || waiting ? { kind: 'hold' } : null;

  const { actor } = seen, labels = actor.labels ?? {}, status = statusOf(actor), message = actor.report?.msg;
  // A resting agent's message is its own words, and a permission request can name any limit.
  const said = !['idle', 'done', 'working'].includes(status)
    && (Boolean(quotaOf(message, nowSec)) || (Boolean(actor.error) && classifyStopCause({ error: actor.error }).stoppedBy === 'limit'));
  const limited = said || (status !== 'working' && labels['agent.stop'] === 'rate_limit');
  if (!limited) return held || waiting ? { kind: 'resume' } : null;
  if (!held && waiting && now >= waitDeadline(attempt)) return { kind: 'stop', why: NOT_RESUMED[labels['agent.resume']] ?? PASSED };

  // Fable's own limit shows in no window.
  const quota = labels['agent.fable'] ? null : savedQuota(userHome, terminalAccount({ labels, agent: actor.agent ?? actor.status?.app }, { accounts: allAccounts(), home: userHome }), nowSec);
  const asked = limitWait(labels, { status, turn: actor.turn, quota, now: nowSec });
  // A wait chosen before this limit blocked the run is over: only a new one starts it again.
  const chosen = asked.kind === 'waiting' && (!held || asked.markedAt >= (attempt.limitBlockedAt ?? 0));
  if (held && !chosen) return { kind: 'hold' };
  if (!chosen && NOT_RESUMED[labels['agent.resume']]) return { kind: 'stop', why: NOT_RESUMED[labels['agent.resume']] };

  // A message says how long is left, not since when, so the reset first read stands until another window fills.
  const known = waiting && attempt.resetsAt != null ? correctedReset(attempt.resetsAt / 1000, quota, nowSec) : null;
  const reset = (chosen ? asked.resetsAt : known) ?? quotaOf(message, nowSec)?.resets ?? limitResetAt(quota, nowSec);
  // Claude Code goes on by itself only within a day; a longer wait is the person's choice.
  if (reset && (chosen || reset - nowSec <= AUTO_RESUME_MAX_SECONDS)) {
    const resetsAt = Math.round(reset * 1000);
    return waiting && !held && resetsAt === attempt.resetsAt ? { kind: 'hold' } : { kind: 'wait', resetsAt };
  }
  // A stop that names no limit, on an account no reading shows at its limit, can be a passing 429: it keeps the deadline.
  if (!waiting && !reset && !said && !labels['agent.fable'] && usedOf(quota) < HANDOFF_AT) return null;
  return { kind: 'stop', why: `Plan limit reached${reset ? ` (resets ${clock(reset, nowSec)})` : '; reset time unknown'}. Wait or hand off the agent.` };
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
  attempt.resetsAt = step.resetsAt;
  task.waitsFor = `Waiting for quota reset (${clock(step.resetsAt / 1000, now / 1000)})`;
  if (!waited) log(doc, task, 'Waiting for quota reset', task.waitsFor, attempt.address);
}
