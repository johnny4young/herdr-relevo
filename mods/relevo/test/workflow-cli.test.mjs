import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setImmediate as immediate } from 'node:timers';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { IDLE_MS, ensureEngine, isEngine, main, parseArgs, serve, waitForStop } from '../runtime/cli.mjs';
import { isCoordinator } from '../runtime/secret-cli.mjs';

async function fixture(fn) {
  const home = await fs.promises.realpath(await mkdtemp(join(tmpdir(), 'relevo-cli-')));
  try { await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}

test('CLI parser requires an absolute home and one JSON command payload', () => {
  assert.throws(() => parseArgs(['--home', 'relative', 'command', '{}']), /absolute/);
  assert.throws(() => parseArgs(['--home', '/tmp/h', 'command', '{']), /valid JSON/);
  assert.deepEqual(parseArgs(['--home', '/tmp/h', 'command', '{"action":"read"}']), {
    home: '/tmp/h', action: 'command', payload: { action: 'read' },
  });
});

test('import-safe CLI entrypoint prints JSON and uses exit code one for command errors', async () => fixture(async (home) => {
  const cli = fileURLToPath(new URL('../runtime/cli.mjs', import.meta.url));
  const ok = spawnSync(process.execPath, [cli, '--home', home, 'command', '{"action":"read"}'], { encoding: 'utf8' });
  assert.equal(ok.status, 0); assert.ok(JSON.parse(ok.stdout).doc);
  const bad = spawnSync(process.execPath, [cli, '--home', home, 'command', '{"action":"missing"}'], { encoding: 'utf8' });
  assert.equal(bad.status, 1); assert.match(JSON.parse(bad.stdout).error, /Task is no longer available/);
}));

test('command returns document JSON and reports errors with exit code one', async () => fixture(async (home) => {
  const runtimeFactory = () => ({ command: async () => ({ doc: { engine: { enabled: false }, tasks: [] }, result: { ok: true } }), read: () => ({}) });
  const success = await main(['--home', home, 'command', '{"action":"read"}'], { runtimeFactory });
  assert.equal(success.code, 0); assert.equal(success.output.doc.engine.enabled, false);
  const failure = await main(['--home', home, 'command', '{}'], { runtimeFactory: () => ({ command: async () => { throw Error('rejected'); } }) });
  assert.deepEqual(failure, { code: 1, output: { error: 'rejected' } });
}));

test('only explicit work starts attach an engine, and start failures report the saved command result', async () => fixture(async (home) => {
  const doc = { engine: { enabled: true }, tasks: [{ id: 'task-1', state: 'ready' }] };
  const runtimeFactory = () => ({ command: async () => ({ doc, result: { taskId: 'task-1' } }), read: () => doc });
  const passive = await main(['--home', home, 'command', '{"action":"create"}'], { runtimeFactory, ensureEngine: async () => assert.fail('create must not start the engine') });
  assert.equal(passive.code, 0); assert.equal(passive.output.doc, doc);
  const active = await main(['--home', home, 'command', '{"action":"start"}'], { runtimeFactory, ensureEngine: async () => { throw Error('hc unavailable'); } });
  assert.equal(active.code, 1); assert.deepEqual(active.output, { doc, result: { taskId: 'task-1' }, error: 'hc unavailable', saved: true });
  let ensured = 0;
  const retry = await main(['--home', home, 'command', '{"action":"retry-review","taskId":"task-1"}'], { runtimeFactory, ensureEngine: async () => { ensured++; } });
  assert.equal(retry.code, 0); assert.equal(ensured, 1);
  const started = await main(['--home', home, 'command', '{"action":"create","start":true}'], { runtimeFactory, ensureEngine: async () => { ensured++; } });
  assert.equal(started.code, 0); assert.equal(ensured, 2, 'create with start attaches the engine');
}));

test('engine launch uses hc background name and does not duplicate a live lock owner', async () => fixture(async (home) => {
  const calls = [], runCommand = async (argv) => {
    calls.push(argv);
    if (argv[1] === 'get') return { code: 0, stdout: JSON.stringify({ state: 'idle', argv: ['/abs/node', '/abs/cli.mjs', '--home', home, 'serve'] }) };
    return { code: 0, stdout: '', stderr: '' };
  };
  const options = { runCommand, cli: '/abs/cli.mjs', node: '/abs/node', check: () => true };
  await ensureEngine(home, options);
  assert.deepEqual(calls[0].slice(0, 10), ['hc', 'run', '--bg', '--name', calls[0][4], '--outlive-parent', '--no-notify', '--rm', '--', '/abs/node']);
  assert.deepEqual(calls[0].slice(10), ['/abs/cli.mjs', '--home', home, 'serve']);
  await ensureEngine(home, { runCommand, node: '/abs/node', check: () => true });
  assert.equal(isCoordinator(calls.pop().slice(9)), true, 'relevo-secret knows it by its command');
  const lock = join(home, 'relevo-workflow', 'engine.lock'); await mkdir(lock, { recursive: true });
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'active' }));
  await ensureEngine(home, options); assert.equal(calls.length, 2); assert.equal(calls[1][1], 'get');
  assert.equal((await ensureEngine(home, { ...options, node: '/new/node' })).alreadyRunning, true, 'one started with another Node still counts');
}));

test('acceptance restores an enabled coordinator only for already-started eligible follow-ups', async () => fixture(async (home) => {
  let launches = 0;
  const doc = { engine: { enabled: true }, tasks: [{ id: 'a', state: 'accepted' }, { id: 'b', state: 'ready', dependsOn: ['a'], paused: false }] };
  const deps = { runtimeFactory: () => ({ command: async () => ({ doc }), read: () => doc }), ensureEngine: async () => { launches++; } };
  const command = ['--home', home, 'command', '{"action":"decide","taskId":"a","outcome":"accept"}'];
  assert.equal((await main(command, deps)).code, 0); assert.equal(launches, 1);
  doc.engine.enabled = false; await main(command, deps); assert.equal(launches, 1, 'explicit stop remains stopped');
  doc.engine.enabled = true; doc.tasks[1].state = 'planned'; await main(command, deps); assert.equal(launches, 1, 'unstarted work remains unstarted');
  doc.tasks[1].state = 'ready'; doc.tasks[1].paused = true; await main(command, deps); assert.equal(launches, 1, 'paused work remains paused');
}));

test('a same-name terminal with a different command is never treated as this home engine', async () => fixture(async (home) => {
  let calls = 0;
  await assert.rejects(ensureEngine(home, { cli: '/abs/cli.mjs', node: '/abs/node', runCommand: async () => {
    calls++;
    return calls === 1 ? { code: 1, stderr: 'name already used' } : { code: 0, stdout: JSON.stringify({ state: 'idle', argv: ['/abs/node', '/other/cli.mjs', '--home', home, 'serve'] }) };
  } }), /name already used/);
}));

test('serve recovers once, serializes report and agent wakes, and exits when engine is disabled', async () => fixture(async (home) => {
  await mkdir(join(home, 'relevo-workflow', 'reports'), { recursive: true });
  const processRef = new EventEmitter(), timeouts = [], intervals = [], spawnCalls = [], killed = [];
  const timers = {
    setTimeout(fn) { const t = { fn }; timeouts.push(t); return t; }, clearTimeout() {},
    setInterval(fn) { const t = { fn }; intervals.push(t); return t; }, clearInterval() {},
  };
  const doc = { engine: { enabled: true }, tasks: [
    { state: 'ready', paused: false, executor: { address: 't1' }, reviewer: { address: 't2' } },
    { state: 'blocked', paused: true, attempts: [{ role: 'executor', state: 'running', delivery: 'uncertain' }], executor: { address: 't3' }, reviewer: { address: 't4' } },
    { state: 'planned', paused: false, attempts: [], messages: [{ status: 'queued' }], executor: { address: 't5' }, reviewer: { address: 't6' } },
  ] };
  let recoveries = 0, active = 0, maxActive = 0, ticks = 0, reportsChanged, wakeChanged;
  const runtimeFactory = () => ({
    recover() { recoveries++; }, read: () => doc,
    async tick() { active++; maxActive = Math.max(maxActive, active); ticks++; await Promise.resolve(); active--; },
  });
  const spawnImpl = (command, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.kill = (signal) => killed.push(signal);
    spawnCalls.push({ command, args, child }); return child;
  };
  const fsImpl = Object.create(fs); fsImpl.watch = (path, wake) => { if (path.endsWith('reports')) reportsChanged = wake; else wakeChanged = wake; return { close() {} }; };
  const serving = serve(home, { runtimeFactory, fsImpl, timers, processRef, spawnImpl, pid: 424242 });
  await new Promise((resolve) => immediate(resolve));
  assert.equal(recoveries, 1);
  assert.deepEqual(spawnCalls.map(({ command, args }) => [command, args]), [
    ...['t1', 't2', 't3', 't4', 't5', 't6'].map((terminal) => ['hc', ['events', '--json', '--terminal', terminal]]),
  ]);
  reportsChanged(); spawnCalls[0].child.stdout.emit('data', 'private terminal fact'); timeouts.at(-1).fn();
  await new Promise((resolve) => immediate(resolve));
  assert.equal(maxActive, 1);
  doc.engine.enabled = false; wakeChanged('change', 'engine.wake'); timeouts.at(-1).fn();
  await serving;
  assert.deepEqual(killed, Array(6).fill('SIGTERM'));
  await assert.rejects(readFile(join(home, 'relevo-workflow', 'engine.lock', 'owner.json')));
}));

test('a live coordinator lock blocks a second daemon without recovery', async () => fixture(async (home) => {
  const dir = join(home, 'relevo-workflow', 'engine.lock'); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'owner' }));
  let recovered = 0;
  await assert.rejects(serve(home, { runtimeFactory: () => ({ recover() { recovered++; }, read: () => ({ engine: { enabled: false }, tasks: [] }) }), pid: 525252, check: () => true }), /already running/);
  assert.equal(recovered, 0);
}));

test('a stale lock is reclaimed under a startup guard before recovery runs', async () => fixture(async (home) => {
  const dir = join(home, 'relevo-workflow'), lock = join(dir, 'engine.lock');
  await mkdir(join(dir, 'reports'), { recursive: true }); await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 0, token: 'stale' }));
  const processRef = new EventEmitter(); let recoveries = 0;
  const runtimeFactory = () => ({ recover() { recoveries++; }, read: () => ({ engine: { enabled: false }, tasks: [] }) });
  await serve(home, { runtimeFactory, processRef, eventWatch: () => ({ close() {} }) });
  assert.equal(recoveries, 1); assert.equal(fs.existsSync(lock), false); assert.equal(fs.existsSync(join(dir, 'engine.acquire')), false);
}));

test('shutdown retains the lock until an in-flight coordinator tick finishes', async () => fixture(async (home) => {
  await mkdir(join(home, 'relevo-workflow', 'reports'), { recursive: true });
  const processRef = new EventEmitter(), timeouts = []; let wakeChanged;
  const timers = { setTimeout(fn) { const t = { fn }; timeouts.push(t); return t; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {} };
  const doc = { engine: { enabled: true }, tasks: [] }; let releaseTick;
  const runtimeFactory = () => ({ recover() {}, read: () => doc, tick: () => new Promise((resolve) => { releaseTick = resolve; }) });
  const fsImpl = Object.create(fs); fsImpl.watch = (path, wake) => { if (!path.endsWith('reports')) wakeChanged = wake; return { close() {} }; };
  const serving = serve(home, { runtimeFactory, fsImpl, timers, processRef, eventWatch: () => ({ close() {} }), pid: 626262 });
  await new Promise((resolve) => immediate(resolve));
  doc.engine.enabled = false; wakeChanged('change', 'engine.wake');
  assert.equal(fs.existsSync(join(home, 'relevo-workflow', 'engine.lock')), true);
  releaseTick(); await serving;
  assert.equal(fs.existsSync(join(home, 'relevo-workflow', 'engine.lock')), false);
}));

test('a live pid is the coordinator only while its command line is this home\'s serve', async () => fixture(async (home) => {
  const ps = (command) => () => ({ stdout: `${command}\n` });
  assert.equal(isEngine(process.pid, home, { cli: '/abs/cli.mjs', spawnImpl: ps(`/abs/node /abs/cli.mjs --home ${home} serve`) }), true);
  assert.equal(isEngine(process.pid, home, { cli: '/abs/cli.mjs', spawnImpl: ps('/usr/bin/vim notes.txt') }), false, 'a reused pid');
  assert.equal(isEngine(process.pid, home, { cli: '/abs/cli.mjs', spawnImpl: ps('/abs/node /abs/cli.mjs --home /other serve') }), false, 'another home');
  assert.equal(isEngine(0, home), false);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '/José/cli.mjs', '--home', home, 'serve'], { stdio: 'ignore' });
  await once(child, 'spawn');
  try { assert.equal(isEngine(child.pid, home, { cli: '/José/cli.mjs' }), true, 'a path with an accent'); }
  finally { child.kill('SIGKILL'); }
}));

test('a lock whose pid now belongs to another program is reclaimed', async () => fixture(async (home) => {
  const dir = join(home, 'relevo-workflow'), lock = join(dir, 'engine.lock');
  await mkdir(join(dir, 'reports'), { recursive: true }); await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'reused' }));
  let recoveries = 0;
  await serve(home, { runtimeFactory: () => ({ recover() { recoveries++; }, read: () => ({ engine: { enabled: false }, tasks: [] }) }),
    processRef: new EventEmitter(), eventWatch: () => ({ close() {} }) });
  assert.equal(recoveries, 1); assert.equal(fs.existsSync(lock), false);
}));

test('pausing does not wait on a lock no live coordinator holds', async () => fixture(async (home) => {
  const lock = join(home, 'relevo-workflow', 'engine.lock'); await mkdir(lock, { recursive: true });
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 0, token: 'dead' }));
  const started = Date.now();
  await waitForStop(home, { timeoutMs: 5000 });
  assert.ok(Date.now() - started < 1000);
}));

test('pausing ends when the lock goes even if its file event is lost', { timeout: 10_000 }, async () => fixture(async (home) => {
  const lock = join(home, 'relevo-workflow', 'engine.lock'); await mkdir(lock, { recursive: true });
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live' }));
  const fsImpl = Object.create(fs); fsImpl.watch = () => ({ close() {} });
  const waiting = waitForStop(home, { timeoutMs: 4000, fsImpl, check: () => true });
  await rm(lock, { recursive: true });
  await waiting;
}));

test('a stop ends when a resume has already given the lock to another coordinator', { timeout: 10_000 }, async () => fixture(async (home) => {
  const lock = join(home, 'relevo-workflow', 'engine.lock'), owner = join(lock, 'owner.json'); await mkdir(lock, { recursive: true });
  await writeFile(owner, JSON.stringify({ pid: process.pid, token: 'old' }));
  const waiting = waitForStop(home, { timeoutMs: 4000, check: () => true });
  await writeFile(owner, JSON.stringify({ pid: process.pid, token: 'new' }));
  await waiting;
}));

test('a hang-up stops the coordinator and releases its lock', async () => fixture(async (home) => {
  await mkdir(join(home, 'relevo-workflow', 'reports'), { recursive: true });
  const processRef = new EventEmitter();
  const timers = { setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {} };
  const doc = { engine: { enabled: true }, tasks: [] };
  const fsImpl = Object.create(fs); fsImpl.watch = () => ({ close() {} });
  const serving = serve(home, { runtimeFactory: () => ({ recover() {}, read: () => doc, tick: async () => {} }), fsImpl, timers, processRef,
    eventWatch: () => ({ close() {} }), pid: 727272 });
  await new Promise((resolve) => immediate(resolve));
  assert.equal(fs.existsSync(join(home, 'relevo-workflow', 'engine.lock')), true);
  processRef.emit('SIGHUP'); await serving;
  assert.equal(fs.existsSync(join(home, 'relevo-workflow', 'engine.lock')), false);
}));

test('wake starts a coordinator only when one is missing and runs still need it', async () => fixture(async (home) => {
  let launches = 0, running = false;
  const doc = { engine: { enabled: true }, tasks: [{ id: 'a', state: 'running', attempts: [{ state: 'running' }] }] };
  const deps = { runtimeFactory: () => ({ read: () => doc, command: async () => assert.fail('wake is not a runtime command') }),
    ensureEngine: async () => { launches++; }, engineRunning: () => running };
  const wake = ['--home', home, 'command', '{"action":"wake"}'];
  assert.deepEqual((await main(wake, deps)).output, { ok: true, started: true });
  running = true; await main(wake, deps); assert.equal(launches, 1, 'a live coordinator is left alone');
  running = false; doc.tasks[0].state = 'accepted'; await main(wake, deps); assert.equal(launches, 1, 'nothing left to do');
  doc.tasks[0].state = 'running'; doc.engine.enabled = false; await main(wake, deps); assert.equal(launches, 1, 'paused stays paused');
}));

// serve() with timers and a clock the test moves; `watches` counts the event watches it opened.
async function serving(home, doc) {
  await mkdir(join(home, 'relevo-workflow', 'reports'), { recursive: true });
  const intervals = [], watches = [], at = { now: 1000 };
  const timers = { setTimeout() { return 1; }, clearTimeout() {}, setInterval(fn) { intervals.push(fn); return 1; }, clearInterval() {} };
  const fsImpl = Object.create(fs); fsImpl.watch = () => ({ close() {} });
  const eventWatch = () => { const w = { broken: false, close() {} }; watches.push(w); return w; };
  let done = false;
  const run = serve(home, { runtimeFactory: () => ({ recover() {}, read: () => doc, tick: async () => {} }), fsImpl, timers,
    processRef: new EventEmitter(), eventWatch, clock: () => at.now, pid: 828282 }).then(() => { done = true; });
  await new Promise((resolve) => immediate(resolve));
  return { beat: async (ms) => { at.now += ms; intervals[0](); await new Promise((resolve) => immediate(resolve)); }, watches, get done() { return done; }, run };
}

test('a coordinator with nothing to do rests, and one with a run open stays', async () => fixture(async (home) => {
  const doc = { engine: { enabled: true }, tasks: [{ id: 'a', state: 'running', attempts: [{ state: 'running' }], executor: { address: 't1' }, reviewer: { address: 't2' } }] };
  const c = await serving(home, doc);
  await c.beat(IDLE_MS * 2);
  assert.equal(c.done, false, 'a running attempt keeps it');
  doc.tasks[0].state = 'accepted'; doc.tasks[0].attempts[0].state = 'done';
  await c.beat(IDLE_MS - 1000);
  assert.equal(c.done, false, 'idle, but not for long');
  await c.beat(1000); await c.run;
  assert.equal(fs.existsSync(join(home, 'relevo-workflow', 'engine.lock')), false);
}));

test('an agent watch that ended is opened again, at most every 30 seconds', async () => fixture(async (home) => {
  const doc = { engine: { enabled: true }, tasks: [{ id: 'a', state: 'running', attempts: [{ state: 'running' }], executor: { address: 't1' }, reviewer: { address: 't2' } }] };
  const c = await serving(home, doc);
  assert.equal(c.watches.length, 1);
  c.watches[0].broken = true;
  await c.beat(10000);
  assert.equal(c.watches.length, 1);
  await c.beat(20000);
  assert.equal(c.watches.length, 2);
  await c.beat(30000);
  assert.equal(c.watches.length, 2, 'a watch that holds is kept');
  doc.engine.enabled = false; await c.beat(0); await c.run;
}));

test('a command that leaves work starts a coordinator that rested', async () => fixture(async (home) => {
  let launches = 0, running = false;
  const doc = { engine: { enabled: true }, tasks: [{ id: 'a', state: 'ready', paused: false, attempts: [] }] };
  const deps = { runtimeFactory: () => ({ read: () => doc, command: async () => ({ doc }) }), ensureEngine: async () => { launches++; }, engineRunning: () => running };
  const command = ['--home', home, 'command', '{"action":"pause","taskId":"b"}'];
  await main(command, deps); assert.equal(launches, 1);
  running = true; await main(command, deps); assert.equal(launches, 1, 'a running one is only woken');
  running = false; doc.tasks[0].paused = true; await main(command, deps); assert.equal(launches, 1, 'nothing left for it');
}));

test('snooze-update sets and removes snoozes under lock without touching workflow state or starting the engine', async () => fixture(async (home) => {
  const appHome = join(home, 'app');
  await mkdir(appHome, { recursive: true });
  const nowSec = 1_750_000_000;
  const setRes = await main(['--home', appHome, 'command', JSON.stringify({
    action: 'snooze-update',
    homeDir: home,
    now: nowSec,
    set: { id: 'pr-1', entry: { until: nowSec + 1800, kind: '30m', untilCi: false, since: 0, label: 'app #1' } },
  })], {
    runtimeFactory: () => assert.fail('snooze-update must not initialize workflow runtime'),
    ensureEngine: async () => assert.fail('snooze-update must not start engine'),
  });
  assert.equal(setRes.code, 0);
  assert.equal(setRes.output.ok, true);
  assert.equal(setRes.output.snoozed['pr-1'].label, 'app #1');
  assert.equal(fs.existsSync(join(appHome, 'relevo-workflow')), false);

  const snoozePath = join(home, '.local/state/relevo/snoozed.json');
  assert.equal(fs.statSync(snoozePath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(snoozePath, 'utf8'))['pr-1'].until, nowSec + 1800);

  const delRes = await main(['--home', appHome, 'command', JSON.stringify({
    action: 'snooze-update',
    homeDir: home,
    now: nowSec,
    del: 'pr-1',
  })], {
    runtimeFactory: () => assert.fail('snooze-update must not initialize workflow runtime'),
  });
  assert.equal(delRes.code, 0);
  assert.deepEqual(delRes.output.snoozed, {});
  assert.deepEqual(JSON.parse(await readFile(snoozePath, 'utf8')), {});
}));

test('reviewer-open-failed and retry-reviewer-open are passive while assign-reviewer wakes the engine', async () => fixture(async (home) => {
  await mkdir(join(home, 'relevo-workflow'), { recursive: true });
  const doc = { engine: { enabled: true }, tasks: [{ id: 'a', state: 'needs_review', paused: false, reviewLater: { account: 'codex', label: 'Codex' }, reviewer: null, attempts: [] }] };
  let launches = 0;
  const deps = {
    runtimeFactory: () => ({ read: () => doc, command: async () => ({ doc, result: { taskId: 'a' } }) }),
    ensureEngine: async () => { launches++; },
    engineRunning: () => false,
  };
  const wakeFile = join(home, 'relevo-workflow', 'engine.wake');
  assert.equal((await main(['--home', home, 'command', '{"action":"reviewer-open-failed","taskId":"a","error":"timed out"}'], deps)).code, 0);
  assert.equal((await main(['--home', home, 'command', '{"action":"retry-reviewer-open","taskId":"a"}'], deps)).code, 0);
  assert.equal(launches, 0, 'passive actions must not spawn coordinator');
  assert.equal(fs.existsSync(wakeFile), false, 'passive actions must not wake coordinator');

  doc.tasks[0].reviewer = { address: 'r1', label: 'Codex' };
  assert.equal((await main(['--home', home, 'command', '{"action":"assign-reviewer","taskId":"a","reviewer":{"address":"r1","label":"Codex"}}'], deps)).code, 0);
  assert.equal(launches, 1, 'assign-reviewer starts a rested coordinator');
}));
