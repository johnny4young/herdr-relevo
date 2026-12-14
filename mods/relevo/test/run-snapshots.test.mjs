// Attempt snapshots on real git: where they land, what they leave alone, how they compare and when they go.
import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRuntime } from '../runtime/coordinator.mjs';
import { main } from '../runtime/cli.mjs';
import { transaction } from '../runtime/store.mjs';
import { assertNothingHidden, attemptDiff, commitReviewedTree, diffCounts, diffStat, dropAttemptRefs, prepareWorktree, snapshotAttempt, snapshotTree, trustedEnv } from '../runtime/worktree.mjs';

const out = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const refs = (root) => out(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/relevo/').split('\n').filter(Boolean);

async function repo(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-snap-'))), root = path.join(base, 'app'), home = path.join(base, 'home');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(root); fs.mkdirSync(home);
  out(root, 'init', '-q'); out(root, 'config', 'user.email', 't@example.invalid'); out(root, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\n'); fs.writeFileSync(path.join(root, 'README.md'), 'one\ntwo\nthree\n');
  out(root, 'add', '.'); out(root, 'commit', '-qm', 'init');
  const wt = await prepareWorktree({ root, title: 'Try it', home });
  const indexDir = path.join(base, 'state-tmp'); fs.mkdirSync(indexDir);
  return { base, root, home, wt, indexDir };
}
// The worktree's tree through a private index, then its commit and ref, as the coordinator does on a report.
const snap = async (wt, indexDir, taskId, number, at) => snapshotAttempt(wt, { taskId, number, tree: await snapshotTree(wt.path, await trustedEnv(wt), indexDir), at });

test('a snapshot is a commit on its own ref; the branch, HEAD, the index and the hooks are left alone', async (t) => {
  const { base, root, wt, indexDir } = await repo(t);
  const marker = path.join(base, 'hook-ran'), hooks = path.join(root, '.git', 'hooks');
  for (const name of ['pre-commit', 'post-commit', 'commit-msg', 'reference-transaction']) fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  out(root, 'update-ref', 'refs/probe/x', 'HEAD');
  assert.equal(fs.existsSync(marker), true, 'this git runs the hook on an ordinary ref update');
  out(root, 'update-ref', '-d', 'refs/probe/x'); fs.rmSync(marker);

  fs.writeFileSync(path.join(wt.path, 'README.md'), 'one\n2\nthree\nfour\n'); fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'note\n');
  fs.writeFileSync(path.join(wt.path, '.env'), 'TOKEN=local\n');
  const inner = path.join(wt.path, 'vendor', 'inner'); fs.mkdirSync(inner, { recursive: true });
  out(inner, 'init', '-q'); fs.writeFileSync(path.join(inner, 'secret.txt'), 'inner\n');
  out(wt.path, 'add', 'NOTE.md');
  const seen = () => [out(wt.path, 'rev-parse', 'HEAD'), out(wt.path, 'symbolic-ref', 'HEAD'), out(root, 'for-each-ref', 'refs/heads'), out(root, 'rev-parse', 'HEAD'),
    out(wt.path, 'status', '--porcelain'), out(wt.path, 'diff', '--cached', '--name-only'), out(wt.path, 'ls-files', '--stage')];
  const before = seen();

  const snapshot = await snap(wt, indexDir, 'task-1', 1, Date.parse('2026-03-04T05:06:07Z'));
  assert.deepEqual(Object.keys(snapshot), ['ref', 'commit', 'at']);
  assert.equal(snapshot.ref, 'refs/relevo/attempts/task-1/1'); assert.equal(snapshot.at, '2026-03-04T05:06:07.000Z');
  assert.deepEqual(refs(root), [`${snapshot.ref} ${snapshot.commit}`], 'the ref lives in the base repository');
  assert.equal(out(root, 'log', '-1', '--format=%an <%ae> %cn %p', snapshot.commit), `Relevo <relevo@localhost> Relevo ${wt.baseCommit.slice(0, 7)}`);
  assert.deepEqual(out(root, 'ls-tree', '-r', '--name-only', snapshot.commit).split('\n'), ['.gitignore', 'NOTE.md', 'README.md'], 'no ignored file and no nested repository');
  assert.deepEqual(seen(), before, 'branch, HEAD, staged files and status are unchanged');
  assert.equal(fs.existsSync(marker), false, 'no hook ran');
  assert.deepEqual(fs.readdirSync(indexDir), [], 'the temporary index is gone');
  await assert.rejects(snap(wt, indexDir, '../heads/main', 1), /cannot be named/);
  await assert.rejects(snapshotAttempt(wt, { taskId: 'task-1', number: 2, tree: 'HEAD' }), /cannot be named/);
});

test('two snapshots compare by files and lines, each compares to where the run started, and dropped refs end it', async (t) => {
  const { root, wt, indexDir } = await repo(t);
  fs.writeFileSync(path.join(wt.path, 'README.md'), 'one\n2\nthree\nfour\n'); fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'note\n');
  const first = await snap(wt, indexDir, 'task-1', 1);
  fs.rmSync(path.join(wt.path, 'NOTE.md')); fs.writeFileSync(path.join(wt.path, 'logo.bin'), Buffer.from([0, 1, 2, 0, 255]));
  fs.writeFileSync(path.join(wt.path, 'README.md'), 'one\n2\nthree\nfour\nfive\n');
  const second = await snap(wt, indexDir, 'task-1', 2);
  const other = await snap(wt, indexDir, 'task-2', 1);

  assert.deepEqual(await attemptDiff(wt, null, first), { fromCommit: wt.baseCommit, toCommit: first.commit, files: 2, added: 3, removed: 1,
    list: [{ path: 'NOTE.md', added: 1, removed: 0 }, { path: 'README.md', added: 2, removed: 1 }], truncated: false });
  assert.deepEqual(await diffCounts(root, wt.baseCommit, first.commit), { files: 2, added: 3, removed: 1 });
  assert.deepEqual(await diffCounts(root, first.commit, first.commit), { files: 0, added: 0, removed: 0 });
  const between = await attemptDiff(wt, first, second);
  assert.deepEqual([between.files, between.added, between.removed], [3, 1, 1]);
  assert.deepEqual(between.list, [{ path: 'NOTE.md', added: 0, removed: 1 }, { path: 'README.md', added: 1, removed: 0 }, { path: 'logo.bin', added: 0, removed: 0, binary: true }]);
  assert.equal((await attemptDiff({ ...wt, baseCommit: undefined }, null, first)).fromCommit, wt.baseCommit, 'an older run compares to the snapshot\'s parent');
  await assert.rejects(diffStat(root, 'HEAD', second.commit), /Two commits/);
  await assert.rejects(attemptDiff(wt, first, { ...second, commit: first.commit }), /no longer kept/);

  assert.equal(await dropAttemptRefs(root, 'task-1'), 2);
  assert.deepEqual(refs(root), [`${other.ref} ${other.commit}`], 'another task keeps its own');
  await assert.rejects(attemptDiff(wt, null, first), /no longer kept/);
  assert.equal(await dropAttemptRefs(root, '../../heads'), 0); assert.equal(await dropAttemptRefs(path.join(root, 'gone'), 'task-2'), 0);
});

async function run(t, { snapshotImpl } = {}) {
  const f = await repo(t), sends = [], cwds = new Map();
  fs.writeFileSync(path.join(f.home, 'relevo-goals.json'), JSON.stringify({ goals: [{ id: 'g1', state: 'open' }] }));
  const runCommand = async ([, ...args]) => {
    if (args[0] === 'get') return { code: 0, stdout: JSON.stringify({ state: 'live', status: { state: 'idle' }, cwd: cwds.get(args[2]) ?? f.wt.path, turn: 1,
      labels: { 'agent.transcript': `/h/.claude/projects/p/${args[2]}-session.jsonl` } }) };
    if (args[0] === 'send') { sends.push(args); return { code: 0, stdout: '', stderr: '' }; }
    throw Error(`unexpected hc ${args[0]}`);
  };
  let now = Date.parse('2026-01-02T03:04:05Z');
  const runtime = createRuntime({ home: f.home, runCommand, clock: () => now++, ...(snapshotImpl ? { snapshotImpl } : {}) });
  const create = async (extra = {}) => (await runtime.command({ action: 'create', start: true, task: { goalId: 'g1', title: 'Try it', criteria: 'Works', root: f.wt.path,
    executor: { address: 'exec-1' }, reviewer: { address: 'review-1' }, checks: [],
    worktree: { branch: f.wt.branch, base: f.wt.base, baseCommit: f.wt.baseCommit }, ...extra } })).result.taskId;
  const task = (id) => runtime.read().tasks.find((item) => item.id === id);
  // Ticks until the given role has a running attempt, then writes its report and ticks until it is taken.
  const report = async (id, role, status, summary = 'Done') => {
    for (let i = 0; i < 5 && !(task(id).attempts.at(-1)?.role === role && task(id).attempts.at(-1).state === 'running'); i++) await runtime.tick();
    const attempt = task(id).attempts.at(-1);
    assert.equal(attempt.role, role);
    const token = sends.map((args) => args.at(-1)).find((text) => text.includes(attempt.id)).match(/"token":"([^"]+)"/)[1];
    fs.writeFileSync(path.join(f.home, 'relevo-workflow', 'reports', `${attempt.id}.json`), JSON.stringify({ attemptId: attempt.id, token, status, summary }));
    for (let i = 0; i < 5 && task(id).attempts.find((a) => a.id === attempt.id).state === 'running'; i++) await runtime.tick();
    return task(id).attempts.find((a) => a.id === attempt.id);
  };
  return { ...f, runtime, create, task, report, cwds, setNow(value) { now = value; } };
}

test('each implementer report keeps a snapshot and the size of its change; the diff command reads them as JSON', async (t) => {
  const f = await run(t), id = await f.create();
  await f.runtime.tick();
  fs.writeFileSync(path.join(f.wt.path, 'NOTE.md'), 'note\n');
  const first = await f.report(id, 'executor', 'completed');
  assert.equal(first.snapshot.ref, `refs/relevo/attempts/${id}/1`);
  assert.deepEqual(Object.keys(first.snapshot), ['ref', 'commit', 'at']);
  assert.deepEqual(first.change, { files: 1, added: 1, removed: 0 });
  assert.match(first.endedAt, /^2026-01-02T/); assert.match(first.transcript, /exec-1-session\.jsonl$/);
  assert.equal(first.snapshotError, undefined);
  assert.equal(out(f.root, 'rev-parse', first.snapshot.ref), first.snapshot.commit);
  assert.equal(out(f.wt.path, 'rev-parse', 'HEAD'), f.wt.baseCommit, 'the run branch did not move');

  const review = await f.report(id, 'reviewer', 'changes_requested', 'Needs a title');
  assert.equal(review.snapshot, undefined, 'a review changes nothing to keep'); assert.ok(review.endedAt);
  assert.deepEqual(fs.readdirSync(path.join(f.home, 'relevo-workflow', 'tmp')), [], 'the tree was read through the state folder and left nothing');
  await f.runtime.tick();
  fs.writeFileSync(path.join(f.wt.path, 'NOTE.md'), '# Note\nnote\n'); fs.writeFileSync(path.join(f.wt.path, 'MORE.md'), 'more\n');
  const second = await f.report(id, 'executor', 'completed');
  assert.equal(second.snapshot.ref, `refs/relevo/attempts/${id}/2`);
  assert.deepEqual(second.change, { files: 2, added: 3, removed: 0 });
  assert.equal(refs(f.root).length, 2);

  const cli = (payload) => main(['--home', f.home, 'command', JSON.stringify(payload)], { runtimeFactory: () => f.runtime });
  const between = await cli({ action: 'attempt-diff', taskId: id, from: first.id, to: second.id });
  assert.equal(between.code, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(between.output)), { result: { taskId: id, from: first.id, to: second.id, fromCommit: first.snapshot.commit, toCommit: second.snapshot.commit,
    files: 2, added: 2, removed: 0, list: [{ path: 'MORE.md', added: 1, removed: 0 }, { path: 'NOTE.md', added: 1, removed: 0 }], truncated: false } });
  const fromBase = await cli({ action: 'attempt-diff', taskId: id, to: first.id });
  assert.deepEqual([fromBase.output.result.from, fromBase.output.result.fromCommit, fromBase.output.result.files], [null, f.wt.baseCommit, 1]);
  const none = await cli({ action: 'attempt-diff', taskId: id, from: review.id, to: second.id });
  assert.equal(none.code, 1); assert.match(none.output.error, /No snapshot is kept/);
});

test('a cancelled attempt ends when it is cancelled, not when it is reconciled later', async (t) => {
  const f = await run(t), id = await f.create();
  await f.runtime.tick();
  const running = f.task(id).attempts.at(-1);
  assert.equal(running.state, 'running');
  await f.runtime.command({ action: 'cancel', taskId: id });
  const cancelled = f.task(id).attempts.at(-1).endedAt;
  assert.ok(cancelled);
  f.setNow(Date.parse('2026-01-05T00:00:00Z'));
  await f.runtime.command({ action: 'reconcile', taskId: id, attemptId: running.id, confirmStopped: true });
  assert.equal(f.task(id).attempts.at(-1).endedAt, cancelled);
});

// A reviewed run; `work` is what its writer does before it reports.
async function reviewed(f, work) {
  const id = await f.create();
  await f.runtime.tick(); work();
  await f.report(id, 'executor', 'completed'); await f.report(id, 'reviewer', 'completed');
  return id;
}
// What an interrupted acceptance leaves: accepted and decided, with no commit recorded.
const interrupted = (f, id) => transaction(f.home, (doc) => { const task = doc.tasks.find((item) => item.id === id); task.state = 'accepted';
  task.decisions.push({ id: 'd1', outcome: 'accept', text: '', revision: task.revision, at: '2026-01-02T03:04:05Z' }); });
const commitIn = (f, name) => { fs.writeFileSync(path.join(f.wt.path, name), name); out(f.wt.path, 'add', '.'); out(f.wt.path, 'commit', '-qm', name); };

test('an accepted run with nothing to commit is done, and never undoes the commits that come later', async (t) => {
  const f = await run(t), id = await reviewed(f, () => commitIn(f, 'a.txt'));
  await f.runtime.command({ action: 'decide', taskId: id, outcome: 'accept', revision: f.task(id).revision });
  commitIn(f, 'later.txt'); fs.writeFileSync(path.join(f.wt.path, 'wip.txt'), 'wip');
  const tip = out(f.wt.path, 'rev-parse', 'HEAD');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /already committed/);
  assert.deepEqual([out(f.wt.path, 'rev-parse', 'HEAD'), f.task(id).worktree.settled, f.task(id).worktree.commit], [tip, true, undefined]);
});

test('a commit that did not land is refused over later commits, and while another run is open in the worktree', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a'));
  interrupted(f, id);
  const second = await f.create({ title: 'Second' }), start = out(f.wt.path, 'rev-parse', 'HEAD');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /“Second” is open in this worktree/);
  assert.equal(out(f.wt.path, 'rev-parse', 'HEAD'), start);
  await f.runtime.command({ action: 'cancel', taskId: second });
  commitIn(f, 'later.txt');
  const tip = out(f.wt.path, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.wt.path, 'wip.txt'), 'wip');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /commits made after the review/);
  assert.equal(out(f.wt.path, 'rev-parse', 'HEAD'), tip);
  assert.equal(f.task(id).worktree.settled, true, 'it can never land, so it is not offered again');
});

test('an older run with no reviewed commit recorded commits only an unchanged checkout', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a'));
  interrupted(f, id);
  transaction(f.home, (doc) => { delete doc.tasks.find((item) => item.id === id).worktree.reviewedHead; });
  fs.writeFileSync(path.join(f.wt.path, 'wip.txt'), 'wip');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /changed after review/);
  fs.rmSync(path.join(f.wt.path, 'wip.txt'));
  await f.runtime.command({ action: 'worktree-commit', taskId: id });
  assert.equal(out(f.wt.path, 'show', '--name-only', '--format=', 'HEAD'), 'a.txt');
});

test('accepting with a merge in progress commits nothing, keeps the merge and says so', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a'));
  const tip = out(f.wt.path, 'rev-parse', 'HEAD');
  out(f.root, 'commit', '-q', '--allow-empty', '-m', 'theirs');
  out(f.wt.path, 'merge', '-q', '--no-ff', '--no-commit', out(f.root, 'rev-parse', 'HEAD'));
  const { result } = await f.runtime.command({ action: 'decide', taskId: id, outcome: 'accept', revision: f.task(id).revision });
  assert.match(result?.commitError ?? '', /Finish or abort the merge/);
  assert.deepEqual([out(f.wt.path, 'rev-parse', 'HEAD'), out(f.wt.path, 'rev-parse', 'MERGE_HEAD')], [tip, out(f.root, 'rev-parse', 'HEAD')]);
});

for (const flag of ['skip-worktree', 'assume-unchanged']) {
  test(`a change the writer hides with ${flag} stops the run, at the report and at the commit`, async (t) => {
    const f = await run(t), id = await f.create(), hide = () => { out(f.wt.path, 'update-index', `--${flag}`, 'README.md'); fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'hidden\n'); };
    await f.runtime.tick(); hide();
    await f.report(id, 'executor', 'completed');
    assert.equal(f.task(id).state, 'blocked');
    const fix = `git update-index --no-${flag} -- 'README.md'`;
    assert.ok(f.task(id).error.endsWith(`In the worktree, run: ${fix}`), f.task(id).error);

    // What it says clears it, and the run goes on with the change in view.
    execFileSync('sh', ['-c', fix], { cwd: f.wt.path });
    await f.runtime.command({ action: 'resume', taskId: id });
    await f.report(id, 'executor', 'completed'); await f.report(id, 'reviewer', 'completed');
    assert.equal(f.task(id).state, 'needs_you');

    hide();
    const tip = out(f.wt.path, 'rev-parse', 'HEAD');
    await assert.rejects(commitReviewedTree(f.wt, f.task(id).worktree.reviewedTree, 'x', ''), /git is told to skip local changes/);
    assert.equal(out(f.wt.path, 'rev-parse', 'HEAD'), tip);
  });
}

test('an ignored file forced in is named; a sparse checkout and a submodule pointer are not', async (t) => {
  const { root, wt } = await repo(t);
  out(wt.path, 'sparse-checkout', 'set', '--no-cone', '/README.md', '/new.txt');
  fs.writeFileSync(path.join(wt.path, 'new.txt'), 'new\n'); out(wt.path, 'add', 'new.txt');
  out(wt.path, 'update-index', '--add', '--cacheinfo', `160000,${out(root, 'rev-parse', 'HEAD')},sub`);
  // The same size, in the second git wrote the file: only the index's time says it changed.
  fs.rmSync(path.join(wt.path, 'README.md')); out(wt.path, 'checkout', '--', 'README.md'); fs.writeFileSync(path.join(wt.path, 'README.md'), 'one\ntwo\nTHREE\n');
  await assertNothingHidden(wt);
  fs.writeFileSync(path.join(wt.path, '.gitignore'), '.env\n'); fs.writeFileSync(path.join(wt.path, '.env'), 'TOKEN=x\n'); out(wt.path, 'add', '-f', '--sparse', '.env');
  await assert.rejects(assertNothingHidden(wt), /'\.env': an ignored file was added by force.*git reset -- '\.env'$/);
});

test('a run on existing sessions keeps no snapshot', async (t) => {
  const f = await run(t);
  f.cwds.set('exec-2', f.root); f.cwds.set('review-2', f.root);
  const id = await f.create({ root: f.root, worktree: undefined, executor: { address: 'exec-2' }, reviewer: { address: 'review-2' } });
  const attempt = await f.report(id, 'executor', 'completed');
  assert.equal(attempt.snapshot, undefined); assert.equal(attempt.snapshotError, undefined); assert.equal(attempt.change, undefined);
  assert.deepEqual(refs(f.root), []);
  assert.equal(f.task(id).attempts.at(-1).role, 'reviewer', 'and goes on to review');
});

test('a snapshot that fails is recorded and the run goes on to review', async (t) => {
  const f = await run(t, { snapshotImpl: async () => { throw Error('fatal: unable to write new index file'); } }), id = await f.create();
  const attempt = await f.report(id, 'executor', 'completed');
  assert.equal(attempt.snapshotError, 'fatal: unable to write new index file'); assert.equal(attempt.snapshot, undefined);
  assert.equal(attempt.state, 'reported');
  await f.report(id, 'reviewer', 'completed');
  assert.equal(f.task(id).state, 'needs_you');
  assert.ok(f.runtime.read().events.some((e) => e.type === 'Attempt snapshot not kept'));
});

test('discarding a run\'s worktree and archiving a run both drop its snapshot refs', async (t) => {
  const f = await run(t), dropped = await f.create();
  fs.writeFileSync(path.join(f.wt.path, 'NOTE.md'), 'note\n');
  await f.report(dropped, 'executor', 'blocked', 'Cannot go on');
  assert.equal(refs(f.root).length, 1, 'a blocked attempt is kept too');
  await f.runtime.command({ action: 'cancel', taskId: dropped });
  await f.runtime.command({ action: 'worktree-remove', taskId: dropped });
  assert.deepEqual(refs(f.root), []);
  const attempt = f.task(dropped).attempts[0];
  assert.equal(attempt.snapshot, undefined); assert.deepEqual(attempt.change, { files: 1, added: 1, removed: 0 }, 'the size of the change stays as history');
  await assert.rejects(f.runtime.command({ action: 'attempt-diff', taskId: dropped, to: attempt.id }), /No snapshot is kept/);

  // A worktree deleted outside the app: the archive is what cleans up.
  const wt = await prepareWorktree({ root: f.root, title: 'Second', home: f.home });
  f.cwds.set('exec-3', wt.path); f.cwds.set('review-3', wt.path);
  const archived = await f.create({ root: wt.path, executor: { address: 'exec-3' }, reviewer: { address: 'review-3' }, worktree: { branch: wt.branch, base: wt.base, baseCommit: wt.baseCommit } });
  await snap(wt, f.indexDir, archived, 1);
  assert.equal(refs(f.root).length, 1);
  out(f.root, 'worktree', 'remove', '--force', wt.path);
  transaction(f.home, (doc) => { for (const task of doc.tasks) task.state = task.id === archived ? 'accepted' : task.state; });
  f.setNow(Date.parse('2026-03-01T00:00:00Z'));
  assert.equal((await f.runtime.command({ action: 'archive', olderThanDays: 0 })).result.archived, 2);
  assert.deepEqual(refs(f.root), []);
});

test('a snapshot written for a report the state no longer takes is dropped at once', async (t) => {
  let f;
  f = await run(t, { snapshotImpl: async (wt, options) => {
    const snapshot = await snapshotAttempt(wt, options);
    transaction(f.home, (doc) => { doc.tasks[0].state = 'cancelled'; });
    return snapshot;
  } });
  const id = await f.create();
  await f.runtime.tick();
  fs.writeFileSync(path.join(f.wt.path, 'NOTE.md'), 'note\n');
  const attempt = f.task(id).attempts.at(-1);
  await f.report(id, 'executor', 'completed');
  assert.equal(f.task(id).attempts.find((a) => a.id === attempt.id).snapshot, undefined);
  assert.deepEqual(refs(f.root), []);
});

test('a run\'s change reads from where it started to what the reviewer saw, then to the accepted commit', async (t) => {
  const f = await run(t), id = await f.create();
  const cli = (payload) => main(['--home', f.home, 'command', JSON.stringify(payload)], { runtimeFactory: () => f.runtime });
  await f.runtime.tick();
  fs.writeFileSync(path.join(f.wt.path, 'NOTE.md'), 'note\n');
  const attempt = await f.report(id, 'executor', 'completed');
  const early = await cli({ action: 'task-diff', taskId: id });
  assert.deepEqual([early.output.result.root, early.output.result.fromCommit, early.output.result.toCommit], [f.wt.base, f.wt.baseCommit, attempt.snapshot.commit]);
  await f.report(id, 'reviewer', 'completed', 'Fine');
  assert.equal(f.task(id).state, 'needs_you');
  const reviewed = await cli({ action: 'task-diff', taskId: id });
  assert.equal(reviewed.output.result.toCommit, f.task(id).worktree.reviewedTree);
  assert.deepEqual(reviewed.output.result.list, [{ path: 'NOTE.md', added: 1, removed: 0 }]);
  // Edited after the review: the diff still shows what was reviewed.
  fs.writeFileSync(path.join(f.wt.path, 'LATE.md'), 'late\n');
  assert.deepEqual((await cli({ action: 'task-diff', taskId: id })).output.result.list.map((file) => file.path), ['NOTE.md']);
  fs.rmSync(path.join(f.wt.path, 'LATE.md'));
  await f.runtime.command({ action: 'decide', taskId: id, outcome: 'accept', revision: f.task(id).revision });
  const accepted = await cli({ action: 'task-diff', taskId: id });
  assert.equal(accepted.output.result.toCommit, f.task(id).worktree.commit);
  assert.equal(accepted.output.result.files, 1);
  f.cwds.set('exec-2', f.root); f.cwds.set('review-2', f.root);
  const plain = await f.create({ worktree: undefined, root: f.root, executor: { address: 'exec-2' }, reviewer: { address: 'review-2' } });
  assert.match((await cli({ action: 'task-diff', taskId: plain })).output.error, /own worktree/);
});

test('accepting with openPR commits, then says why the draft pull request did not open, and the acceptance stands', async (t) => {
  const f = await run(t), id = await f.create();
  await f.runtime.tick();
  fs.writeFileSync(path.join(f.wt.path, 'NOTE.md'), 'note\n');
  await f.report(id, 'executor', 'completed');
  await f.report(id, 'reviewer', 'completed', 'Fine');
  const saved = await f.runtime.command({ action: 'decide', taskId: id, outcome: 'accept', revision: f.task(id).revision, openPR: true });
  assert.equal(f.task(id).state, 'accepted');
  assert.match(f.task(id).worktree.commit, /^[0-9a-f]{40}$/);
  assert.match(saved.result.prError, /no origin remote/);
  assert.equal(f.task(id).worktree.pr, undefined);
  assert.ok(f.runtime.read().events.some((e) => e.type === 'Draft PR not opened'));
});
