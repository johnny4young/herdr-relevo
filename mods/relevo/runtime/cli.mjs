import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { processCommand, run } from './process.mjs';
import { attemptDue, createRuntime } from './coordinator.mjs';
import { sampleHealth } from './health.mjs';
import { updateSnoozedFile } from './snooze-store.mjs';
import { dismissInstructions, inspectInstructions, shareInstructions } from './claude-instructions.mjs';
import { backupRemote, pushBackup } from './worktree.mjs';
import { exec } from './run-git.mjs';
import { removals } from '../lib/removal.js';
import { CODEX_ACCOUNTS } from '../lib/launch.js';
import { codexWorktreeHomes } from '../lib/codex-home.js';
import { acquireOwned, alive, privateDir, readState, releaseOwned, stateDir, transaction } from './store.mjs';
import { checksStopped, limitHeld, needsEngine } from '../lib/engine.js';
import { processHost } from './host.mjs';
import { openReviewer } from './open-reviewer.mjs';
import { handoff, takeOutcomes } from './handoff.mjs';
import { clearAndSend } from './clear-send.mjs';
import { forkDesktop } from './fork-desktop.mjs';
import { launchRunner, removeTrain, runTrain, startTrain } from './land-train.mjs';
import { sweepDrops } from './secret-cli.mjs';
import { sendPrompt, sweepPrompts } from './prompt-file.mjs';

const cliPath = fileURLToPath(import.meta.url);
const liveTerminal = (value) => ['live', 'idle', 'working'].includes(value?.state) || ['live', 'idle', 'working'].includes(value?.status);
const engineName = (home) => `relevo-${createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 12)}`;
const terminalArgv = (value) => value?.argv ?? value?.command?.argv ?? value?.process?.argv ?? value?.foreground?.argv ?? value?.terminal?.argv;

export function parseArgs(argv) {
  const args = [...argv];
  if (args.shift() !== '--home') throw Error('Usage: cli.mjs --home ABSOLUTE_HOME command JSON | serve');
  const home = args.shift();
  if (!path.isAbsolute(home ?? '')) throw Error('--home must be an absolute path');
  const action = args.shift();
  if (action === 'serve' && args.length === 0) return { home: path.resolve(home), action };
  if (action !== 'command' || args.length !== 1) throw Error('Expected command JSON or serve');
  let payload;
  try { payload = JSON.parse(args[0]); } catch { throw Error('Command payload must be valid JSON'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error('Command payload must be a JSON object');
  return { home: path.resolve(home), action, payload };
}

// A pid is this home's coordinator only while its command line says so: after a crash the number can go to another process.
export function isEngine(pid, home, { cli = cliPath, spawnImpl = spawnSync } = {}) {
  if (!alive(pid)) return false;
  const command = processCommand(pid, { spawnImpl }) ?? '';
  return command.includes(cli) && command.includes(`--home ${path.resolve(home)} serve`);
}
const ownerOf = (home) => {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir(home), 'engine.lock', 'owner.json'), 'utf8')); } catch { return null; }
};
const ownerPid = (home) => ownerOf(home)?.pid;
export const engineRunning = (home, check = isEngine) => { const pid = ownerPid(home); return pid != null && check(pid, home); };

const ENGINE_ERRORS = { guard: 'Coordinator startup is already being resolved', unsafe: 'Coordinator lock path is unsafe',
  incomplete: 'Coordinator lock is incomplete; refusing to start a second engine', held: 'Coordinator is already running' };

export async function ensureEngine(home, { runCommand = run, cli = cliPath, node = process.execPath, check = isEngine } = {}) {
  home = path.resolve(home); cli = path.resolve(cli);
  const name = engineName(home), expected = [node, cli, '--home', home, 'serve'];
  const lock = path.join(stateDir(home), 'engine.lock', 'owner.json');
  // Any Node will do: after an upgrade, a busy coordinator finishes its runs on the one it started with.
  const currentForHome = async () => {
    const current = await runCommand(['hc', 'get', '--json', name], { timeout: 10000, limit: 8192 }).catch(() => ({ code: 1 }));
    if (current.code !== 0) return false;
    try {
      const value = JSON.parse(current.stdout), argv = terminalArgv(value);
      return liveTerminal(value) && Array.isArray(argv) && argv.length === expected.length && argv.every((arg, i) => i === 0 || arg === expected[i]);
    } catch { return false; }
  };
  try {
    if (check(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, home, { cli })) {
      if (await currentForHome()) { wakeEngine(home); return { code: 0, alreadyRunning: true }; }
      throw Error('Coordinator lock exists, but its named terminal command could not be verified');
    }
  } catch (error) { if (error.message.startsWith('Coordinator lock exists')) throw error; /* no owner or stale lock */ }
  // --rm: a coordinator that rests when idle would otherwise leave a finished terminal each time.
  const result = await runCommand(['hc', 'run', '--bg', '--name', name, '--outlive-parent', '--no-notify', '--rm', '--', ...expected], { timeout: 45000, limit: 32768 });
  if (result.code !== 0) {
    if (await currentForHome()) { wakeEngine(home); return { code: 0, alreadyRunning: true }; }
    throw Error(result.stderr?.trim() || 'Could not start the Relevo coordinator');
  }
  return result;
}

function watchAgents(addresses, onChange, spawnImpl = spawn) {
  const children = new Map();
  let closed = false, broken = false;
  const ended = () => { if (!closed) { broken = true; onChange(); } };
  for (const address of new Set(addresses)) {
    if (!/^[a-zA-Z0-9][-a-zA-Z0-9_/]{0,79}$/.test(address)) continue;
    const child = spawnImpl('hc', ['events', '--json', '--terminal', address], { stdio: ['ignore', 'pipe', 'ignore'] });
    // Events are wake-ups only. Their payload is discarded and never logged or persisted.
    child.stdout?.on('data', () => onChange());
    child.on('error', ended);
    child.on('close', ended);
    children.set(address, child);
  }
  return { get broken() { return broken; }, close() { closed = true; for (const child of children.values()) child.kill('SIGTERM'); children.clear(); } };
}

function wakeEngine(home) {
  try {
    const fd = fs.openSync(path.join(stateDir(home), 'engine.wake'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, `${Date.now()}\n`); } finally { fs.closeSync(fd); }
  } catch { /* The command can complete while the coordinator is starting. */ }
}

// Done when the lock goes or passes to another coordinator, or when no live one holds it any more (killed without its cleanup).
export async function waitForStop(home, { timeoutMs = 20000, fsImpl = fs, timers = globalThis, check = isEngine } = {}) {
  const dir = stateDir(home), lock = path.join(dir, 'engine.lock');
  if (!fsImpl.existsSync(lock)) return;
  const token = ownerOf(home)?.token;
  await new Promise((resolve, reject) => {
    let settled = false, watcher, timer, poll;
    const finish = (error) => {
      if (settled) return; settled = true;
      timers.clearTimeout(timer); timers.clearInterval(poll); watcher.close(); error ? reject(error) : resolve();
    };
    const gone = () => { if (!fsImpl.existsSync(lock) || ownerOf(home)?.token !== token || !engineRunning(home, check)) finish(); };
    watcher = fsImpl.watch(dir, gone);
    watcher.on?.('error', () => {});
    timer = timers.setTimeout(() => finish(Error(`Coordinator did not stop within ${Math.ceil(timeoutMs / 1000)} seconds`)), timeoutMs);
    // The lock's removal can go unreported; without this a finished stop would read as a timeout.
    poll = timers.setInterval(gone, 1000);
    gone();
  });
}

export function creditSleep(doc, slept, now = Date.now()) {
  for (const task of doc.tasks) {
    const attempt = task.attempts?.at(-1);
    if (attempt?.state !== 'running' || attempt.timedOut || attempt.endedAt) continue;
    if (Number.isFinite(attempt.rateLimitedAt)) attempt.wokeAt = now;
    else attempt.pausedMs = (attempt.pausedMs ?? 0) + slept;
  }
}

// `hc kill` hangs up first: without SIGHUP the coordinator would die holding its lock.
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
// A coordinator with nothing to do for this long exits; a command or the Inbox starts it when a run needs it again.
export const IDLE_MS = 10 * 60000;
// A watch that ended (its terminal restarted, hc quit) is opened again, at most this often.
const REWATCH_MS = 30000;
// How long a stopping coordinator waits for its checks to end; less than waitForStop allows it.
const CHECKS_END_MS = 10000;

// A resume that came while the last round was ending saw a live coordinator and started none: this one goes on.
// When another already took the lock, the work is that one's.
export async function serve(home, options = {}) {
  let again = await serveOnce(home, options);
  while (again) {
    try { again = await serveOnce(home, options); }
    catch (error) { if ([ENGINE_ERRORS.held, ENGINE_ERRORS.guard].includes(error.message)) return; throw error; }
  }
}

// Resolves to whether the state asks for a coordinator again after this one released its lock.
async function serveOnce(home, { runtimeFactory = createRuntime, fsImpl = fs, timers = globalThis, pid = process.pid, processRef = process,
  spawnImpl = spawn, eventWatch = watchAgents, intervalMs = 3000, debounceMs = 150, check = isEngine, idleMs = IDLE_MS, checksEndMs = CHECKS_END_MS, clock = Date.now } = {}) {
  const lock = acquireOwned(privateDir(stateDir(home)), 'engine', { pid, reclaimAbandoned: true, errors: ENGINE_ERRORS, owns: (owner) => check(owner, home) });
  let runtime, stopped = false, released = false, running = false, queued = false, timer, debounce, watcher, wakeWatcher, agentWatcher, settle;
  let watchedAddresses = '', watchedAt = 0, checksEnded = null, resumable = false, again = false;
  const reports = path.join(stateDir(home), 'reports');
  const done = new Promise((resolve) => { settle = resolve; });
  const schedule = () => {
    if (stopped) return;
    timers.clearTimeout(debounce);
    debounce = timers.setTimeout(() => { void tick(); }, debounceMs);
  };
  const refreshAgentWatch = (doc = runtime.read()) => {
    const addresses = doc.tasks.filter((task) => needsEngine([task]))
      .flatMap((task) => [task.executor?.address, task.reviewer?.address].filter(Boolean));
    const key = [...new Set(addresses)].sort().join('\0');
    if (key === watchedAddresses && !(agentWatcher?.broken && clock() - watchedAt >= REWATCH_MS)) return;
    agentWatcher?.close(); watchedAddresses = key; watchedAt = clock();
    agentWatcher = eventWatch(addresses, schedule, spawnImpl);
  };
  // A machine that slept (the gap between beats) ran no agent: that time is added to running attempts' limits. An agent's
  // event can tick before the first beat after it.
  let beat = clock();
  const creditGap = () => {
    const slept = clock() - beat - intervalMs;
    if (slept > intervalMs * 2) {
      beat = clock();
      try { transaction(home, (doc) => creditSleep(doc, slept, beat)); } catch { /* the deadline then runs from wall time */ }
    }
  };
  const tick = async () => {
    if (stopped) return;
    if (running) { queued = true; return; }
    creditGap(); running = true;
    try { await runtime.tick(); refreshAgentWatch(); }
    catch (error) {
      try { transaction(home, (doc) => { doc.engine.enabled = false; doc.engine.error = String(error?.message ?? error).slice(0, 1000); }); } catch { /* Preserve shutdown even if state storage is unavailable. */ }
      stop();
    }
    finally {
      running = false;
      if (stopped) finish();
      else if (queued) { queued = false; void tick(); }
    }
  };
  const finish = () => {
    if (!stopped || released || running || checksEnded === false) return;
    // The lock also says the checkout is in use: it stays until the stopped checks end, or the limit.
    const ending = checksEnded ? null : runtime?.stopChecks?.();
    if (ending) {
      checksEnded = false;
      let limit;
      void Promise.race([ending, new Promise((resolve) => { limit = timers.setTimeout(resolve, checksEndMs); })])
        .then(() => { timers.clearTimeout(limit); checksEnded = true; finish(); });
      return;
    }
    released = true;
    watcher?.close(); wakeWatcher?.close(); agentWatcher?.close();
    for (const signal of SIGNALS) processRef.removeListener?.(signal, onSignal);
    releaseOwned(lock);
    // Read after the release: a resume either wrote before this, or finds no lock and starts a coordinator itself.
    if (resumable) try { const doc = runtime.read(); again = doc.engine.enabled && needsEngine(doc.tasks); } catch { /* the app starts one when it can be read */ }
    settle();
  };
  const stop = () => {
    if (stopped) return;
    stopped = true; timers.clearInterval(timer); timers.clearTimeout(debounce);
    // At once, even if a tick is still running: finish waits for it, then for them.
    runtime?.stopChecks?.();
    finish();
  };
  // Stopped by the state, so the state can start it again; a signal or an error ends it for good.
  const rest = () => { resumable ||= !stopped; stop(); };
  const onSignal = () => { resumable = false; stop(); };
  const onWake = (_event, filename) => {
    if (filename?.toString() !== 'engine.wake') return;
    try { if (!runtime.read().engine.enabled) { rest(); return; } } catch { /* Repairable state errors should not kill the daemon. */ }
    schedule();
  };
  try {
    runtime = runtimeFactory({ home, wake: schedule, healthImpl: sampleHealth });
    runtime.recover();
    if (runtime.read().engine.error) transaction(home, (doc) => { delete doc.engine.error; });
    watcher = fsImpl.watch(reports, schedule); watcher.on?.('error', () => {});
    wakeWatcher = fsImpl.watch(stateDir(home), onWake); wakeWatcher.on?.('error', () => {});
    for (const signal of SIGNALS) processRef.on?.(signal, onSignal);
    refreshAgentWatch();
    let idleSince = clock(), healthTickAt = clock(), seenRevision;
    timer = timers.setInterval(() => {
      creditGap(); beat = clock();
      let doc;
      try { doc = runtime.read(); } catch { return; }
      if (!doc.engine.enabled) { rest(); return; }
      const now = clock();
      if (needsEngine(doc.tasks)) idleSince = now;
      else if (now - idleSince >= idleMs) { rest(); return; }
      if (agentWatcher?.broken) refreshAgentWatch(doc);
      // Periodic work handles attempt deadlines, machine-busy dispatch holds, and memory-guard checks.
      const deadlineDue = doc.tasks.some((task) => ['running', 'blocked'].includes(task.state)
        && !limitHeld(task)
        && !checksStopped(task) && task.attempts.at(-1)?.state === 'running' && !task.attempts.at(-1).timedOut
        && now >= attemptDue(task.attempts.at(-1), task.maxMinutes, now));
      const healthDue = now - healthTickAt >= 15000 && doc.tasks.some((task) => !task.paused && (
        (task.state === 'ready' && typeof task.waitsFor === 'string' && task.waitsFor.startsWith('Machine busy:'))
        || task.attempts.at(-1)?.state === 'running'));
      // A start or resume whose wake was lost. Only after a change, so work that can't start yet causes no ticks.
      const changed = doc.revision !== seenRevision && doc.tasks.some((task) => !task.paused && (['ready', 'needs_review'].includes(task.state) || checksStopped(task)));
      seenRevision = doc.revision;
      if (deadlineDue || healthDue || changed) {
        if (healthDue) healthTickAt = now;
        void tick();
      }
    }, intervalMs);
    let enabled = false;
    try { enabled = runtime.read().engine.enabled; } catch { /* surfaced by the next tick/read */ }
    if (enabled) await tick(); else rest();
    await done;
    return again;
  } finally { if (!stopped) stop(); }
}

const actionOf = (argv) => { try { return parseArgs(argv.slice(2)).payload?.action; } catch { return null; } };

export async function main(argv = process.argv.slice(2), deps = {}) {
  let parsed;
  try { parsed = parseArgs(argv); }
  catch (error) { return { code: 1, output: { error: error.message } }; }
  try {
    if (parsed.action === 'serve') {
      await serve(parsed.home, deps);
      return { code: 0, output: { ok: true } };
    }
    if (parsed.payload.action === 'snooze-update') {
      const targetHome = deps.userHome ?? parsed.payload.homeDir ?? os.homedir();
      const nowSec = Number.isFinite(parsed.payload.now) ? parsed.payload.now : undefined;
      const snoozed = await updateSnoozedFile(targetHome, {
        set: parsed.payload.set,
        del: parsed.payload.del,
      }, { nowSec });
      return { code: 0, output: { ok: true, snoozed } };
    }
    // Neither do the instructions each Claude account loads.
    if (parsed.payload.action === 'instructions') {
      const { op, accounts, account, expected, dismissed } = parsed.payload, home = deps.userHome ?? os.homedir();
      const done = op === 'share' ? shareInstructions(home, account, expected) : op === 'dismiss' ? await dismissInstructions(home, account, dismissed) : {};
      return { code: 0, output: { ...done, accounts: inspectInstructions(home, accounts) } };
    }
    // Maintenance's worktree backups and removals touch no run state.
    if (parsed.payload.action === 'backup-remote') return { code: 0, output: { ok: true, urls: await backupRemote(parsed.payload) } };
    if (parsed.payload.action === 'backup-push') return { code: 0, output: { ok: true, ...(await pushBackup(parsed.payload)) } };
    if (parsed.payload.action === 'remove') {
      const userHome = deps.userHome ?? os.homedir();
      return { code: 0, output: { ok: true, ...(await removals(exec, undefined, { codexHomes: () => codexWorktreeHomes(CODEX_ACCOUNTS, userHome), anchored: true }).remove(parsed.payload)) } };
    }
    // These go on whatever happens to the panel that asked.
    if (parsed.payload.action === 'handoff') {
      return { code: 0, output: { result: await handoff({ home: parsed.home, payload: parsed.payload, host: (deps.host ?? processHost)({ appHome: parsed.home }), ...deps.handoffOptions }) } };
    }
    const send = { 'clear-and-send': clearAndSend, 'fork-desktop': forkDesktop }[parsed.payload.action];
    if (send) {
      return { code: 0, output: { result: await sendPrompt(send, { home: parsed.home, userHome: deps.userHome ?? os.homedir(), payload: parsed.payload, host: (deps.host ?? processHost)({ appHome: parsed.home }) }) } };
    }
    if (parsed.payload.action === 'land-train-start') {
      return { code: 0, output: { result: await startTrain({ home: parsed.home, payload: parsed.payload, launch: deps.launchTrain ?? launchRunner(parsed.home, cliPath) }) } };
    }
    if (parsed.payload.action === 'land-train-run') {
      return { code: 0, output: { result: await runTrain({ home: parsed.home, id: parsed.payload.id, host: (deps.host ?? processHost)({ appHome: parsed.home }) }) } };
    }
    if (parsed.payload.action === 'land-train-remove') {
      removeTrain(parsed.home, parsed.payload.id);
      return { code: 0, output: { ok: true } };
    }
    if (parsed.payload.action === 'handoff-outcomes') {
      if (!parsed.payload.id) {
        sweepDrops(deps.userHome);
        sweepPrompts(deps.userHome ?? os.homedir());
        await (deps.host ?? processHost)({ appHome: parsed.home }).sweepLaunches();
      }
      return { code: 0, output: { result: takeOutcomes(parsed.home, parsed.payload.id) } };
    }
    if (parsed.payload.action === 'open-reviewer') {
      const { taskId, opening } = parsed.payload;
      const result = await openReviewer({ home: parsed.home, taskId, opening, host: (deps.host ?? processHost)({ appHome: parsed.home }),
        command: (payload) => main(['--home', parsed.home, 'command', JSON.stringify(payload)], deps), ...deps.openingOptions });
      return { code: 0, output: { doc: readState(parsed.home), result } };
    }
    const runtime = (deps.runtimeFactory ?? createRuntime)({ home: parsed.home, ...(deps.healthImpl !== undefined ? { healthImpl: deps.healthImpl } : parsed.payload.action === 'machine-health' ? { healthImpl: sampleHealth } : {}) });
    // The app asks now and then while runs are open: a coordinator that died with work left is started again.
    if (parsed.payload.action === 'wake') {
      const doc = runtime.read();
      const stalled = doc.engine?.enabled && needsEngine(doc.tasks) && !(deps.engineRunning ?? engineRunning)(parsed.home);
      if (stalled) await (deps.ensureEngine ?? ensureEngine)(parsed.home, deps.engineOptions);
      return { code: 0, output: { ok: true, started: Boolean(stalled) } };
    }
    const result = await runtime.command(parsed.payload);
    const doc = result?.doc ?? runtime.read();
    const action = parsed.payload.action;
    const startsWork = ['start', 'resume', 'retry-review'].includes(action) || (action === 'create' && parsed.payload.start === true) || (action === 'start-plan' && result?.result?.existing !== true) || (action === 'decide' && parsed.payload.outcome === 'changes') ||
      (action === 'batch' && parsed.payload.outcome === 'changes' && parsed.payload.preview === false);
    const acceptedIds = parsed.payload.outcome === 'accept' ? action === 'decide' ? [parsed.payload.taskId]
      : action === 'batch' && parsed.payload.preview === false ? parsed.payload.ids ?? [] : [] : [];
    const continuesWork = (doc.tasks ?? []).some((task) => task.state === 'ready' && !task.paused &&
      task.dependsOn?.some((id) => acceptedIds.includes(id)) && task.dependsOn.every((id) => doc.tasks.some((parent) => parent.id === id && parent.state === 'accepted')));
    const keepsEngineBusy = ['message', 'skill'].includes(action);
    const passive = ['read', 'archive', 'create', 'refresh', 'suggest-preferences', 'prepare-worktree', 'adopt-worktree', 'prepare-review', 'prepare-snapshot-review', 'remove-snapshot-review', 'ensure-guard', 'machine-health', 'load-review-rules', 'run-accept-hook', 'task-file', 'restack-pr', 'attempt-diff', 'task-diff', 'worktree-status', 'worktree-commit', 'worktree-pr', 'worktree-push', 'worktree-remove', 'reviewer-open-failed', 'retry-reviewer-open'].includes(action);
    const response = result ?? { doc };
    if (doc?.engine?.enabled && (startsWork || keepsEngineBusy || continuesWork)) {
      try { await (deps.ensureEngine ?? ensureEngine)(parsed.home, deps.engineOptions); }
      catch (error) { return { code: 1, output: { ...response, doc, error: String(error?.message ?? error), saved: true } }; }
    } else if (!passive && doc?.engine?.enabled) {
      // One that rested while idle is started again when the command leaves it work.
      if (needsEngine(doc.tasks) && !(deps.engineRunning ?? engineRunning)(parsed.home)) {
        try { await (deps.ensureEngine ?? ensureEngine)(parsed.home, deps.engineOptions); }
        catch (error) { return { code: 1, output: { ...response, doc, error: String(error?.message ?? error), saved: true } }; }
      } else wakeEngine(parsed.home);
    }
    else if (action === 'stop') {
      wakeEngine(parsed.home);
      try { await (deps.waitForStop ?? waitForStop)(parsed.home, deps.stopOptions); }
      catch (error) { return { code: 1, output: { ...response, doc, error: String(error?.message ?? error), saved: true } }; }
    }
    return { code: 0, output: response };
  } catch (error) {
    return { code: 1, output: { error: String(error?.message ?? error) } };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === cliPath) {
  const result = await main();
  process.exitCode = result.code;
  // One that reached its time limit can still have a command out: it ends with its answer.
  process.stdout.write(`${JSON.stringify(result.output)}\n`, () => { if (['handoff', 'open-reviewer', 'clear-and-send', 'fork-desktop'].includes(actionOf(process.argv))) process.exit(); });
}
