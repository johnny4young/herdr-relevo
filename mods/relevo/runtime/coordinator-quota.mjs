import fs from 'node:fs';
import path from 'node:path';
import { taskById } from './store.mjs';
import { statusOf, terminalStates, waitDeadline } from './validation.mjs';
import { HANDOFF_AT } from '../lib/account-status.js';
import { REVIEWER_SESSION_LABEL } from '../lib/agent-wait.js';
import { SESSION_UUID } from '../lib/elsewhere.js';
import { correctedReset, limitResetAt, limitWait, WAIT_RESET_LABEL } from '../lib/limit-wait.js';
import { terminalAccount } from '../lib/handoff.js';
import { PROVIDERS, providerOf, quotaOf } from '../lib/providers.js';
import { AUTO_RESUME_MAX_SECONDS, transcriptTurn, usedOf } from '../lib/quota-routing.js';
import { classifyStopCause } from '../lib/revive.js';
import { limitHeld } from '../lib/engine.js';
import { clock, fromClaude } from '../lib/time.js';

const NOT_RESUMED = {
  disabled: 'Plan limit reached; auto-resume is disabled. Resume or hand off the agent.',
  stale: 'Plan limit reached; auto-resume expired before resuming. Resume or hand off the agent.',
};
const CLOSED = 'Plan limit reached, and its terminal was closed. Unlock the task to go on.';
const PASSED = 'Plan limit reached; quota reset passed without resuming. Resume or hand off the agent.';

const TAIL_BYTES = 65536;
const TRANSCRIPT_CACHE_MAX = 128;

function cleanRelativeDir(dir) {
  if (typeof dir !== 'string' || !dir || dir.startsWith('/') || dir.includes('\0')) return null;
  const parts = dir.replace(/\/+$/, '').split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..')) return null;
  return parts.join('/');
}

function statRegularFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return { path: filePath, size: stat.size, mtimeSec: Math.floor(stat.mtimeMs / 1000) };
  } catch {
    return null;
  }
}

function resolvedProjectsDir(userHome, claudeDir) {
  if (!userHome) return null;
  const cleanDir = cleanRelativeDir(claudeDir);
  if (!cleanDir) return null;
  const projectsDir = path.join(userHome, cleanDir, 'projects');
  try {
    const stat = fs.lstatSync(projectsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const projectsReal = fs.realpathSync(projectsDir);
    const prefix = projectsReal.endsWith(path.sep) ? projectsReal : `${projectsReal}${path.sep}`;
    return { projectsDir, projectsReal, prefix };
  } catch {
    return null;
  }
}

function isConfinedProjectDir(dirPath, prefix) {
  try {
    const stat = fs.lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return fs.realpathSync(dirPath).startsWith(prefix);
  } catch {
    return false;
  }
}

function findSessionTranscript(base, sessionId) {
  if (!base || !SESSION_UUID.test(sessionId ?? '')) return null;
  let entries;
  try { entries = fs.readdirSync(base.projectsDir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const entryDir = path.join(base.projectsDir, entry.name);
    if (!isConfinedProjectDir(entryDir, base.prefix)) continue;
    const hit = statRegularFile(path.join(entryDir, `${sessionId}.jsonl`));
    if (hit) return hit;
  }
  return null;
}

function readTail(filePath, size, maxBytes = TAIL_BYTES) {
  if (!Number.isFinite(size) || size <= 0) return '';
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const actualSize = stat.size;
    if (actualSize <= 0) return '';
    const len = Math.min(actualSize, maxBytes);
    const offset = Math.max(0, actualSize - len);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// Inspects the tail of a hookless Claude reviewer's JSONL transcript to propagate Fable/rate-limit labels.
export function readHooklessTurn({ actor, attempt, userHome, accounts = [], cache = null }) {
  if (attempt?.role !== 'reviewer') return null;
  const labels = actor?.labels ?? {};
  const accountKey = labels['agent.account'];
  const sessionId = labels[REVIEWER_SESSION_LABEL];
  if (!accountKey || !sessionId || !SESSION_UUID.test(sessionId)) return null;
  if (statusOf(actor) === 'working') return null;
  const account = (accounts ?? []).find((a) => a?.key === accountKey && providerOf(a) === PROVIDERS.claude && a.claudeDir);
  if (!account) return null;

  const cacheKey = `${accountKey}:${sessionId}`;
  const base = resolvedProjectsDir(userHome, account.claudeDir);
  if (!base) {
    cache?.delete(cacheKey);
    return null;
  }
  let file = null;
  if (cache?.has(cacheKey)) {
    const cachedPath = cache.get(cacheKey);
    if (!isConfinedProjectDir(path.dirname(cachedPath), base.prefix)) {
      cache.delete(cacheKey);
      return null;
    }
    file = statRegularFile(cachedPath);
    if (!file) cache.delete(cacheKey);
  }
  if (!file) {
    file = findSessionTranscript(base, sessionId);
    if (!file) return null;
    if (cache) {
      if (cache.size >= TRANSCRIPT_CACHE_MAX && !cache.has(cacheKey)) cache.delete(cache.keys().next().value);
      cache.set(cacheKey, file.path);
    }
  }

  const tail = readTail(file.path, file.size);
  if (tail === null) return null;
  const turn = transcriptTurn(tail);
  const desired = { 'agent.transcript': file.path };
  let at = null;
  if (turn !== null) {
    const attemptAtMs = Date.parse(attempt.at ?? '');
    const attemptStartSec = Number.isFinite(attemptAtMs) ? Math.floor(attemptAtMs / 1000) - 5 : 0;
    const fableAt = Number(labels['agent.fable'] || 0);
    const keepFableAt = turn.at === null && turn.kind === 'fable_limit' && labels['agent.stop'] === 'rate_limit' && fableAt > 0 && fableAt >= attemptStartSec;
    at = keepFableAt ? fableAt : (turn.at ?? file.mtimeSec);
    if (turn.kind === 'fable_limit' && at >= attemptStartSec) {
      desired['agent.stop'] = 'rate_limit';
      desired['agent.fable'] = String(at);
    } else if (turn.kind === 'rate_limit' && at >= attemptStartSec) {
      desired['agent.stop'] = 'rate_limit';
      desired['agent.fable'] = '';
    } else if (
      (turn.kind === 'answer' && at >= fableAt)
      || (turn.kind === 'user' && at >= fableAt && at >= attemptStartSec)
      || turn.kind === 'error'
      || ((turn.kind === 'fable_limit' || turn.kind === 'rate_limit') && at < attemptStartSec)
    ) {
      if (labels['agent.stop'] === 'rate_limit') desired['agent.stop'] = '';
      if (labels[WAIT_RESET_LABEL]) desired[WAIT_RESET_LABEL] = '';
    }
  }
  const labelUpdates = {};
  for (const [k, v] of Object.entries(desired)) {
    if ((labels[k] ?? '') !== v) labelUpdates[k] = v;
  }
  return { path: file.path, turn, at, labelUpdates, labels: { ...labels, ...labelUpdates } };
}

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
  const quota = labels['agent.fable'] ? null : savedQuota(userHome, terminalAccount({ labels, agent: actor.agent ?? actor.status?.app }), nowSec);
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
