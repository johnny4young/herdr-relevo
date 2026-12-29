import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from './process.mjs';
import { fingerprint, runChecks, attachArtifact, verifyArtifact, removeArtifact } from './evidence.mjs';
import { readState, transaction, taskById, event, uid, stateDir, privateDir } from './store.mjs';
import { QUIET, checkoutRepo, commonOf, trustedEnv, prepareReview, prepareSnapshotReview, refreshSnapshotReview, removeSnapshotReview, copyDependencies, prepareWorktree, adoptWorktree, adoptedPullRequest, assertAdoptable, headOf, worktreeStatus, commitWorktree, commitReviewedTree, refreshIndex, snapshotTree, snapshotAttempt, dropAttemptRef, dropAttemptRefs, diffCounts, attemptDiff, openPullRequest, pushToPullRequest, removeRunWorktree, taskDiff, runAcceptCommand, readTaskFile } from './worktree.mjs';
import { archivable, stageArchive, publishArchive, MAX_TASKS } from './archive.mjs';
import { safeGuardDir } from './guard.mjs';
import { holdReason, memoryGuardStep } from '../lib/machine-health.js';
import { repoRunConfig, ignoredCommandNote } from '../lib/repo-runs.js';
import { githubRepo, withoutLogin } from '../lib/git.js';
import { finishedAgents } from '../lib/run-panel.js';
import { classifyStopCause } from '../lib/revive.js';
import { restackBranch } from './stack.mjs';
import { proposePreference, updatePreference, deletePreference, preferencesFor, proposeFromDecisions, decisionBatch, skillPrompt } from '../lib/workflow-preferences.js';
import { loadReviewRules } from './review-rules.mjs';
import * as config from '../config.js';
import { openTaskIn } from '../lib/run-folder.js';
import { checksStopped } from '../lib/engine.js';
import { draftBody } from '../lib/workflow-navigation.js';
import { commitTrouble } from '../lib/run-words.js';
import { LEVELS, CONVENTIONAL, cleanReport, commitMessage, reviewStatus, feedbackOf, cleanProgress } from '../lib/run-report.js';
import { fromClaude, clock as formatClock } from '../lib/time.js';
import { quotaOf } from '../lib/providers.js';
import { AUTO_RESUME_MAX_SECONDS, WAIT_ARMED_LABEL, WAIT_RESET_LABEL, limitResetAt, parseWaitArmed, parseWaitReset } from '../lib/quota-routing.js';
import { HANDOFF_AT } from '../lib/account-status.js';
import { terminalAccount } from '../lib/handoff.js';
import {
  terminalStates, text, tokenHash, statusOf, holdsCheckout, agentName, slotWait, checkoutBusy, attemptDue, waitDeadline,
  actorRoot, assertFree, roomFor, validateTask as validateTaskInput, planScopeIssue as checkPlanScope, dependencyWaitReason,
} from './validation.mjs';
import { changeOf } from './change-diff.mjs';
import { MAX_PLANS, createPlan, startPlan, cancelPlan } from './coordinator-plans.mjs';
import {
  MAX_FEEDBACK, failedChecks, findBrokenCheck, commitNote, proves, redactPrompt, statusFilePath, buildAttemptPrompt,
  assertLocalReviewer, assertRetryText, applyAssignReviewer, applyReviewerOpenFailed, applyRetryReviewerOpen, applyStopAll,
  applyRetryTask, applyRetryReview, applyReconcile, applyPauseOrResume, applyCommitResult, applyDecision, applyRecover,
} from './coordinator-transitions.mjs';

export { slotWait, checkoutBusy, attemptDue, changeOf };

// Older config.js files lack the newer names; a missing named import would stop the coordinator.
const SKILLS = config.SKILLS ?? {};
const MUST_FIX = LEVELS.includes(config.RUN_MUST_FIX) ? config.RUN_MUST_FIX : 'major';
const REPORTED_PROMPT = 2000;
// Checks shorter than this finish inside the tick; longer ones finish in the background and wake the coordinator.
const CHECK_GRACE_MS = 500;
// A file event can come late or never, so running checks also look for a stop this often.
const STOP_POLL_MS = 1000;

const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');

export function createRuntime({ home, userHome = os.homedir(), runCommand = run, clock = Date.now, fingerprintImpl = fingerprint, checksImpl = runChecks, diffImpl = changeOf, snapshotImpl = snapshotAttempt, refreshSnapshotImpl = refreshSnapshotReview, healthImpl = null, machineLimits = config.MACHINE_LIMITS ?? null, repoRuns = config.REPO_RUNS ?? null, acceptCommandImpl = null, loadReviewRulesImpl = loadReviewRules, wake = () => {} } = {}) {
  const dir = privateDir(stateDir(home));
  const readAccountQuota = (account, nowSec) => {
    if (!account || !/^[A-Za-z0-9_-]+$/.test(account)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(userHome, '.cache', 'herdr-relevo', `quota-${account}.json`), 'utf8'));
      return raw ? fromClaude(raw, nowSec) : null;
    } catch { return null; }
  };
  const checkRuns = new Map();
  let memoryGuard = { active: false, lastAlertAt: 0 };
  const reapedTerminals = new Set();
  let cachedHealth = null;
  let cachedHealthAt = 0;
  privateDir(path.join(dir, 'reports'));
  const readHealth = async (fresh = false) => {
    if (!healthImpl) return null;
    const now = clock();
    if (!fresh && cachedHealth && now - cachedHealthAt < 5000) return cachedHealth;
    try {
      cachedHealth = await healthImpl();
      cachedHealthAt = now;
      return cachedHealth;
    } catch { return null; }
  };
  const originSlug = async (root) => {
    const remote = await run(['git', '-C', root, ...QUIET, 'remote', 'get-url', 'origin'], { timeout: 5000, limit: 1024 }).catch(() => null);
    return remote?.code === 0 ? githubRepo(withoutLogin(remote.stdout.trim())) : null;
  };
  const realpath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  // Pass the slug saved when the task was created: by accept time its agent may have rewritten origin.
  const resolveRepoConfig = async (root, slug) => {
    if (!repoRuns || !root) return {};
    return repoRunConfig(root, repoRuns, { slug: slug === undefined ? await originSlug(root) : slug, realpath });
  };
  const executeAcceptHook = async (task, cmd) => {
    const runner = acceptCommandImpl ?? runAcceptCommand;
    const outcome = await runner(task, cmd, { logDir: path.join(dir, 'after-accept') }).catch((e) => ({
      state: 'failed', code: null, at: new Date(clock()).toISOString(), command: cmd, tail: String(e?.message ?? e).slice(0, 600),
    }));
    try {
      update((doc) => {
        const t = taskById(doc, task.id);
        t.afterAccept = outcome;
        log(doc, t, 'After-accept hook', outcome.state === 'ok' ? 'ok' : `failed (${outcome.code ?? 'error'}): ${String(outcome.tail ?? '').slice(0, 200)}`, 'Relevo');
      });
    } catch { /* acceptance already succeeded; never fail it for hook logging */ }
    return outcome;
  };
  const maybeRunAcceptHook = async (task, { committed = true } = {}) => {
    if (task.pr || task.reviewOnly) return;
    if (task.worktree && !committed) return;
    const repoConfig = await resolveRepoConfig(task.worktree?.base ?? task.root, task.repoSlug ?? null);
    const cmd = repoConfig.acceptCommand;
    if (!cmd) {
      const key = repoConfig.ignored?.acceptCommand;
      try { if (key) update((doc) => log(doc, taskById(doc, task.id), 'After-accept hook', ignoredCommandNote('acceptCommand', key), 'Relevo')); } catch { /* acceptance already succeeded */ }
      return;
    }
    if (acceptCommandImpl) {
      await executeAcceptHook(task, cmd);
      return;
    }
    try {
      update((doc) => {
        const t = taskById(doc, task.id);
        t.afterAccept = { state: 'running', at: new Date(clock()).toISOString(), command: cmd };
      });
      const child = spawn(process.execPath, [CLI_PATH, '--home', path.resolve(home), 'command', JSON.stringify({ action: 'run-accept-hook', taskId: task.id })], {
        detached: true, stdio: 'ignore',
      });
      child.unref();
    } catch { /* acceptance already succeeded */ }
  };
  const update = (fn) => transaction(home, fn);
  // A run worktree is read through its own git folder in the base repository; an in-place run uses the person's own sessions.
  // A run's worktree through its base repository, a second opinion's snapshot through its source's, and an in-place run's
  // checkout through its own `.git` folder or record.
  const fpEnv = async (task) => {
    if (task.worktree && !task.worktree.removed) return trustedEnv(task.worktree);
    if (task.reviewSource) {
      // A run's checkout may be gone by now: its repository is still the one recorded.
      const base = recordedBase(task.reviewSource, true);
      const common = base ? await commonOf(base) : (await checkoutRepo(fs.existsSync(task.reviewSource) ? task.reviewSource : task.root)).common;
      return trustedEnv({ common, path: task.root });
    }
    // A pull request's review worktree, through the clone it was added to.
    return (await checkoutRepo(task.root, recordedBase(task.root) ?? task.pr?.clone ?? null)).env;
  };
  const fp = async (task) => { const env = await fpEnv(task); return fingerprintImpl(task.root, env, env.common); };
  // Never the checkout's own `.git`, which the agent can point at another repository.
  const gitEnv = fpEnv;
  // The base repository Relevo recorded for a run's checkout, which the checkout's own `.git` can't change.
  // `removed`: also a worktree that is gone, by the path recorded.
  const recordedBase = (dir, removed = false) => {
    const same = (p) => { try { return fs.realpathSync(p) === fs.realpathSync(dir); } catch { return false; } }, tasks = readState(home).tasks;
    return (tasks.find((t) => t.worktree?.path && !t.worktree.removed && same(t.worktree.path))
      ?? (removed ? tasks.findLast((t) => t.worktree?.removed && t.worktree.path === dir) : null))?.worktree.base ?? null;
  };
  // Read through the git folder checkoutRepo trusts, or not at all.
  const sourceFp = async (source) => { const repo = await checkoutRepo(source, recordedBase(source)); return fingerprintImpl(source, repo.env, repo.common); };
  const indexDir = () => privateDir(path.join(dir, 'tmp'));
  // Everything that would stop a run in a tree it did not make is said here, before an agent opens in it. The fingerprint
  // goes first: it also refuses a tree too big to snapshot.
  const adopt = async (request) => {
    const wt = await adoptWorktree(request);
    assertFree(readState(home), wt.path);
    await fp({ root: wt.path, worktree: wt });
    await assertAdoptable(wt, indexDir());
    return wt;
  };
  const log = (doc, task, type, detail, actor) => event(doc, task, type, detail, actor, clock());
  const hc = (args) => runCommand(['hc', ...args], { timeout: 45000, limit: 65536 });
  // A second opinion's writer may work in a folder of its checkout; a repository nested there is another checkout.
  const inCheckout = (dir, root) => {
    for (; dir !== root; dir = path.dirname(dir)) if (dir === path.dirname(dir) || fs.existsSync(path.join(dir, '.git'))) return false;
    return true;
  };
  const getActor = async (actor, task, role) => {
    const root = actorRoot(task, role), writer = role === 'executor' && Boolean(task.reviewSource);
    const r = await hc(['get', '--json', actor.address]);
    if (r.code !== 0) throw Error(`Agent ${actor.address} is unavailable`);
    const found = JSON.parse(r.stdout);
    found.status = statusOf(found);
    if (found.state !== 'live' || !['idle', 'done', 'working'].includes(found.status)) throw Error(`Agent ${actor.address} is not ready (${found.status ?? found.state})`);
    const cwd = found.foreground?.cwd ?? found.cwd;
    if (!cwd || !(writer ? inCheckout(fs.realpathSync(cwd), root) : fs.realpathSync(cwd) === root)) throw Error(`Agent ${actor.address} is in a different checkout. Select or move it explicitly.`);
    return found;
  };
  // Why a run whose checks a Stop ended still waits for its agent. Null when the agent is idle, gone or on another run.
  const agentWait = async (task, attempt) => {
    if (readState(home).tasks.some((other) => other.id !== task.id && holdsCheckout(other) && !checksStopped(other) && other.attempts.at(-1).address === attempt.address)) return null;
    const got = await hc(['get', '--json', attempt.address]), name = `Waits for ${agentName(task[attempt.role] ?? attempt)}`;
    if (got.code !== 0) return /"kind":\s*"not_found"/.test(`${got.stdout}${got.stderr}`) ? null : `${name}: its terminal could not be read.`;
    const seen = JSON.parse(got.stdout), status = statusOf(seen);
    if (seen.state !== 'live' || ['idle', 'done'].includes(status)) return null;
    if (status === 'working') return `${name} to finish more work.`;
    return status === 'blocked' ? `${name}, which needs a permission answer.` : `${name}, which is ${status ?? 'in an unknown state'}.`.slice(0, 500);
  };
  const interruptAttempt = async (task, attempt) => {
    try {
      const actor = await getActor({ address: attempt.address }, task, attempt.role);
      if (['idle', 'done'].includes(actor.status)) return { code: 0 };
      if (!Number.isInteger(attempt.startedTurn) || !Number.isInteger(actor.turn) || actor.turn > attempt.startedTurn + 1) return { code: 1, stderr: 'Agent turn changed; inspect it before interrupting' };
      return await hc(['interrupt', attempt.address]);
    } catch (error) { return { code: 1, stderr: error.message }; }
  };
  const validateTask = (input, doc, allowedNewDependencies = []) => validateTaskInput(input, doc, { home, clock, allowedNewDependencies });
  const planScopeIssue = (task, doc) => checkPlanScope(task, doc, home);
  async function archiveFinished({ days, goalId, preview = false, by = 'Human', note = '' }) {
    // An unreadable goals file archives nothing: open runs still read their tasks.
    let goals = null;
    try { goals = JSON.parse(fs.readFileSync(path.join(home, 'relevo-goals.json'), 'utf8')).goals ?? []; } catch { /* keep everything */ }
    const select = (doc) => archivable(doc, { days, now: clock(), goals, goalId });
    if (preview) return { doc: readState(home), result: select(readState(home)) };
    let staged = null;
    try {
      const saved = update((doc) => { staged = stageArchive(doc, dir, select(doc), clock());
        if (staged) log(doc, null, 'Tasks archived', `${staged.count} finished tasks moved to the archive${note}`, by);
        return { archived: staged?.count ?? 0 }; });
      if (staged) publishArchive(dir, staged);
      for (const { taskId, base } of staged?.snapshots ?? []) await dropAttemptRefs(base, taskId).catch(() => {});
      for (const tree of staged?.reviewTrees ?? []) await removeSnapshotReview({ ...tree, repoBase: recordedBase(tree.base, true) }).catch(() => {});
      return saved;
    } catch (error) { if (staged) fs.rmSync(staged.pending, { force: true }); throw error; }
  }
  // A full queue makes room first, as Archive older than 7 days does by hand; what is younger or still needed stays.
  async function makeRoom(tasks, plans = 0) {
    const doc = readState(home);
    if (doc.tasks.length + tasks <= MAX_TASKS && (doc.plans ?? []).length + plans <= MAX_PLANS) return;
    await archiveFinished({ days: 7, by: 'Relevo', note: ' to make room in the queue' });
  }
  async function command(payload) {
    if (!payload || typeof payload !== 'object') throw Error('Command required');
    const action = payload.action;
    if (action === 'read') return { doc: readState(home) };
    if (action === 'archive') {
      const days = payload.olderThanDays ?? 7;
      if (!Number.isInteger(days) || days < 0 || days > 365) throw Error('Choose an age between 0 and 365 days');
      if (payload.goalId !== undefined && !text(payload.goalId, 100)) throw Error('Choose a run to archive');
      return archiveFinished({ days, goalId: payload.goalId, preview: payload.preview === true });
    }
    if (action === 'assign-reviewer') {
      assertLocalReviewer(payload.reviewer);
      return update((doc) => applyAssignReviewer(doc, payload, { log }));
    }
    if (action === 'reviewer-open-failed') return update((doc) => applyReviewerOpenFailed(doc, payload, { log }));
    if (action === 'retry-reviewer-open') return update((doc) => applyRetryReviewerOpen(doc, payload.taskId, { log }));
    if (action === 'prepare-review') {
      const guardBin = safeGuardDir(home);
      return { result: { ...(await prepareReview({ root: payload.root, pr: payload.pr ?? null, who: payload.who })), ...(guardBin ? { guardBin } : {}) } };
    }
    if (action === 'prepare-snapshot-review') {
      const guardBin = safeGuardDir(home);
      return { result: { ...(await prepareSnapshotReview({ root: payload.root, home, base: recordedBase(payload.root) })), ...(guardBin ? { guardBin } : {}) } };
    }
    if (action === 'remove-snapshot-review') {
      return { result: { removed: await removeSnapshotReview({ base: payload.base, path: payload.path, repoBase: recordedBase(payload.base, true) }) } };
    }
    if (action === 'prepare-worktree') {
      const guardBin = safeGuardDir(home);
      const repoConfig = await resolveRepoConfig(payload.root);
      return { result: { ...(await prepareWorktree({ root: payload.root, title: payload.title, pr: payload.pr ?? null, repoConfig })), ...(guardBin ? { guardBin } : {}) } };
    }
    if (action === 'adopt-worktree') {
      const adopted = await adopt({ path: payload.path, base: payload.base ?? null });
      const guardBin = safeGuardDir(home);
      return { result: { ...adopted, ...(guardBin ? { guardBin } : {}) } };
    }
    if (action === 'ensure-guard') return { result: { guardBin: safeGuardDir(home) } };
    if (action === 'machine-health') return { result: await readHealth(true) };
    if (action === 'load-review-rules') {
      let repo = typeof payload.repo === 'string' && payload.repo.trim() ? payload.repo.trim() : null;
      if (!repo && typeof payload.root === 'string' && path.isAbsolute(payload.root)) repo = await originSlug(payload.root);
      const source = payload.source !== undefined ? payload.source : (config.REVIEW_RULES_SOURCE ?? null);
      return { result: await loadReviewRulesImpl({ source, repo, root: typeof payload.root === 'string' && path.isAbsolute(payload.root) ? payload.root : null, home, clock }) };
    }
    if (action === 'restack-pr') {
      if (!path.isAbsolute(payload.repoDir ?? '') || !fs.existsSync(payload.repoDir)) throw Error('Choose an existing repository');
      return {
        result: await restackBranch({
          repoDir: fs.realpathSync(payload.repoDir),
          branch: payload.branch,
          fromBase: payload.fromBase,
          intoBase: payload.intoBase,
          tip: payload.tip ?? null,
          expectedHeadOid: payload.expectedHeadOid ?? null,
          basePrNumber: payload.basePrNumber ?? null,
          prNumber: payload.prNumber ?? null,
          prRepo: payload.prRepo ?? null,
          push: payload.push === true,
        }),
      };
    }
    if (action === 'create') {
      const task = validateTask(payload.task, readState(home));
      if (task.worktree?.adopted) {
        // Re-verify live git worktree membership and branch on the server so forged/stale adopted flags cannot target the main checkout.
        const verified = await adopt({ path: task.root, base: task.worktree.base });
        if (verified.branch !== task.worktree.branch || verified.base !== task.worktree.base) {
          throw Error('The adopted worktree branch or repository changed; adopt it again');
        }
        task.worktree = { ...task.worktree, baseBranch: verified.baseBranch, baseCommit: verified.baseCommit };
      }
      const repoSlug = await originSlug(task.worktree?.base ?? task.root);
      if (repoSlug) task.repoSlug = repoSlug;
      const skippedSetup = task.worktree && !task.worktree.adopted && (await resolveRepoConfig(task.worktree.base, repoSlug)).ignored?.setupCommand;
      await fp(task);
      if (task.executor) await getActor(task.executor, task, 'executor');
      if (task.reviewer) await getActor(task.reviewer, task, 'reviewer');
      await makeRoom(1);
      const start = (doc) => {
        validateTask(payload.task, doc); roomFor(doc, 1); doc.tasks.push(task); log(doc, task, 'Task created', 'Existing agents linked; no message sent', 'Human');
        if (task.worktree?.before) log(doc, task, 'Work before the run kept', task.worktree.before.ref);
        if (skippedSetup) log(doc, task, 'Worktree setup', ignoredCommandNote('setupCommand', skippedSetup), 'Relevo');
        // A second opinion starts at the checks: the work to review is already in the checkout.
        if (payload.start === true) { task.state = 'ready'; task.nextRole = task.reviewOnly ? 'checks' : 'executor'; doc.engine.enabled = true; log(doc, task, 'Task started', 'Ready work runs when dependencies and agents are available', 'Human'); }
        return { taskId: task.id };
      };
      if (!task.worktree?.adopted) return update(start);
      // The person's uncommitted work is nowhere else: a copy stays as long as the attempts' do, whatever the writer does.
      task.worktree.before = await snapshotAttempt(task.worktree, { taskId: task.id, number: 0, tree: await snapshotTree(task.root, await gitEnv(task), indexDir()), at: clock() });
      try { return update(start); }
      catch (error) { await dropAttemptRef(task.worktree.base, task.worktree.before).catch(() => {}); throw error; }
    }
    const planDeps = { home, readState, update, clock, validateTask, makeRoom, originSlug, fp, getActor, log };
    if (action === 'create-plan') return createPlan(payload, planDeps);
    if (action === 'start-plan') return startPlan(payload, planDeps);
    if (action === 'cancel-plan') return cancelPlan(payload, planDeps);
    if (action === 'stop') return update((doc) => applyStopAll(doc, { log }));
    if (action === 'preference-propose' || action === 'preference-update' || action === 'preference-delete') return update((doc) => {
      if (action === 'preference-propose') doc.preferences = proposePreference(doc.preferences, { ...payload.preference, id: uid() });
      else if (action === 'preference-update') doc.preferences = updatePreference(doc.preferences, payload.id, payload.patch);
      else doc.preferences = deletePreference(doc.preferences, payload.id);
      log(doc, null, 'Preference changed', 'Only accepted preferences are included in future tasks', 'Human');
    });
    if (action === 'suggest-preferences') return { doc: readState(home), suggestions: proposeFromDecisions(readState(home).tasks, { root: payload.root }) };
    if (action === 'batch') {
      const before = readState(home), selected = decisionBatch(before.tasks, payload.ids, payload.outcome, payload.revisions);
      if (payload.preview !== false) return { doc: before, preview: selected };
      const fingerprints = Object.fromEntries(await Promise.all(selected.map(async (item) => { const task = taskById(before, item.taskId); return [task.id, await fp(task)]; })));
      const decided = update((doc) => {
        decisionBatch(doc.tasks, payload.ids, payload.outcome, payload.revisions);
        for (const item of selected) { const task = taskById(doc, item.taskId); decide(doc, task, { ...payload, revision: payload.revisions[task.id] }, fingerprints[task.id]); }
      });
      if (payload.outcome !== 'accept') return decided;
      const acceptedTasks = selected.map((item) => taskById(before, item.taskId));
      const committed = new Map(), commits = [];
      for (const task of acceptedTasks.filter((t) => t.worktree)) {
        const result = await commitAccepted(task, payload.revisions[task.id]);
        committed.set(task.id, await landed(task, result));
        if (result.failure || result.warning) commits.push({ taskId: task.id, title: task.title, ...commitNote(result) });
        try { update((doc) => logCommit(doc, taskById(doc, task.id), result)); } catch { /* the branch keeps the commit; the next run is still recorded */ }
      }
      for (const task of acceptedTasks) await maybeRunAcceptHook(task, { committed: task.worktree ? committed.get(task.id) === true : true });
      return { doc: readState(home), ...(commits.length ? { result: { commits } } : {}) };
    }
    const before = taskById(readState(home), payload.taskId);
    if (action === 'refresh') {
      const revision = await fp(before);
      const evidenceStatus = await Promise.all(before.evidence.map(async (e) => ({ id: e.id, valid: await verifyArtifact(e) })));
      return update((doc) => {
        const task = taskById(doc, before.id);
        for (const e of task.evidence) e.valid = evidenceStatus.find((s) => s.id === e.id)?.valid ?? false;
        if (task.revision && task.revision !== revision && task.state === 'needs_you') {
          task.state = 'blocked'; task.error = 'The checkout changed. Run a new review before accepting.';
          log(doc, task, 'Review became stale', task.error);
        }
      });
    }
    if (action === 'attach') {
      const current = await fp(before);
      if (!before.revision || current !== before.revision) throw Error('Refresh and review this checkout before attaching evidence');
      const artifact = await attachArtifact({ stateDir: dir, taskId: before.id, source: payload.source, kind: payload.kind, revision: current, label: payload.label });
      try { return update((doc) => { const task = taskById(doc, before.id); if (task.revision !== current) throw Error('Task changed'); task.evidence.push(artifact); log(doc, task, 'Evidence attached', artifact.label || artifact.kind, 'Human'); }); }
      catch (e) { await removeArtifact(dir, artifact); throw e; }
    }
    if (action === 'remove-artifact') {
      const artifact = before.evidence.find((e) => e.id === payload.artifactId);
      if (!artifact) throw Error('Artifact no longer exists');
      await removeArtifact(dir, artifact);
      return update((doc) => { const task = taskById(doc, before.id); task.evidence = task.evidence.filter((e) => e.id !== artifact.id); log(doc, task, 'Evidence removed', artifact.label || artifact.kind, 'Human'); });
    }
    // A stuck run tries once more in place: same worktree, writer and reviewer, with what to fix.
    if (action === 'retry') {
      assertRetryText(payload.text);
      return update((doc) => applyRetryTask(doc, before.id, payload, { clock, log }));
    }
    if (action === 'decide') {
      const current = await fp(before);
      const decided = update((doc) => decide(doc, taskById(doc, before.id), payload, current));
      if (payload.outcome !== 'accept') return decided;
      if (!before.worktree) {
        await maybeRunAcceptHook(before);
        return { doc: readState(home) };
      }
      const result = await commitAccepted(before, payload.revision);
      const committed = update((doc) => logCommit(doc, taskById(doc, before.id), result));
      const didCommit = await landed(before, result);
      // Asked for and not turned off: the draft pull request opens now. If it can't, the acceptance and commit stand.
      if (!payload.openPR || !didCommit || result.warning || config.RUN_DRAFT_PR === false || before.worktree.prHead || before.worktree.pr) {
        await maybeRunAcceptHook(before, { committed: didCommit });
        const note = commitNote(result);
        // A run that fixes a pull request goes onto it with the same click, in this process: the panel may be gone by now.
        if (payload.push && before.worktree.prHead && !commitTrouble(note)) {
          try { note.pushed = (await command({ action: 'worktree-push', taskId: before.id })).doc.tasks.find((t) => t.id === before.id).worktree.pushed; }
          catch (e) { note.pushError = String(e.message ?? e); }
        }
        return { ...committed, result: note, doc: readState(home) };
      }
      const task = taskById(readState(home), before.id);
      try {
        const opened = await propose(task, draftBody(task));
        await maybeRunAcceptHook(before, { committed: true });
        return { ...opened, doc: readState(home) };
      } catch (e) {
        const why = String(e.stderr || e.message).trim().slice(0, 300);
        const failed = update((doc) => { log(doc, taskById(doc, before.id), 'Draft PR not opened', why, 'Human'); return { prError: why }; });
        await maybeRunAcceptHook(before, { committed: true });
        return { ...failed, doc: readState(home) };
      }
    }
    if (action === 'run-accept-hook') {
      if (before.state !== 'accepted' || before.pr || before.reviewOnly) return { result: null };
      const cmd = before.afterAccept?.command || (await resolveRepoConfig(before.worktree?.base ?? before.root, before.repoSlug ?? null)).acceptCommand;
      if (!cmd) return { result: null };
      return { result: await executeAcceptHook(before, cmd) };
    }
    if (action === 'task-file') {
      if (!before.worktree) throw Error('Only a run in its own worktree keeps its reviewed files');
      return { result: { content: await readTaskFile(before.worktree, before.attempts, payload.path) } };
    }
    if (action === 'attempt-diff') {
      const wt = before.worktree, snapshotOf = (id) => before.attempts.find((a) => a.id === id)?.snapshot;
      const to = snapshotOf(payload.to), from = payload.from == null ? null : snapshotOf(payload.from);
      if (!wt || wt.removed || !to || from === undefined) throw Error('No snapshot is kept for this attempt');
      return { result: { taskId: before.id, from: payload.from ?? null, to: payload.to, ...(await attemptDiff(wt, from, to)) } };
    }
    if (action === 'task-diff') {
      if (!before.worktree) throw Error('Only a run in its own worktree keeps its change');
      return { result: { taskId: before.id, root: before.worktree.base, ...(await taskDiff(before.worktree, before.attempts)) } };
    }
    if (action === 'worktree-status') return { result: await worktreeStatus(before.worktree) };
    // An acceptance whose commit never landed (the process died, or git failed) commits the same accepted revision.
    if (action === 'worktree-commit') {
      const accepted = before.decisions.at(-1);
      if (!before.worktree || before.state !== 'accepted' || accepted?.outcome !== 'accept') throw Error('Only an accepted worktree run can do this');
      const { commit, indexStale, settled } = before.worktree;
      if (commit && !indexStale) throw Error('This run is already committed');
      if (settled) throw Error('This run had nothing left to commit');
      assertAlone(before);
      if (commit) {
        await refreshIndex(before.worktree, commit);
        return update((doc) => { const task = taskById(doc, before.id); delete task.worktree.indexStale; log(doc, task, 'Git index refreshed', task.worktree.branch, 'Human'); });
      }
      const result = await commitAccepted(before, accepted.revision);
      const saved = update((doc) => logCommit(doc, taskById(doc, before.id), result));
      if (result.failure || result.warning) throw Error(result.failure ?? result.warning);
      return saved;
    }
    if (action === 'worktree-push') {
      if (!before.worktree?.prHead || before.state !== 'accepted') throw Error('Only an accepted run that fixes a pull request can push to it');
      let sha;
      try {
        if (before.worktree.adopted) assertAlone(before);
        sha = await pushToPullRequest(before.worktree);
      }
      catch (e) {
        const why = String(e.message ?? e).trim().slice(0, 300);
        update((doc) => { const task = taskById(doc, before.id); task.worktree.pushError = why; log(doc, task, 'Not pushed to the pull request', why, 'Human'); });
        throw e;
      }
      return update((doc) => { const task = taskById(doc, before.id); task.worktree.pushed = sha; delete task.worktree.pushError; log(doc, task, 'Pushed to the pull request', `${task.worktree.prHead} · ${sha.slice(0, 7)}`, 'Human'); });
    }
    if (action === 'worktree-pr' || action === 'worktree-remove') {
      // A cancelled run has nothing to propose; its worktree can only be discarded, with whatever it left uncommitted.
      const discard = action === 'worktree-remove' && before.state === 'cancelled';
      if (!before.worktree || (before.state !== 'accepted' && !discard)) throw Error('Only an accepted worktree run can do this');
      if (action === 'worktree-pr') {
        if (before.worktree.adopted) assertAlone(before);
        return propose(before, before.criteria.slice(0, 4000));
      }
      assertAlone(before);
      const removed = await removeRunWorktree(before.worktree, { discard });
      await dropAttemptRefs(before.worktree.base, before.id).catch(() => {});
      // The size of each attempt's change stays as history; its snapshot went with the worktree.
      return update((doc) => { const task = taskById(doc, before.id); task.worktree.removed = true;
        for (const attempt of task.attempts) delete attempt.snapshot;
        log(doc, task, 'Worktree removed', removed.branchDeleted ? `${task.worktree.branch} deleted with it` : `${task.worktree.branch} kept`, 'Human'); });
    }
    if (action === 'retry-review') {
      const current = await fp(before);
      return update((doc) => applyRetryReview(doc, before.id, current, { log }));
    }
    if (action === 'message' || action === 'skill') {
      if (!text(payload.text ?? payload.skill, 4000)) throw Error('Enter a message or configured skill');
      if (!before.executor) throw Error('A pull request review has no agent to message; post it as a draft review or fix it with a run');
      if (terminalStates.has(before.state)) throw Error('Start a new task for further work');
      if (action === 'skill' && !Object.values(SKILLS).includes(payload.skill)) throw Error('Choose an available configured skill');
      const message = action === 'skill' ? skillPrompt({ skill: payload.skill, title: before.title, criteria: [before.criteria], root: before.root,
        preferences: preferencesFor(readState(home).preferences, { goalId: before.goalId, root: before.root }) }) : payload.text.trim();
      const mode = payload.mode ?? 'queue'; if (!['queue', 'now'].includes(mode)) throw Error('Choose Queue follow-up or Send now');
      const result = update((doc) => { const task = taskById(doc, before.id); const queued = { id: uid(), text: message, mode, status: 'queued', address: task.executor.address, at: new Date(clock()).toISOString() }; task.messages.push(queued); doc.engine.enabled = true; log(doc, task, 'Message queued', message, 'Human'); return queued.id; });
      // Queue is held by Relevo until an idle session. Send now never forces a blocked prompt.
      if (mode === 'now') await deliverMessage(before.id, result.result);
      return { doc: readState(home) };
    }
    if (action === 'cancel') {
      const active = before.attempts.at(-1);
      let interruption;
      const left = active?.state === 'running' && ['stopped', 'restarted'].includes(active.checksRun) && await agentWait(before, active) === null;
      if (active?.delivery === 'acknowledged' && active.state === 'running' && !left) interruption = await interruptAttempt(before, active);
      return update((doc) => { const task = taskById(doc, before.id); task.state = 'cancelled'; task.paused = true;
        const attempt = task.attempts.at(-1);
        if (left && attempt.id === active.id) { attempt.state = 'abandoned'; attempt.endedAt ??= new Date(clock()).toISOString(); }
        if (attempt) delete attempt.checksRun;
        // A cancelled task is no longer collected, so its attempt's window ends here rather than at a later reconcile.
        if (attempt?.state === 'running') { attempt.delivery = 'uncertain'; attempt.endedAt ??= new Date(clock()).toISOString(); }
        task.error = interruption?.code ? 'Task cancelled, but interrupt was not confirmed. Inspect the agent session.' : attempt?.state === 'running' ? 'Inspect and reconcile the stopped attempt to release its checkout.' : null;
        log(doc, task, 'Task cancelled', task.error || 'No further dispatches; an interrupt request is not proof the agent stopped', 'Human'); });
    }
    if (action === 'reconcile') {
      const active = before.attempts.at(-1);
      if (!active || !['uncertain', 'sending'].includes(active.delivery)) throw Error('No uncertain attempt to reconcile');
      if (payload.attemptId !== active.id || payload.confirmStopped !== true) throw Error('Inspect the agent, then explicitly confirm this attempt stopped');
      // Stopped: its terminal is gone or finished, or the agent rests; where it is now doesn't matter.
      const seen = await hc(['get', '--json', active.address]);
      const gone = seen.code !== 0 && /"kind":\s*"not_found"/.test(`${seen.stdout}${seen.stderr}`);
      if (seen.code !== 0 && !gone) throw Error(`Could not read agent ${active.address}; try again`);
      if (!gone) {
        const observed = JSON.parse(seen.stdout);
        if (observed.state === 'live' && !['idle', 'done'].includes(statusOf(observed))) throw Error('The agent is still working');
      }
      return update((doc) => applyReconcile(doc, before.id, active.id, { clock, log }));
    }
    return update((doc) => applyPauseOrResume(doc, before.id, action, { log }));
  }
  // Another open task's files are in the same worktree: committing or removing it would take them along.
  function assertAlone(task) {
    const other = openTaskIn(readState(home).tasks.filter((item) => item.id !== task.id), task.root);
    if (other) throw Error(`“${other.title}” is open in this worktree; finish it first`);
  }
  // The branch can hold the whole result already, with nothing left for the acceptance to commit.
  async function landed(task, { sha, failure }) {
    if (sha || failure) return Boolean(sha);
    return (await worktreeStatus(task.worktree).catch(() => null))?.ahead > 0;
  }
  // Opens the draft pull request. An adopted branch that has one open gets no push: the person is offered it instead.
  async function propose(task, body) {
    const open = task.worktree.adopted ? await adoptedPullRequest(task.worktree) : null;
    const url = (open ?? await openPullRequest(task.worktree, task.title, body)).slice(0, 500);
    return update((doc) => {
      const t = taskById(doc, task.id); t.worktree.pr = url;
      log(doc, t, open ? 'Pull request already open' : 'Draft PR opened', url, 'Human');
      if (!open) return { pr: url };
      Object.assign(t.worktree, { prHead: t.worktree.branch, prUrl: url });
      return { prHead: t.worktree.branch };
    });
  }
  // Acceptance commits only the reviewed revision; a failed commit is reported and the acceptance stands.
  async function commitAccepted(task, revision) {
    try {
      const wt = task.worktree;
      // The repository's own style: conventional when most of its recent subjects are.
      const recent = await run(['git', '-C', wt.base, ...QUIET, 'log', '-20', '--format=%s'], { timeout: 15000, limit: 8000 }).catch(() => null);
      const subjects = String(recent?.stdout ?? '').split('\n').filter(Boolean);
      const { subject, body } = commitMessage(task, subjects.length > 0 && subjects.filter((s) => CONVENTIONAL.test(s)).length * 2 >= subjects.length);
      // Only a reviewer that was told its diff came from the working tree; older runs have no `tree` and commit as before.
      if (!wt.reviewedTree && [...task.attempts].reverse().find((a) => a.role === 'reviewer')?.tree === null) throw Object.assign(Error('No snapshot of the reviewed work could be made, so nothing was committed. Look at the worktree and commit it there yourself'), { final: true });
      if (wt.reviewedTree) {
        if (wt.reviewedRevision !== revision) throw Error('The reviewed tree is not the accepted revision; nothing was committed');
        if (!wt.reviewedHead && await fp(task) !== revision) throw Error('The checkout changed after review; nothing was committed');
        return { sha: await commitReviewedTree(wt, wt.reviewedTree, subject, body, wt.reviewedHead) };
      }
      if (await fp(task) !== revision) throw Error('The checkout changed after review; nothing was committed');
      return { sha: await commitWorktree(wt, subject, body, indexDir()) };
    } catch (e) {
      const why = String(e.stderr || e.message).trim().slice(0, 500);
      return e.sha ? { sha: e.sha, warning: `The commit is on ${task.worktree.branch}, but git's index there still has the old files, and committing from it would undo the work. Before you commit there, choose Refresh git index in the run window or run git reset in the worktree. Git said: ${why}` } : { failure: why, final: e.final === true };
    }
  }

  const logCommit = (doc, task, result) => applyCommitResult(doc, task, result, { log });
  const decide = (doc, task, payload, current) => applyDecision(doc, task, payload, current, { clock, planScopeIssue, log });
  async function deliverMessage(taskId, messageId) {
    const task = taskById(readState(home), taskId), message = task.messages.find((m) => m.id === messageId);
    if (!message || message.status !== 'queued') return;
    if (terminalStates.has(task.state)) return;
    if (task.attempts.at(-1)?.role === 'reviewer' && task.attempts.at(-1)?.state === 'running') return;
    // A queued follow-up cannot change the checkout underneath independent review.
    if (message.mode === 'queue' && (task.state === 'running' || task.state === 'needs_review')) return;
    const actor = await getActor(task.executor, task, 'executor');
    if (message.mode === 'queue' && !['idle', 'done'].includes(actor.status)) return;
    update((doc) => { const m = taskById(doc, taskId).messages.find((m) => m.id === messageId); if (m.status !== 'queued') throw Error('Message already submitted'); m.status = 'sending'; });
    let result;
    try { result = await hc(['send', '--json', ...(actor.status === 'done' ? [] : ['--if', actor.status]), '--', message.address, message.text]); }
    catch (e) { result = { code: 1, stderr: e.message }; }
    update((doc) => { const t = taskById(doc, taskId), m = t.messages.find((m) => m.id === messageId); m.status = result.code === 0 ? 'delivered' : 'uncertain';
      if (['needs_you', 'needs_review'].includes(t.state)) { t.state = 'blocked'; t.error = 'A follow-up was sent. Refresh and run a new review before accepting.'; }
      log(doc, t, result.code === 0 ? 'Message delivered' : 'Message delivery uncertain', result.stderr || message.text, message.address); });
  }
  const reportsDir = path.join(dir, 'reports');
  const prompt = (task, attempt, preferences, change = '') => buildAttemptPrompt({ task, attempt, preferences, change, reportsDir, mustFix: MUST_FIX });
  // A run's work as the tree accepting it would commit: what the reviewer is shown and what is committed both come from it.
  async function workTree(task) {
    if (!task.worktree || task.worktree.removed) return {};
    try { return { tree: await snapshotTree(task.root, await gitEnv(task), indexDir()) }; }
    catch (e) { return { tree: null, failure: String(e.stderr || e.message || e).trim().split('\n')[0].slice(0, 500) }; }
  }
  // Kept for comparing attempts and sizing the change. Failing to keep it is recorded and never holds the run.
  async function keepAttempt(task, { tree, failure }) {
    try {
      if (failure) throw Error(failure);
      const wt = task.worktree, number = task.attempts.filter((a) => a.role === 'executor').length;
      const snapshot = await snapshotImpl(wt, { taskId: task.id, number, tree, at: clock() });
      const change = wt.baseCommit ? await diffCounts(wt.base, wt.baseCommit, snapshot.commit).catch(() => null) : null;
      return { snapshot, ...(change ? { change } : {}) };
    } catch (e) { return { snapshotError: String(e.stderr || e.message || e).trim().slice(0, 500) }; }
  }
  const statusFile = (attemptId) => statusFilePath(reportsDir, attemptId);
  // How the agent says its work is going. A file it is still writing, or one that isn't its own, is left for the next tick.
  function noteProgress(task, attempt) {
    let progress;
    try {
      const file = statusFile(attempt.id), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 4096) return;
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (proves(attempt, written)) progress = cleanProgress(written);
    } catch { return; }
    const was = attempt.progress;
    if (!progress || (was?.line === progress.line && was.done === progress.done && was.left === progress.left)) return;
    update((doc) => { const a = taskById(doc, task.id).attempts.at(-1); if (a?.id === attempt.id && a.state === 'running') a.progress = { ...progress, at: new Date(clock()).toISOString() }; });
  }
  // A second opinion's checks run on the work as it is, then the reviewer gets it whatever they say: failures are evidence.
  async function precheck(task) {
    if (task.checksFrom) return borrowChecks(task);
    const key = `pre-${task.id}`, pending = liveChecks(key) ?? startChecks(task, key, await fp(task));
    if (!pending.done) await Promise.race([pending.promise, new Promise((resolve) => globalThis.setTimeout(resolve, CHECK_GRACE_MS).unref?.())]);
    if (!usable(pending)) return;
    checkRuns.delete(key);
    if (pending.error) throw pending.error;
    const revision = await fp(task);
    update((doc) => {
      const t = taskById(doc, task.id);
      if (t.state !== 'ready' || t.nextRole !== 'checks' || t.paused) return;
      t.checksResult = pending.checks; t.revision = revision;
      const broken = findBrokenCheck(pending.checks);
      if (broken) { t.state = 'blocked'; t.error = `The check "${broken.argv.join(' ')}" could not start (${broken.stderr || broken.code}). Fix the command, then resume.`.slice(0, 1000); return; }
      if (revision !== pending.revision) { t.state = 'blocked'; t.error = 'The work changed while its checks ran. Ask for a second opinion again once the agent stops.'; return; }
      t.state = 'needs_review'; t.nextRole = 'reviewer';
      log(doc, t, 'Checks observed', pending.checks.length ? `${pending.checks.filter((check) => check.code === 0).length} of ${pending.checks.length} checks passed` : 'No checks configured');
    });
    // Only another tick sends it to its reviewer, and no event may come to cause one.
    wake();
  }
  // Another reviewer of the same pull request ran the tests in its own worktree: this one reads their results.
  async function borrowChecks(task) {
    const from = readState(home).tasks.find((t) => t.id === task.checksFrom);
    if (from && from.state === 'ready' && from.nextRole === 'checks' && !terminalStates.has(from.state)) return;
    const revision = await fp(task);
    update((doc) => {
      const t = taskById(doc, task.id);
      if (t.state !== 'ready' || t.nextRole !== 'checks' || t.paused) return;
      t.checksResult = from?.checksResult ?? []; t.revision = revision; t.state = 'needs_review'; t.nextRole = 'reviewer';
      log(doc, t, 'Checks observed', `From ${from?.reviewer?.label ?? 'the other review'}: ${t.checksResult.filter((c) => c.code === 0).length} of ${t.checksResult.length} passed`);
    });
    wake();
  }
  async function dispatch(taskId) {
    const doc = readState(home), task = taskById(doc, taskId), role = task.nextRole || (task.state === 'needs_review' ? 'reviewer' : 'executor'), actor = task[role];
    // Its reviewer opens only now; the Inbox opens it and names it with assign-reviewer.
    if (role === 'reviewer' && !actor && task.reviewLater && task.state === 'needs_review') {
      if (!task.reviewerOpenError && task.waitsFor !== 'Opening its reviewer') update((next) => { const t = taskById(next, task.id); if (t.state === 'needs_review' && !t.reviewerOpenError) t.waitsFor = 'Opening its reviewer'; });
      return;
    }
    if (!doc.engine.enabled || task.paused || !['ready', 'needs_review'].includes(task.state)) return;
    if (task.reviewOnly && task.state === 'ready' && task.nextRole === 'checks') { await precheck(task); return; }
    const scopeIssue = planScopeIssue(task, doc);
    if (scopeIssue) { block(task.id, scopeIssue); return; }
    const waitingReason = dependencyWaitReason(task, doc);
    if (waitingReason) {
      if (task.waitingReason !== waitingReason) update((next) => {
        const current = taskById(next, task.id), currentReason = dependencyWaitReason(current, next);
        if (current.state === 'ready' && !current.paused && currentReason && current.waitingReason !== currentReason) current.waitingReason = currentReason;
      });
      return;
    }
    if (task.waitingReason) {
      update((next) => {
        const current = taskById(next, task.id);
        if (current.state === 'ready' && !current.paused && !dependencyWaitReason(current, next)) current.waitingReason = null;
      });
    }
    let waits = slotWait(doc, task, actor), observed;
    // A cancel frees the checkout before the checks it stops have ended; their end wakes this again.
    const ending = [...checkRuns.values()].find((run) => !run.done && run.taskId !== task.id && run.root === actorRoot(task, role) && run.stopped());
    if (!waits && ending) waits = `Waits for the checks of “${doc.tasks.find((t) => t.id === ending.taskId)?.title ?? 'a finished run'}” to end.`;
    if (!waits && role === 'executor') {
      const busyReason = holdReason(await readHealth(), machineLimits);
      if (busyReason) waits = `Machine busy: ${busyReason}.`;
    }
    if (!waits) {
      try { observed = await getActor(actor, task, role); } catch (e) {
        // A reviewer on a prompt or busy elsewhere is waited for: blocking would cost the checked implementation its review.
        if (role !== 'reviewer' || !/is not ready/.test(e.message)) { block(task.id, e.message); return; }
      }
      if (!['idle', 'done'].includes(observed?.status)) waits = `Waits for ${agentName(actor)} to be free.`;
    }
    waits = waits?.slice(0, 500) ?? null;
    // Written only when it changes: a tick runs on every event of a watched agent.
    if ((task.waitsFor ?? null) !== waits) update((next) => {
      const t = taskById(next, task.id);
      if (['ready', 'needs_review'].includes(t.state) && !t.paused) t.waitsFor = waits;
    });
    if (waits) return;
    const revision = role === 'executor' && task.reviewSource ? await sourceFp(task.reviewSource) : await fp(task);
    if (role === 'reviewer' && task.revision !== revision) { block(task.id, 'Checkout changed after checks. Start a fresh attempt.'); return; }
    let env;
    if (role === 'reviewer') try { env = await gitEnv(task); } catch (e) { block(task.id, String(e.message || e).slice(0, 500)); return; }
    const { failure, ...work } = role === 'reviewer' ? await workTree(task) : {}, checked = [...task.attempts].reverse().find((a) => a.role === 'executor')?.tree;
    // The checkout is the one the checks ran on, so their snapshot stands in for one that could not be made now.
    if (failure && checked) work.tree = checked;
    if (work.tree && checked && work.tree !== checked) { block(task.id, 'Checkout changed after checks. Start a fresh attempt.'); return; }
    const token = uid();
    const attempt = { id: uid(), role, address: actor.address, tokenHash: tokenHash(token), delivery: 'sending', state: 'running', at: new Date(clock()).toISOString(), revision, startedTurn: observed.turn, ...('tree' in work ? { tree: work.tree } : {}) };
    // The session that does the work, for attributing its tokens later.
    const transcript = observed.labels?.['agent.transcript'];
    if (typeof transcript === 'string' && transcript && transcript.length <= 1000) attempt.transcript = transcript;
    const diff = role === 'reviewer' ? await diffImpl(task.root, task.reviewBase ?? task.worktree?.baseCommit ?? 'HEAD', env, work.tree).catch((e) => `Could not read the diff: ${e.message}`) : '';
    const change = work.tree === null ? `This diff was read from the working tree, because no snapshot of it could be made: ${failure}. Accepting will not commit it.\n\n${diff}` : diff;
    const fullPrompt = prompt(task, { ...attempt, token }, preferencesFor(doc.preferences, { goalId: task.goalId, root: task.root }), change);
    attempt.prompt = redactPrompt(fullPrompt, token);
    update((next) => {
      const t = taskById(next, task.id);
      // Human controls can change while the agent and checkout are inspected.
      // Leave that decision intact; the attempt-id guard below prevents a send.
      if (!next.engine.enabled || t.paused || !['ready', 'needs_review'].includes(t.state)) return;
      const scopeIssue = planScopeIssue(t, next);
      if (scopeIssue) throw Error(scopeIssue);
      const currentWaitingReason = dependencyWaitReason(t, next);
      if (currentWaitingReason) {
        t.waitingReason = currentWaitingReason;
        return { waiting: true };
      }
      if (checkoutBusy(next, t, actor)) return { waiting: true };
      if (role === 'executor') { if (t.round >= t.maxRounds) throw Error('Attempt budget exhausted'); t.round++; }
      t.state = 'running'; t.waitingReason = null; t.waitsFor = null; t.attempts.push(attempt); t.error = null;
      if (failure) log(next, t, ...(work.tree ? ['Snapshot not made', `The review uses the one made after the checks: ${failure}`] : ['Reviewed from the working tree', `No snapshot could be made, so accepting will not commit: ${failure}`]));
      log(next, t, 'Task assigned', `${role} → ${actor.label || actor.address}; attempt ${attempt.id}`);
    });
    if (taskById(readState(home), task.id).attempts.at(-1)?.id !== attempt.id) return;
    let result;
    // hc accepts an exact guard only for idle/working. A freshly observed done
    // session uses normal send, which still refuses blocked permission prompts.
    try { result = await hc(['send', '--json', ...(observed.status === 'done' ? [] : ['--if', 'idle']), '--', actor.address, fullPrompt]); }
    catch (e) { result = { code: 1, stderr: e.message }; }
    update((next) => {
      const t = taskById(next, task.id), a = t.attempts.find((a) => a.id === attempt.id);
      // A cancel during the send already marked it uncertain so a human can reconcile it.
      a.delivery = result.code === 0 && a.delivery !== 'uncertain' ? 'acknowledged' : 'uncertain';
      if (result.code !== 0 && !terminalStates.has(t.state)) { t.state = 'blocked'; t.error = 'Delivery not confirmed. Inspect this attempt; no automatic resend.'; }
      log(next, t, result.code === 0 ? 'Delivery acknowledged' : 'Delivery uncertain', result.stderr || 'Transport accepted the message; completion is still pending', actor.address);
    });
  }
  // Called from error handlers, so it must never throw; a busy store leaves the task for the next tick.
  function block(taskId, reason, stopInfo = null) {
    try {
      const current = taskById(readState(home), taskId);
      const nextStop = stopInfo?.stoppedBy ?? null;
      if (terminalStates.has(current.state) || (current.state === 'blocked' && current.error === reason && (current.stoppedBy ?? null) === nextStop)) return;
      update((doc) => {
        const task = taskById(doc, taskId);
        if (terminalStates.has(task.state) || (task.state === 'blocked' && task.error === reason && (task.stoppedBy ?? null) === nextStop)) return;
        task.state = 'blocked'; task.error = reason;
        if (stopInfo?.stoppedBy) {
          task.stoppedBy = stopInfo.stoppedBy;
          task.stoppedWhy = stopInfo.stoppedWhy ?? reason;
          const last = task.attempts?.at(-1);
          if (last) { last.stoppedBy = stopInfo.stoppedBy; last.stoppedWhy = stopInfo.stoppedWhy ?? reason; }
        } else {
          delete task.stoppedBy;
          delete task.stoppedWhy;
        }
        log(doc, task, 'Task blocked', stopInfo?.stoppedBy ? `[${stopInfo.stoppedBy}] ${reason}` : reason);
      });
    } catch { /* retried on the next tick */ }
  }
  async function collect(task) {
    const attempt = task.attempts.at(-1);
    if (!attempt || attempt.state !== 'running' || !['running', 'blocked'].includes(task.state)) return;
    if (checksStopped(task) && task.paused) return;
    const agentDone = ['stopped', 'restarted'].includes(attempt.checksRun);
    const file = path.join(dir, 'reports', `${attempt.id}.json`);
    noteProgress(task, attempt);
    // A half-written report or an agent still working falls through to the deadline check.
    report: if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768) { block(task.id, 'Invalid agent report file'); return; }
      let report;
      try { report = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { break report; }
      if (!proves(attempt, report) || !['completed', 'changes_requested', 'blocked'].includes(report.status) || !text(report.summary, 10000)) { block(task.id, 'Invalid or mismatched agent report'); return; }
      const extra = cleanReport(report);
      // A writer that changed the checkout but couldn't verify it in its sandbox goes on to the checks and the review,
      // which run outside it: stopping there would leave its work untested and unreviewed.
      const unverified = attempt.role === 'executor' && report.status === 'blocked' && (extra.details?.length ?? 0) > 0
        && (task.reviewSource ? await sourceFp(task.reviewSource) : await fp(task)) !== attempt.revision;
      // A reviewer's own findings decide between changes and completion; only an implementer's status is taken as said.
      const status = attempt.role === 'reviewer' ? reviewStatus(report.status, extra.findings, MUST_FIX) : unverified ? 'completed' : report.status;
      // Since a Stop its terminal may have closed or gone on to another run. Work it got for this one isn't the old attempt
      // running late, so it waits here, not at the deadline.
      const waits = agentDone ? await agentWait(task, attempt) : null;
      if (agentDone && (task.waitsFor ?? null) !== waits) update((doc) => { const t = taskById(doc, task.id); if (t.attempts.at(-1)?.id === attempt.id) t.waitsFor = waits; });
      if (waits) return;
      const actor = agentDone ? { code: 0, stdout: '{"status":"done"}' } : await hc(['get', '--json', attempt.address]);
      if (actor.code !== 0) {
        block(task.id, 'Agent disconnected before its report could be verified', { stoppedBy: 'error', stoppedWhy: 'Agent disconnected' });
        return;
      }
      const state = JSON.parse(actor.stdout);
      state.status = statusOf(state);
      // Wait until the reporting agent has stopped writing the checkout.
      if (state.status === 'working') break report;
      if (!['idle', 'done'].includes(state.status)) {
        const errSource = typeof state.error === 'string' && state.error ? state.error : state.report?.msg ?? `Agent stopped with ${state.status ?? state.state}`;
        const stop = classifyStopCause({ error: errSource });
        block(task.id, stop.stoppedBy === 'limit' ? `Plan limit reached: ${stop.stoppedWhy}` : `Agent stopped with ${state.status ?? state.state}`, stop);
        return;
      }
      let revision, checks = task.checksResult, refreshedBase = null;
      if (attempt.role === 'executor' && status === 'completed') {
        let pending = liveChecks(attempt.id);
        // Written before they start, so a Stop knows which attempts had checks to end.
        if (!pending && !update((doc) => {
          const a = taskById(doc, task.id).attempts.at(-1);
          if (!doc.engine.enabled || a?.id !== attempt.id) return false;
          a.checksRun = agentDone ? 'restarted' : 'running';
          return true;
        }).result) return;
        pending ??= startChecks(task, attempt.id, task.reviewSource ? null : await fp(task), { refresh: Boolean(task.reviewSource) });
        if (!pending.done) await Promise.race([pending.promise, new Promise((resolve) => globalThis.setTimeout(resolve, CHECK_GRACE_MS).unref?.())]);
        // Stop/cancel is not a failed check. Keep the report available so an
        // explicit resume validates this same attempt without another round.
        if (!usable(pending)) return;
        checkRuns.delete(attempt.id);
        if (pending.error) throw pending.error;
        ({ revision, checks } = pending);
        refreshedBase = pending.reviewBase ?? null;
      } else revision = await fp(task);
      // The reviewed tree is read between the two fingerprints, so it is stored only for an unchanged checkout.
      // An implementer's tree is also kept as its attempt's snapshot.
      const reviewed = attempt.role === 'reviewer' && status === 'completed', implemented = attempt.role === 'executor';
      const work = reviewed || implemented ? await workTree(task) : {}, tree = work.tree ?? null;
      // What the reviewer was shown, so a snapshot that fails now loses nothing. An attempt from an older version has no `tree`.
      const reviewedTree = !reviewed ? null : attempt.tree === undefined ? tree : attempt.tree;
      const reviewedHead = reviewedTree ? await headOf(task.worktree).catch(() => null) : null;
      const kept = implemented && 'tree' in work ? await keepAttempt(task, work) : null;
      const afterChecks = await fp(task);
      const saved = update((doc) => {
        const t = taskById(doc, task.id), a = t.attempts.at(-1);
        if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
        if (Number.isFinite(a.rateLimitedAt)) {
          a.pausedMs = (a.pausedMs ?? 0) + Math.max(0, clock() - a.rateLimitedAt);
          delete a.rateLimitedAt; delete a.resetsAt; delete a.wokeAt; delete a.resetWaitExpired;
        }
        t.waitsFor = null;
        a.state = 'reported'; a.report = { status, summary: report.summary, ...extra }; a.summary = report.summary; delete a.progress; delete a.checksRun;
        a.endedAt = new Date(clock()).toISOString(); Object.assign(a, kept, implemented && tree ? { tree } : null);
        // Each attempt keeps its own test count; the task only holds the latest results.
        if (attempt.role === 'executor' && status === 'completed' && checks.length) a.tests = { passed: checks.filter((check) => check.code === 0).length, total: checks.length };
        if (reviewed && work.failure && attempt.tree !== null) log(doc, t, 'Snapshot not made', `${reviewedTree ? 'The one the reviewer saw is kept' : 'Accepting commits the checkout only if it has not changed'}: ${work.failure}`);
        if (kept?.snapshotError) log(doc, t, 'Attempt snapshot not kept', kept.snapshotError);
        // The full prompt matters while the attempt runs; afterwards its opening is enough to audit it.
        if (a.prompt?.length > REPORTED_PROMPT) a.prompt = `${a.prompt.slice(0, REPORTED_PROMPT)}…`;
        // A valid attempt-specific report also reconciles an uncertain delivery.
        a.delivery = 'acknowledged'; t.error = null;
        log(doc, t, 'Agent reported', `${attempt.role}: ${report.summary}`, attempt.address);
        // A PR's reviewer that couldn't decide still says what it saw: that is the person's to weigh, not a stuck task.
        if (status === 'blocked' && !t.pr) { t.state = 'blocked'; t.error = report.summary; return; }
        if (attempt.role === 'reviewer' && (revision !== attempt.revision || afterChecks !== revision || (attempt.tree && tree && tree !== attempt.tree))) { t.state = 'blocked'; t.error = 'Review is stale: checkout changed during review'; return; }
        if (attempt.role === 'executor' && afterChecks !== revision) { t.state = 'blocked'; t.error = 'Checks changed the checkout. Review the changes before retrying.'; return; }
        // A check that couldn't start says nothing about the code: the person fixes the command, not the agent.
        const broken = attempt.role === 'executor' ? findBrokenCheck(checks) : null;
        if (broken) {
          t.checksResult = checks; t.revision = afterChecks; t.state = 'blocked';
          t.error = `The check "${broken.argv.join(' ')}" could not start (${broken.stderr || broken.code}). Fix the command, or make it findable from your login shell, then resume.`.slice(0, 1000);
          return;
        }
        const failed = checks.some((check) => check.code !== 0);
        // A second opinion's verdict always comes to the person: they decide whether the agent hears it.
        if ((attempt.role === 'reviewer' && status === 'changes_requested' && !t.reviewOnly) || (attempt.role === 'executor' && (failed || status !== 'completed'))) {
          t.feedback = failed ? failedChecks(checks) : feedbackOf({ summary: report.summary, findings: extra.findings }, MUST_FIX).slice(0, MAX_FEEDBACK);
          t.checksResult = checks; t.revision = afterChecks;
          if (t.round >= t.maxRounds) { t.state = 'blocked'; t.error = 'No attempts left; it needs your direction'; }
          else { t.state = 'ready'; t.nextRole = 'executor'; }
          return;
        }
        t.revision = afterChecks;
        if (refreshedBase) t.reviewBase = refreshedBase;
        if (attempt.role === 'executor') { t.checksResult = checks; t.state = 'needs_review'; t.nextRole = 'reviewer'; t.reviewerOpenError = null; log(doc, t, 'Checks observed', checks.length ? `${checks.length} checks passed` : 'No checks configured'); }
        else { t.state = 'needs_you'; if (t.worktree) Object.assign(t.worktree, { reviewedTree, reviewedHead, reviewedRevision: afterChecks }); log(doc, t, 'Human review requested', 'Inspect changes and evidence, then accept, request changes or defer'); }
      });
      // A report the state no longer takes (cancelled meanwhile) leaves no snapshot behind.
      if (kept?.snapshot && !saved.doc.tasks.some((t) => t.attempts.some((a) => a.snapshot?.commit === kept.snapshot.commit))) {
        await dropAttemptRef(task.worktree.base, kept.snapshot).catch(() => {});
      }
      fs.rmSync(statusFile(attempt.id), { force: true });
      return;
    }
    if (!agentDone) {
      const actor = await hc(['get', '--json', attempt.address]).catch(() => null);
      let state = null;
      if (actor?.code === 0) {
        try { state = JSON.parse(actor.stdout); } catch { state = null; }
      }
      const now = clock(), nowSec = now / 1000;
      const status = state ? statusOf(state) : null;
      const labels = state?.labels ?? {};
      const stopLabel = labels['agent.stop'] || '';
      const resumeLabel = labels['agent.resume'] || '';
      const waitParsed = parseWaitReset(labels[WAIT_RESET_LABEL]);
      const armedParsed = parseWaitArmed(labels[WAIT_ARMED_LABEL]);
      const hasExplicitWait = Boolean(waitParsed || armedParsed);
      const explicitResetSec = waitParsed?.resetsAt || armedParsed?.resetsAt || 0;
      const explicitResetMs = explicitResetSec > 0 ? explicitResetSec * 1000 : null;
      const errSource = typeof state?.error === 'string' && state.error ? state.error : state?.report?.msg ?? '';
      const limitCause = Boolean(errSource) && status !== 'working' && classifyStopCause({ error: errSource }).stoppedBy === 'limit';
      const rateLimited = stopLabel === 'rate_limit' || limitCause;

      const resolveQuota = () => {
        const reported = quotaOf(state?.report?.msg, nowSec);
        if (reported?.resets && reported.resets > nowSec) return { resetsAtMs: reported.resets * 1000, atLimit: true };
        const acct = terminalAccount({ labels, agent: state?.agent ?? state?.status?.app });
        const q = readAccountQuota(acct, nowSec);
        const resets = limitResetAt(q, nowSec, { minPct: HANDOFF_AT });
        const atLimit = Boolean(limitCause || (q && Math.max(q.h5?.pct ?? 0, q.d7?.pct ?? 0) >= HANDOFF_AT));
        return { resetsAtMs: resets ? resets * 1000 : null, atLimit };
      };
      const waitMessage = (resetsAtMs) => (resetsAtMs ? `Waiting for quota reset (${formatClock(resetsAtMs / 1000, nowSec)})` : 'Waiting for quota reset');

      if (task.state === 'blocked' && task.stoppedBy === 'limit') {
        if (state && (status === 'working' || (!rateLimited && stopLabel === ''))) {
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            if (Number.isFinite(a.rateLimitedAt)) a.pausedMs = (a.pausedMs ?? 0) + Math.max(0, now - a.rateLimitedAt);
            delete a.rateLimitedAt; delete a.resetsAt; delete a.wokeAt; delete a.resetWaitExpired;
            delete a.stoppedBy; delete a.stoppedWhy;
            t.state = 'running'; t.error = null; t.waitsFor = null; delete t.stoppedBy; delete t.stoppedWhy;
            log(doc, t, 'Resumed after quota limit', `${attempt.role} resumed on ${attempt.address}`, attempt.address);
          });
          return;
        }
        if (state && rateLimited && hasExplicitWait && resumeLabel !== 'stale' && resumeLabel !== 'disabled') {
          const q = explicitResetMs != null ? { resetsAtMs: explicitResetMs } : resolveQuota();
          const resetsAtMs = explicitResetMs ?? q.resetsAtMs ?? null;
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            a.rateLimitedAt ??= now;
            if (resetsAtMs != null) a.resetsAt = resetsAtMs;
            else delete a.resetsAt;
            delete a.wokeAt; delete a.resetWaitExpired; delete a.stoppedBy; delete a.stoppedWhy;
            t.state = 'running'; t.error = null; t.waitsFor = waitMessage(resetsAtMs);
            delete t.stoppedBy; delete t.stoppedWhy;
            log(doc, t, 'Waiting for quota reset', t.waitsFor, attempt.address);
          });
          return;
        }
        return;
      }

      if (Number.isFinite(attempt.rateLimitedAt) && task.state === 'running') {
        if (state && (status === 'working' || (!rateLimited && stopLabel === ''))) {
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            a.pausedMs = (a.pausedMs ?? 0) + Math.max(0, now - a.rateLimitedAt);
            delete a.rateLimitedAt; delete a.resetsAt; delete a.wokeAt; delete a.resetWaitExpired;
            t.waitsFor = null;
            log(doc, t, 'Quota wait resumed', `${attempt.role} resumed after quota reset`, attempt.address);
          });
          return;
        }
        const deadline = waitDeadline(attempt);
        const failedResume = resumeLabel === 'stale' || resumeLabel === 'disabled';
        const expired = deadline != null && now >= deadline;
        if (failedResume || expired) {
          const reason = resumeLabel === 'disabled'
            ? 'Plan limit reached; auto-resume is disabled. Resume or hand off the agent.'
            : resumeLabel === 'stale'
              ? 'Plan limit reached; auto-resume expired before resuming. Resume or hand off the agent.'
              : 'Plan limit reached; quota reset passed without resuming. Resume or hand off the agent.';
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            delete a.resetsAt; delete a.wokeAt;
            a.resetWaitExpired = true;
            t.waitsFor = null;
          });
          block(task.id, reason, { stoppedBy: 'limit', stoppedWhy: reason });
          return;
        }
        if (attempt.resetsAt == null && state && rateLimited && !hasExplicitWait) {
          const q = resolveQuota();
          if (q.resetsAtMs != null && q.resetsAtMs - now <= AUTO_RESUME_MAX_SECONDS * 1000) {
            update((doc) => {
              const t = taskById(doc, task.id), a = t.attempts.at(-1);
              if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
              a.resetsAt = q.resetsAtMs;
              t.waitsFor = waitMessage(q.resetsAtMs);
            });
            return;
          }
          const reason = q.resetsAtMs != null
            ? `Plan limit reached (resets ${formatClock(q.resetsAtMs / 1000, nowSec)}). Wait or hand off the agent.`
            : 'Plan limit reached; stopped waiting for reset.';
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            delete a.resetsAt; delete a.wokeAt;
            a.resetWaitExpired = true;
            t.waitsFor = null;
          });
          block(task.id, reason, { stoppedBy: 'limit', stoppedWhy: reason });
          return;
        }
        if (attempt.resetsAt == null && explicitResetMs != null) {
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            a.resetsAt = explicitResetMs;
            t.waitsFor = waitMessage(explicitResetMs);
          });
        }
        return;
      }

      if (state && task.state === 'running' && rateLimited) {
        if (resumeLabel === 'stale' || resumeLabel === 'disabled') {
          const reason = resumeLabel === 'disabled'
            ? 'Plan limit reached; auto-resume is disabled. Resume or hand off the agent.'
            : 'Plan limit reached; auto-resume expired before resuming. Resume or hand off the agent.';
          update((doc) => {
            const t = taskById(doc, task.id), a = t.attempts.at(-1);
            if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
            a.rateLimitedAt ??= now;
            delete a.resetsAt; delete a.wokeAt;
            a.resetWaitExpired = true;
            t.waitsFor = null;
          });
          block(task.id, reason, { stoppedBy: 'limit', stoppedWhy: reason });
          return;
        }
        if (!attempt.resetWaitExpired) {
          if (hasExplicitWait) {
            const q = explicitResetMs != null ? { resetsAtMs: explicitResetMs } : resolveQuota();
            const resetsAtMs = explicitResetMs ?? q.resetsAtMs ?? null;
            update((doc) => {
              const t = taskById(doc, task.id), a = t.attempts.at(-1);
              if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
              a.rateLimitedAt = now;
              if (resetsAtMs != null) a.resetsAt = resetsAtMs;
              else delete a.resetsAt;
              t.waitsFor = waitMessage(resetsAtMs);
              log(doc, t, 'Waiting for quota reset', t.waitsFor, attempt.address);
            });
            return;
          }
          const { resetsAtMs, atLimit } = resolveQuota();
          if (resetsAtMs != null && resetsAtMs - now <= AUTO_RESUME_MAX_SECONDS * 1000) {
            update((doc) => {
              const t = taskById(doc, task.id), a = t.attempts.at(-1);
              if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
              a.rateLimitedAt = now;
              a.resetsAt = resetsAtMs;
              t.waitsFor = waitMessage(resetsAtMs);
              log(doc, t, 'Waiting for quota reset', t.waitsFor, attempt.address);
            });
            return;
          }
          if ((resetsAtMs != null && resetsAtMs - now > AUTO_RESUME_MAX_SECONDS * 1000) || atLimit) {
            const reason = resetsAtMs != null
              ? `Plan limit reached (resets ${formatClock(resetsAtMs / 1000, nowSec)}). Wait or hand off the agent.`
              : 'Plan limit reached; reset time unknown. Wait or hand off the agent.';
            update((doc) => {
              const t = taskById(doc, task.id), a = t.attempts.at(-1);
              if (a?.id !== attempt.id || a.state !== 'running' || terminalStates.has(t.state)) return;
              a.rateLimitedAt ??= now;
              delete a.resetsAt; delete a.wokeAt;
              t.waitsFor = null;
            });
            block(task.id, reason, { stoppedBy: 'limit', stoppedWhy: reason });
            return;
          }
        }
      }
    }
    if (!attempt.timedOut && clock() > attemptDue(attempt, task.maxMinutes, clock())) {
      if (attempt.delivery === 'acknowledged') await interruptAttempt(task, attempt);
      update((doc) => { const t = taskById(doc, task.id), a = t.attempts.at(-1); if (a?.id !== attempt.id) return;
        a.timedOut = true; a.endedAt = new Date(clock()).toISOString(); a.delivery = 'uncertain'; t.state = 'blocked'; t.error = 'Attempt time limit reached; inspect and reconcile the agent before continuing'; log(doc, t, 'Attempt timed out', t.error); });
    }
  }
  // Stopped checks are never reused; they stay in the map so the run that replaces them waits for them.
  const liveChecks = (key) => { const pending = checkRuns.get(key); return pending?.stopped() ? undefined : pending; };
  // When a stop got in before finished checks were used, or the state can't be read, another tick decides.
  const usable = (pending) => { if (!pending.done) return false; if (pending.stopped() === false) return true; wake(); return false; };
  // Stop or cancel reaches this process only through the state file: the watcher is fast, the poll can't miss it.
  // `refresh`: a second opinion's next round, whose snapshot first takes what the writer changed.
  function startChecks(task, attemptId, revision, { refresh = false } = {}) {
    // An older attempt of this task must not keep running checks in the checkout.
    const older = [...checkRuns.values()].filter((other) => other.taskId === task.id && !other.done);
    for (const other of older) other.controller.abort();
    const controller = new globalThis.AbortController();
    let stops, watcher;
    const stopped = () => {
      if (controller.signal.aborted) return true;
      let doc;
      // One failed read is no reason to stop healthy checks: null, and the poll asks again.
      try { doc = readState(home); } catch { return null; }
      const seen = doc.engine.stops ?? 0, current = doc.tasks.find((item) => item.id === task.id);
      stops ??= seen;
      if (!doc.engine.enabled || seen !== stops || !current || current.state === 'cancelled') controller.abort();
      return controller.signal.aborted;
    };
    const poll = globalThis.setInterval(stopped, STOP_POLL_MS);
    poll.unref?.();
    const unwatch = () => { globalThis.clearInterval(poll); watcher?.close(); };
    try {
      watcher = fs.watch(dir, (_event, name) => { if (String(name) === 'state.json') stopped(); });
      watcher.on?.('error', () => {});
    } catch { /* no watcher left to open: the poll is enough */ }
    controller.signal.addEventListener('abort', unwatch, { once: true });
    // Without a first read there is no count to compare a later stop with: these checks don't start, and a tick tries again.
    if (stopped() === null) controller.abort();
    const pending = { revision, done: false, taskId: task.id, root: task.root, controller, stopped };
    // Checks get their own budget: a report near the attempt deadline must not fail them.
    pending.promise = Promise.resolve()
      .then(async () => {
        // Two runs never share the checkout, and what the older one wrote counts in this one's revision.
        await Promise.all(older.map((other) => other.promise));
        if (controller.signal.aborted) return;
        if (older.length && !refresh) pending.revision = await fp(task);
        if (refresh) {
          pending.reviewBase = (await refreshSnapshotImpl({ source: task.reviewSource, path: task.root, reviewBase: task.reviewBase ?? null, base: recordedBase(task.reviewSource), home }))?.base ?? null;
          pending.revision = await fp(task);
        }
        if (task.reviewSource && task.checks.length && fs.existsSync(task.reviewSource)) await copyDependencies({ source: task.reviewSource, path: task.root });
      })
      .then(() => controller.signal.aborted ? [] : checksImpl(task.root, task.checks, { signal: controller.signal, timeoutMs: Math.min(task.maxMinutes, 10) * 60000 }))
      .then((checks) => { pending.checks = checks; }, (error) => { pending.error = error; })
      .finally(() => { unwatch(); pending.done = true;
        if (controller.signal.aborted && checkRuns.get(attemptId) === pending) checkRuns.delete(attemptId);
        // Also after a stop: if its resume went unnoticed, this is what starts the checks again.
        wake(); });
    checkRuns.set(attemptId, pending);
    return pending;
  }

  async function tick() {
    let doc = readState(home); if (!doc.engine.enabled) return;
    if (healthImpl) {
      const sample = await readHealth(true);
      const activeAddrs = new Set(doc.tasks.filter((t) => !terminalStates.has(t.state))
        .flatMap((t) => [t.executor?.address, t.reviewer?.address]).filter(Boolean));
      const allAddrs = new Set(doc.tasks.flatMap((t) => [t.executor?.address, t.reviewer?.address]).filter(Boolean));
      for (const addr of reapedTerminals) if (!allAddrs.has(addr)) reapedTerminals.delete(addr);
      const reclaimable = finishedAgents(doc.tasks).filter((addr) => !activeAddrs.has(addr) && !reapedTerminals.has(addr));
      const step = memoryGuardStep(memoryGuard, sample, { limits: machineLimits, now: clock(), reclaimable });
      memoryGuard = step.state;
      if (step.reap.length) {
        const reaped = [];
        for (const address of step.reap) {
          if (!/^[a-zA-Z0-9][-a-zA-Z0-9_/]*$/.test(address)) continue;
          const got = await hc(['get', '--json', address]).catch(() => null);
          if (got?.code !== 0) {
            if (/"kind":\s*"not_found"/.test(`${got?.stdout ?? ''}${got?.stderr ?? ''}`)) reapedTerminals.add(address);
            continue;
          }
          let status = null;
          try { status = statusOf(JSON.parse(got.stdout)); } catch { status = null; }
          if (!['idle', 'done'].includes(status)) continue;
          const killed = await hc(['kill', address]).catch(() => null);
          if (killed?.code === 0) {
            reapedTerminals.add(address);
            reaped.push(address);
          }
        }
        if (reaped.length) {
          try { update((next) => log(next, null, 'Memory guard', `Reaped ${reaped.length} idle finished terminal(s) at ${sample.memory}% RAM`, 'Relevo')); } catch { /* ignore */ }
        }
      } else if (step.alert) {
        try { update((next) => log(next, null, 'Memory pressure', `Memory at ${sample.memory}% with no idle run terminals to reap`, 'Relevo')); } catch { /* ignore */ }
      }
    }
    for (const task of doc.tasks) {
      if (terminalStates.has(task.state)) continue;
      try { await collect(task); } catch (e) { block(task.id, e.message); }
    }
    doc = readState(home);
    for (const task of doc.tasks) {
      if (task.paused || terminalStates.has(task.state)) continue;
      try {
        const latestAttempt = task.attempts.at(-1);
        const holdMessage = latestAttempt?.state === 'running' && (
          Number.isFinite(latestAttempt.rateLimitedAt) || Boolean(latestAttempt.resetWaitExpired) || task.stoppedBy === 'limit'
        );
        const queued = task.messages.find((m) => m.status === 'queued');
        if (queued && !holdMessage && !['running', 'needs_review'].includes(task.state)) { await deliverMessage(task.id, queued.id); continue; }
        await dispatch(task.id);
      } catch (e) { block(task.id, e.message); }
    }
  }
  function recover() {
    return update((doc) => applyRecover(doc, { log }));
  }
  // Null when nothing was running, else a promise for the end of what was.
  const stopChecks = () => {
    const running = [...checkRuns.values()].filter((pending) => !pending.done);
    for (const pending of running) pending.controller.abort();
    return running.length ? Promise.all(running.map((pending) => pending.promise)) : null;
  };
  return { command, tick, recover, dispatch, stopChecks, read: () => readState(home) };
}
