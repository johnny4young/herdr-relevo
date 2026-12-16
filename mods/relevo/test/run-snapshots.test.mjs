// Attempt snapshots on real git: where they land, what they leave alone, how they compare and when they go.
import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { changeOf, createRuntime } from '../runtime/coordinator.mjs';
import { fingerprint } from '../runtime/evidence.mjs';
import { main } from '../runtime/cli.mjs';
import { run as runProcess } from '../runtime/process.mjs';
import { transaction } from '../runtime/store.mjs';
import { attemptDiff, diffCounts, diffStat, dropAttemptRefs, prepareWorktree, snapshotAttempt, snapshotTree, trustedEnv } from '../runtime/worktree.mjs';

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

async function run(t, { snapshotImpl, fingerprintImpl, onGet } = {}) {
  const f = await repo(t), sends = [], cwds = new Map();
  fs.writeFileSync(path.join(f.home, 'relevo-goals.json'), JSON.stringify({ goals: [{ id: 'g1', state: 'open' }] }));
  const runCommand = async ([, ...args]) => {
    if (args[0] === 'get') onGet?.(args[2]);
    if (args[0] === 'get') return { code: 0, stdout: JSON.stringify({ state: 'live', status: { state: 'idle' }, cwd: cwds.get(args[2]) ?? f.wt.path, turn: 1,
      labels: { 'agent.transcript': `/h/.claude/projects/p/${args[2]}-session.jsonl` } }) };
    if (args[0] === 'send') { sends.push(args); return { code: 0, stdout: '', stderr: '' }; }
    throw Error(`unexpected hc ${args[0]}`);
  };
  let now = Date.parse('2026-01-02T03:04:05Z');
  const runtime = createRuntime({ home: f.home, runCommand, clock: () => now++, ...(snapshotImpl ? { snapshotImpl } : {}), ...(fingerprintImpl ? { fingerprintImpl } : {}) });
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
  return { ...f, runtime, create, task, report, cwds, sends, setNow(value) { now = value; } };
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
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /nothing left to commit/);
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
  assert.equal(f.task(id).worktree.settled, undefined, 'what was accepted is still not on the branch');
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

const accept = (f, id, extra = {}) => f.runtime.command({ action: 'decide', taskId: id, outcome: 'accept', revision: f.task(id).revision, ...extra });
const merging = (f, ...how) => { out(f.root, 'commit', '-q', '--allow-empty', '-m', 'theirs'); out(f.wt.path, 'merge', '-q', '--no-ff', '--no-commit', ...how, out(f.root, 'rev-parse', 'HEAD')); };

test('accepting during a merge keeps the merge; aborting it lets the same acceptance commit', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a')), tip = out(f.wt.path, 'rev-parse', 'HEAD');
  merging(f);
  const { result } = await accept(f, id);
  assert.match(result?.commitError ?? '', /A merge is in progress.*Abort it \(git merge --abort\).*finish it and the result needs a new review/);
  assert.deepEqual([out(f.wt.path, 'rev-parse', 'HEAD'), out(f.wt.path, 'rev-parse', 'MERGE_HEAD')], [tip, out(f.root, 'rev-parse', 'HEAD')]);
  out(f.wt.path, 'merge', '--abort');
  await f.runtime.command({ action: 'worktree-commit', taskId: id });
  assert.deepEqual([out(f.wt.path, 'rev-parse', 'HEAD'), out(f.wt.path, 'rev-parse', 'HEAD^')], [f.task(id).worktree.commit, tip]);
});

test('finishing the merge refuses the acceptance, each time with the reason', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a'));
  merging(f); await accept(f, id); out(f.wt.path, 'commit', '-qm', 'merged');
  const tip = out(f.wt.path, 'rev-parse', 'HEAD');
  for (let i = 0; i < 2; i++) await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /has commits made after the review, so what you accepted was not committed/);
  assert.deepEqual([out(f.wt.path, 'rev-parse', 'HEAD'), f.task(id).worktree.settled], [tip, undefined]);
});

test('a merge that changes no file is still in progress, not a run with nothing to commit', async (t) => {
  const f = await run(t), id = await reviewed(f, () => merging(f, '-s', 'ours'));
  assert.match((await accept(f, id)).result?.commitError ?? '', /A merge is in progress/);
  assert.equal(f.task(id).worktree.settled, undefined);
});

test('a commit that landed with the index locked is recorded, and only the index is retried', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'changed\n'));
  const lock = path.join(out(f.wt.path, 'rev-parse', '--absolute-git-dir'), 'index.lock'), retry = () => f.runtime.command({ action: 'worktree-commit', taskId: id });
  fs.writeFileSync(lock, '');
  const { result } = await accept(f, id, { openPR: true }), tip = out(f.wt.path, 'rev-parse', 'HEAD');
  assert.equal(f.task(id).worktree.commit, tip); assert.equal(out(f.root, 'show', `${tip}:README.md`), 'changed');
  assert.deepEqual(Object.keys(result), ['commitWarning']); assert.match(result.commitWarning, /committing from it would undo the work.*index\.lock/s);
  await assert.rejects(retry(), /^Error: fatal: Unable to create .*index\.lock.*$/);
  assert.equal(f.task(id).worktree.indexStale, true);
  fs.rmSync(lock); await retry();
  assert.deepEqual([out(f.wt.path, 'status', '--porcelain'), out(f.wt.path, 'rev-parse', 'HEAD'), f.task(id).worktree.settled], ['', tip, undefined]);
  await assert.rejects(retry(), /already committed/);
});

test('an index left behind is not reset over work that came after the commit', async (t) => {
  const f = await run(t), id = await reviewed(f, () => fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'changed\n'));
  const lock = path.join(out(f.wt.path, 'rev-parse', '--absolute-git-dir'), 'index.lock');
  fs.writeFileSync(lock, ''); await accept(f, id); fs.rmSync(lock);
  out(f.wt.path, 'add', '-A'); commitIn(f, 'later.txt'); fs.writeFileSync(path.join(f.wt.path, 'staged.txt'), 's'); out(f.wt.path, 'add', 'staged.txt');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /has moved since/);
  assert.equal(out(f.wt.path, 'diff', '--cached', '--name-only'), 'staged.txt');
});

for (const [state, outcome] of [['accepted', 'accept'], ['cancelled', null]]) {
  test(`removing the worktree of a run that is ${state} is refused while another run works there`, async (t) => {
    const f = await run(t), id = await reviewed(f, () => commitIn(f, 'a.txt'));
    await (outcome ? accept(f, id) : f.runtime.command({ action: 'cancel', taskId: id }));
    const second = await f.create({ title: 'Second' }), unsaved = path.join(f.wt.path, 'unsaved.txt');
    if (!outcome) fs.writeFileSync(unsaved, 'mine');
    await assert.rejects(f.runtime.command({ action: 'worktree-remove', taskId: id }), /“Second” is open in this worktree/);
    assert.equal(fs.existsSync(outcome ? f.wt.path : unsaved), true);
    await f.runtime.command({ action: 'cancel', taskId: second });
    await f.runtime.command({ action: 'worktree-remove', taskId: id });
    assert.equal(fs.existsSync(f.wt.path), false);
  });
}

// What the reviewer was sent of the change, and what the branch got: the same text of the same diff.
const sameChange = (f, id) => {
  const prompt = f.sends.find((args) => args.at(-1).includes(f.task(id).attempts.findLast((a) => a.role === 'reviewer').id)).at(-1);
  const committed = out(f.root, 'diff', '--no-ext-diff', f.wt.baseCommit, `refs/heads/${f.wt.branch}`);
  assert.ok(prompt.includes(committed || 'No changes.'), `the reviewer saw:\n${prompt.slice(prompt.indexOf('diff --git'))}\nand the branch got:\n${committed}`);
  return committed;
};

for (const flag of ['skip-worktree', 'assume-unchanged']) {
  test(`an edit the writer hides with ${flag} reaches the reviewer's diff, and is what gets committed`, async (t) => {
    const f = await run(t), id = await reviewed(f, () => { out(f.wt.path, 'update-index', `--${flag}`, 'README.md'); fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'hidden\n'); });
    assert.equal(f.task(id).state, 'needs_you', f.task(id).error); await accept(f, id);
    assert.match(sameChange(f, id), /\+hidden/);
  });
}

test('a hidden edit made after the checks, or while the reviewer reads, needs a new round', async (t) => {
  const hide = (f) => fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'hidden\n');
  const start = async (extra) => { const f = await run(t), id = await f.create(extra); await f.runtime.tick(); out(f.wt.path, 'update-index', '--skip-worktree', 'README.md'); await f.report(id, 'executor', 'completed'); return { f, id }; };
  const late = await start({ reviewer: undefined, reviewLater: { account: 'a' } });
  hide(late.f);
  await late.f.runtime.command({ action: 'assign-reviewer', taskId: late.id, reviewer: { address: 'review-1' } }); await late.f.runtime.tick();
  assert.match(late.f.task(late.id).error ?? '', /Checkout changed after checks/);
  const reading = await start();
  await reading.f.runtime.tick(); hide(reading.f); await reading.f.report(reading.id, 'reviewer', 'completed');
  assert.match(reading.f.task(reading.id).error ?? '', /checkout changed during review/);
});

const base = (f, name, text) => { fs.writeFileSync(path.join(f.root, name), text); out(f.root, 'add', '-f', name); out(f.root, '-c', 'core.autocrlf=false', 'commit', '-qm', name); out(f.wt.path, 'reset', '-q', '--hard', out(f.root, 'rev-parse', 'HEAD')); };
for (const [what, before, work, expected] of [
  ['a CRLF file committed before .gitattributes said text', (f) => base(f, 'dos.txt', 'a\r\nb\r\n'), (f) => fs.writeFileSync(path.join(f.wt.path, '.gitattributes'), '*.txt text\n'), /dos\.txt/],
  ['a file untracked and ignored, but still there', (f) => base(f, 'local.cfg', 'x\n'), (f) => { out(f.wt.path, 'rm', '-q', '--cached', 'local.cfg'); fs.writeFileSync(path.join(f.wt.path, '.gitignore'), '.env\nlocal.cfg\n'); }, /\+local\.cfg/],
  ['a rename that only changes case', () => {}, (f) => { out(f.wt.path, 'mv', 'README.md', 'readme.md'); fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a\n'); }, /a\.txt/],
  ['an ignored file added by force', () => {}, (f) => { fs.writeFileSync(path.join(f.wt.path, '.env'), 'TOKEN=x\n'); out(f.wt.path, 'add', '-f', '.env'); fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a\n'); }, /^(?![\s\S]*TOKEN)[\s\S]*a\.txt/],
  ['a sparse checkout', () => {}, (f) => { out(f.wt.path, 'sparse-checkout', 'set', '--no-cone', '/README.md'); fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'sparse\n'); }, /^(?![\s\S]*deleted file)[\s\S]*\+sparse/],
  ['a merge whose other side tracks an ignored file', () => {}, (f) => { fs.writeFileSync(path.join(f.root, '.env'), 'theirs\n'); out(f.root, 'add', '-f', '.env'); merging(f); fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a\n'); }, /a\.txt/],
]) {
  test(`${what} goes through, and the branch gets what the reviewer saw`, async (t) => {
    const f = await run(t); before(f);
    f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
    const id = await reviewed(f, () => work(f));
    assert.equal(f.task(id).state, 'needs_you', f.task(id).error);
    let { result } = await accept(f, id);
    if (result?.commitError && out(f.wt.path, 'status').includes('merg')) { out(f.wt.path, 'merge', '--abort'); ({ result } = await f.runtime.command({ action: 'worktree-commit', taskId: id })); }
    assert.equal(result?.commitError, undefined);
    assert.match(sameChange(f, id), expected);
  });
}

test('a repository the writer makes inside the worktree and stages never runs its own config, and stays out', async (t) => {
  const f = await run(t), ran = path.join(f.base, 'ran'), sub = path.join(f.wt.path, 'sub');
  const id = await reviewed(f, () => {
    fs.mkdirSync(sub); out(sub, 'init', '-q'); fs.writeFileSync(path.join(sub, '.gitattributes'), '*.txt filter=evil\n'); fs.writeFileSync(path.join(sub, 'x.txt'), 'x\n');
    out(sub, 'add', '.'); out(sub, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'one'); out(f.wt.path, '-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
    out(sub, 'config', 'core.fsmonitor', `touch ${ran}; false`); out(sub, 'config', 'filter.evil.clean', `touch ${ran}; cat`);
    fs.writeFileSync(path.join(sub, 'x.txt'), 'y\n'); fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a\n');
  });
  assert.equal(f.task(id).state, 'needs_you', f.task(id).error);
  await accept(f, id);
  assert.equal(fs.existsSync(ran), false, 'nothing of the nested repository ran');
  assert.equal(out(f.root, 'diff', '--name-only', f.wt.baseCommit, `refs/heads/${f.wt.branch}`), 'a.txt'); sameChange(f, id);
});

test('with no snapshot the review says where its diff came from, and accepting commits nothing', async (t) => {
  const f = await run(t), objects = path.join(f.root, '.git', 'objects'), mode = (m) => execFileSync('chmod', ['-R', m, objects]);
  const id = await f.create(); await f.runtime.tick();
  fs.writeFileSync(path.join(f.wt.path, 'README.md'), 'changed\n'); mode('a-w');
  try { await f.report(id, 'executor', 'completed'); await f.runtime.tick(); } finally { mode('u+w'); }
  // The snapshot works again by the time the reviewer reports, but it is not what the reviewer was shown.
  await f.report(id, 'reviewer', 'completed');
  assert.equal(f.task(id).state, 'needs_you', f.task(id).error);
  assert.match(f.sends.at(-1).at(-1), /This diff was read from the working tree, because no snapshot of it could be made: .*[Pp]ermission.* Accepting will not commit it\.[\s\S]*\+changed/);
  assert.ok(f.runtime.read().events.some((e) => e.taskId === id && e.type === 'Reviewed from the working tree'));
  const tip = out(f.wt.path, 'rev-parse', 'HEAD');
  assert.match((await accept(f, id)).result.commitError, /No snapshot of the reviewed work/);
  assert.equal(out(f.wt.path, 'rev-parse', 'HEAD'), tip);
});

// Every snapshot fails while something else sits where its temporary index goes.
const breakSnapshots = (f) => { const tmp = path.join(f.home, 'relevo-workflow', 'tmp'); fs.rmSync(tmp, { recursive: true, force: true }); fs.writeFileSync(tmp, ''); return () => fs.rmSync(tmp); };
const inState = (f, id, change) => transaction(f.home, (doc) => change(doc.tasks.find((item) => item.id === id)));

for (const when of ['the reviewer starts', 'the reviewer reports']) {
  test(`a snapshot that fails as ${when} is noted, and what the reviewer saw is still committed`, async (t) => {
    const f = await run(t), late = when === 'the reviewer starts', id = await f.create(late ? { reviewer: undefined, reviewLater: { account: 'a' } } : {});
    await f.runtime.tick(); fs.writeFileSync(path.join(f.wt.path, 'a.txt'), 'a\n');
    await f.report(id, 'executor', 'completed');
    if (late) { const mend = breakSnapshots(f); await f.runtime.command({ action: 'assign-reviewer', taskId: id, reviewer: { address: 'review-1' } }); await f.runtime.tick(); mend(); }
    else await f.runtime.tick();
    const mend = late ? () => {} : breakSnapshots(f);
    await f.report(id, 'reviewer', 'completed'); mend();
    assert.equal(f.task(id).state, 'needs_you', f.task(id).error);
    assert.ok(f.runtime.read().events.some((e) => e.taskId === id && e.type === 'Snapshot not made'));
    assert.deepEqual((await accept(f, id)).result, {});
    assert.match(sameChange(f, id), /a\.txt/);
  });
}

test('a run saved by the version before commits its unchanged checkout, as it did', async (t) => {
  const old = (task) => { for (const attempt of task.attempts) delete attempt.tree; };
  const saved = await run(t), first = await reviewed(saved, () => fs.writeFileSync(path.join(saved.wt.path, 'a.txt'), 'a'));
  inState(saved, first, (task) => { old(task); task.worktree.reviewedTree = null; delete task.worktree.reviewedHead; });
  assert.equal((await accept(saved, first)).result?.commitError, undefined);
  // The same when the update comes during the review and the snapshot fails.
  const during = await run(t), second = await during.create();
  await during.runtime.tick(); fs.writeFileSync(path.join(during.wt.path, 'a.txt'), 'a'); await during.report(second, 'executor', 'completed'); await during.runtime.tick();
  inState(during, second, old);
  const mend = breakSnapshots(during); await during.report(second, 'reviewer', 'completed'); mend();
  assert.deepEqual([during.task(second).state, during.task(second).worktree.reviewedTree, (await accept(during, second)).result?.commitError], ['needs_you', null, undefined]);
  for (const f of [saved, during]) assert.equal(out(f.root, 'diff', '--name-only', f.wt.baseCommit, `refs/heads/${f.wt.branch}`), 'a.txt');
});

test('a submodule pointer the writer commits, moved or new, is in the reviewer\'s diff', async (t) => {
  const f = await run(t), point = (dir, name, sha) => { out(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},${name}`); out(dir, 'commit', '-qm', `${name} at ${sha.slice(0, 7)}`); };
  point(f.root, 'lib', '1'.repeat(40)); out(f.wt.path, 'reset', '-q', '--hard', out(f.root, 'rev-parse', 'HEAD')); f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
  const id = await reviewed(f, () => { point(f.wt.path, 'lib', '2'.repeat(40)); point(f.wt.path, 'more', '3'.repeat(40)); });
  assert.equal(f.task(id).state, 'needs_you', f.task(id).error); await accept(f, id);
  assert.match(sameChange(f, id), /-Subproject commit 1{40}\n\+Subproject commit 2{40}[\s\S]*\+Subproject commit 3{40}/);
});

test('a long diff shows edits to existing files first, cuts a big new one, and says what was left out', async (t) => {
  const f = await run(t), write = (name, text) => fs.writeFileSync(path.join(f.wt.path, name), text), big = (word) => Array.from({ length: 4000 }, (_, i) => `${word} ${i}`).join('\n');
  base(f, 'old.txt', 'old\n'); f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
  write('aaa.json', big('fixture')); write('README.md', 'edited\n'); write('small.txt', 'small\n'); fs.rmSync(path.join(f.wt.path, 'old.txt'));
  const seen = async () => { const env = await trustedEnv(f.wt); return changeOf(f.wt.path, f.wt.baseCommit, env, await snapshotTree(f.wt.path, env, f.indexDir)); };
  const text = await seen();
  for (const line of ['+edited', '-old', '+small', '… aaa.json is cut here']) assert.ok(text.includes(`\n${line}\n`), line);
  assert.ok(text.indexOf('+edited') < text.indexOf('+fixture 0'));
  assert.match(text, /\nM README\.md\nD old\.txt\nA \(cut\) aaa\.json\nA small\.txt$/); assert.ok(text.length < 10000);
  write('README.md', big('edit'));
  assert.match(await seen(), /… README\.md is cut here[\s\S]*\nM \(cut\) README\.md\nD \(not shown\) old\.txt\nA \(not shown\) aaa\.json/);
});

test('a change with very many files lists every edit before the new files, and says when something is missing', async (t) => {
  const f = await run(t), write = (name, text) => fs.writeFileSync(path.join(f.wt.path, name), text), edits = Array.from({ length: 260 }, (_, i) => `z${i}.txt`);
  for (const name of edits) fs.writeFileSync(path.join(f.root, name), 'old\n');
  out(f.root, 'add', '.'); out(f.root, 'commit', '-qm', 'base'); out(f.wt.path, 'reset', '-q', '--hard', out(f.root, 'rev-parse', 'HEAD')); f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
  for (const name of edits) write(name, `${name} edited\n`);
  for (let i = 0; i < 500; i++) write(`a${i}-${'n'.repeat(120)}`, 'new\n');
  const env = await trustedEnv(f.wt), tree = await snapshotTree(f.wt.path, env, f.indexDir);
  const seen = (broken = () => null) => changeOf(f.wt.path, f.wt.baseCommit, env, tree, async (argv, options) => broken(argv) ?? runProcess(argv, options));
  const text = await seen(), list = text.slice(text.indexOf('(A added')).split('\n').slice(1);
  assert.deepEqual(list.slice(0, 260).map((line) => line.split(' ').at(-1)).sort(), [...edits].sort());
  assert.ok(list.slice(260).every((line) => line.startsWith('A ')));
  assert.match(text, /^INCOMPLETE: [^\n]* 300 more new files are not listed\./); assert.doesNotMatch(text, /All changed files/);

  const names = (argv) => argv.includes('--name-status');
  assert.match(await seen((argv) => names(argv) ? { code: 128, stdout: '', stderr: 'fatal: broken' } : null), /^INCOMPLETE: [^\n]*could not be read \(fatal: broken\)[\s\S]*\+new/);
  assert.match(await seen((argv) => names(argv) ? { code: 124, stdout: 'M\0z1.txt\0R100\0z2.txt\0z', stderr: '', truncated: true } : null), /^INCOMPLETE: [^\n]*stopped before its end[\s\S]*Some of the changed files[^\n]*\nM z1\.txt/);
  const unread = await seen((argv) => argv.at(-1) === ':(top,literal)z10.txt' ? { code: 128, stdout: '', stderr: 'fatal: broken' } : null);
  assert.match(unread, /^INCOMPLETE: [^\n]*1 files could not be read/); assert.match(unread, /\nM \(could not be read\) z10\.txt\n/);
  const many = Array.from({ length: 6000 }, (_, i) => `M\0dir/file-${i}.txt\0`).join('');
  const huge = await seen((argv) => names(argv) ? { code: 0, stdout: many, stderr: '' } : null);
  assert.match(huge, /^INCOMPLETE: [^\n]*\d+ more modified, deleted or renamed files are not listed/); assert.ok(Buffer.byteLength(huge) <= 76000);
  // Three bytes a character: what counts is what goes into the argument.
  const wide = Array.from({ length: 2000 }, (_, i) => `M\0${'字'.repeat(40)}${i}\0`).join('');
  const bytes = await seen((argv) => names(argv) ? { code: 0, stdout: wide, stderr: '' } : null);
  assert.match(bytes, /^INCOMPLETE: [^\n]*\d+ more modified/); assert.ok(Buffer.byteLength(bytes) <= 76000, `${Buffer.byteLength(bytes)} bytes`);
  const split = await runProcess([process.execPath, '-e', "process.stdout.write('a' + '字'.repeat(100000))"], { limit: 1e6 });
  assert.equal(split.stdout, `a${'字'.repeat(100000)}`);
});

test('a file name never passes for another line of the list', async (t) => {
  const f = await run(t), write = (name, text) => fs.writeFileSync(path.join(f.wt.path, name), text), big = 'x\n'.repeat(30000);
  const evil = 'evil.js\nM safe.js', moved = 'a -> b.js';
  base(f, evil, 'old\n'); base(f, 'was.js', Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')); f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
  write('README.md', 'edited\n'); write(evil, big); fs.renameSync(path.join(f.wt.path, 'was.js'), path.join(f.wt.path, moved)); write('(not shown) \u2028.js', 'new\n');
  const env = await trustedEnv(f.wt), text = await changeOf(f.wt.path, f.wt.baseCommit, env, await snapshotTree(f.wt.path, env, f.indexDir));
  assert.doesNotMatch(text, /^M safe\.js/m);
  assert.ok(text.includes('\n… "evil.js\\nM safe.js" is cut here\n'));
  const list = text.slice(text.indexOf('(A added')).split('\n').slice(1);
  assert.deepEqual(list.sort(), ['A (not shown) "(not shown) \\u2028.js"', 'M (cut) "evil.js\\nM safe.js"', 'M README.md', 'R was.js -> "a -> b.js"'].sort());
});

test('a short change never counts as whole when git hides a file or a repository is left out', async (t) => {
  const f = await run(t), write = (name, text) => fs.writeFileSync(path.join(f.wt.path, name), text), env = await trustedEnv(f.wt);
  const seen = async (snapshot = true) => changeOf(f.wt.path, f.wt.baseCommit, env, snapshot ? await snapshotTree(f.wt.path, env, f.indexDir) : null);
  base(f, 'code.js', 'old\n'); f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
  write('README.md', '+edited\nBinary files a and b differ\n'); write('long.txt', 'long line\n'.repeat(1000));
  assert.doesNotMatch(await seen(), /INCOMPLETE/);

  write('.gitattributes', 'code.js -diff\n'); write('code.js', 'evil()\n'); write('nul.js', 'evil()\0\n');
  // The sandbox reads the diff with attributes off, so `-diff` hides nothing; plain git (CI's Linux) honours it.
  const plain = !fs.existsSync('/usr/bin/sandbox-exec'), text = await seen();
  assert.match(text, new RegExp(`^INCOMPLETE: [^\\n]*the content of ${plain ? 2 : 1} files is not shown\\.`));
  assert.match(text, new RegExp(`\\nAll changed files [^\\n]*\\nM README\\.md\\nM ${plain ? '\\(content not shown\\) ' : ''}code\\.js\\nA \\.gitattributes\\nA long\\.txt\\nA \\(content not shown\\) nul\\.js$`));
  assert.equal(text.match(/\+long line/g).length, 1000, 'what fits is not cut');
  assert.match(await seen(false), plain ? /^INCOMPLETE: [^\n]*the content of 1 files is not shown/ : /\+evil\(\)[^]*New files, not in the diff:\n\.gitattributes\nlong\.txt\nnul\.js$/);

  fs.rmSync(path.join(f.wt.path, 'nul.js')); out(f.wt.path, 'checkout', '-q', 'code.js'); fs.rmSync(path.join(f.wt.path, '.gitattributes'));
  fs.mkdirSync(path.join(f.wt.path, 'deep/inner'), { recursive: true }); out(path.join(f.wt.path, 'deep/inner'), 'init', '-q');
  for (const snapshot of [true, false]) assert.match(await seen(snapshot), /^INCOMPLETE: [^\n]*neither the change nor the commit: deep\/inner/);

  fs.rmSync(path.join(f.wt.path, 'deep'), { recursive: true });
  base(f, 'logo.png', 'a\0b'); fs.mkdirSync(path.join(f.root, 'odd and /dev'), { recursive: true }); base(f, 'odd and /dev/null', 'a\0b'); f.wt.baseCommit = out(f.wt.path, 'rev-parse', 'HEAD');
  fs.rmSync(path.join(f.wt.path, 'logo.png'));
  for (const snapshot of [true, false]) assert.doesNotMatch(await seen(snapshot), /INCOMPLETE/, 'a deleted file has nothing to hide');
  write('odd and /dev/null', 'evil\0');
  for (const snapshot of [true, false]) assert.match(await seen(snapshot), /^INCOMPLETE: [^\n]*the content of 1 files is not shown/, 'a name like the line of a deletion');
  out(f.wt.path, 'checkout', '-q', '.'); fs.mkdirSync(path.join(f.wt.path, 'deep/inner'), { recursive: true }); out(path.join(f.wt.path, 'deep/inner'), 'init', '-q');

  write('big.txt', 'x\n'.repeat(60000)); write('nul.js', 'evil()\0\n');
  assert.match(await seen(), /^INCOMPLETE: [^\n]*the content of 1 files is not shown; these repositories[\s\S]*\nA \(cut\) big\.txt\n[\s\S]*A \(content not shown\) nul\.js$/);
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

test("an in-place run's reviewer never reads the change through a `.git` the checkout points elsewhere", async (t) => {
  let plant = () => {}, armed = false;
  // The `.git` is swapped once the reviewer's checkout is fingerprinted, before its diff is read.
  const fingerprintImpl = async (...args) => { const print = await fingerprint(...args); if (armed) plant(); return print; };
  const f = await run(t, { fingerprintImpl, onGet: (address) => { armed = address === 'review-2'; } }), ip = path.join(f.base, 'in-place'), fake = path.join(f.base, 'fake');
  execFileSync('git', ['clone', '-q', f.root, ip]); execFileSync('git', ['clone', '-q', f.root, fake]);
  for (const dir of [ip, fake]) { out(dir, 'config', 'user.email', 't@example.invalid'); out(dir, 'config', 'user.name', 'T'); }
  f.cwds.set('exec-2', ip); f.cwds.set('review-2', ip);
  const id = await f.create({ root: ip, worktree: undefined, executor: { address: 'exec-2' }, reviewer: { address: 'review-2' } });
  await f.runtime.tick();
  fs.writeFileSync(path.join(ip, 'README.md'), 'hidden\n');
  // A repository whose HEAD already has the edit, so the checkout reads as unchanged.
  fs.writeFileSync(path.join(fake, 'README.md'), 'hidden\n'); out(fake, 'commit', '-qam', 'same');
  plant = () => {
    if (fs.lstatSync(path.join(ip, '.git')).isFile()) return;
    fs.renameSync(path.join(ip, '.git'), path.join(f.base, 'in-place.git')); fs.writeFileSync(path.join(ip, '.git'), `gitdir: ${path.join(fake, '.git')}\n`);
    assert.equal(out(ip, 'status', '--porcelain'), '', 'git in the checkout sees no change');
  };
  await f.report(id, 'executor', 'completed');
  for (let i = 0; i < 3 && !f.task(id).attempts.some((a) => a.role === 'reviewer'); i++) await f.runtime.tick();
  const reviewer = f.task(id).attempts.find((a) => a.role === 'reviewer');
  const prompt = reviewer && f.sends.find((args) => args.at(-1).includes(reviewer.id))?.at(-1);
  assert.doesNotMatch(prompt ?? '', /No changes/, 'the reviewer is told nothing changed');
  assert.match(prompt ?? JSON.stringify(f.task(id)), /^\+hidden$|doesn't support this checkout's git layout/m);
});

test("an in-place run's reviewer reads its change", async (t) => {
  const f = await run(t), ip = path.join(f.base, 'in-place');
  execFileSync('git', ['clone', '-q', f.root, ip]);
  f.cwds.set('exec-2', ip); f.cwds.set('review-2', ip);
  const id = await f.create({ root: ip, worktree: undefined, executor: { address: 'exec-2' }, reviewer: { address: 'review-2' } });
  await f.runtime.tick();
  fs.writeFileSync(path.join(ip, 'README.md'), 'shown\n');
  await f.report(id, 'executor', 'completed'); await f.report(id, 'reviewer', 'completed');
  const prompt = f.sends.find((args) => args.at(-1).includes(f.task(id).attempts.findLast((a) => a.role === 'reviewer').id)).at(-1);
  assert.match(prompt, /^\+shown$/m);
});

test('what the repository already holds that git would flag never stops a snapshot', async (t) => {
  const { wt, indexDir } = await repo(t);
  fs.writeFileSync(path.join(wt.path, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x\n\tupdate = !make\n');
  out(wt.path, 'add', '.gitmodules'); out(wt.path, 'commit', '-qm', 'modules');
  fs.writeFileSync(path.join(wt.path, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(wt.path, '.gitattributes'), `*.md ${'a'.repeat(2100)}\n`);
  const tree = await snapshotTree(wt.path, await trustedEnv(wt), indexDir);
  assert.equal(out(wt.path, 'cat-file', 'blob', `${tree}:README.md`), 'changed');
});

test("a repack while nothing refers to a snapshot's tree yet keeps its objects", async (t) => {
  const { root, wt, indexDir } = await repo(t);
  fs.writeFileSync(path.join(wt.path, 'new.md'), 'new\n');
  const tree = await snapshotTree(wt.path, await trustedEnv(wt), indexDir);
  out(root, 'repack', '-adq');
  assert.deepEqual(out(root, 'rev-list', '--objects', '--missing=print', tree).split('\n').filter((line) => line.startsWith('?')), []);
});

test("a snapshot clears the stores a crashed one left, and only Relevo's own folders an hour old", async (t) => {
  const { base, wt, indexDir } = await repo(t);
  const id = () => `objects-${randomUUID()}`, old = (Date.now() - 2 * 3600000) / 1000, outside = path.join(base, 'outside');
  const stale = path.join(indexDir, id()), fresh = path.join(indexDir, id()), link = path.join(indexDir, id()), other = path.join(indexDir, 'objects-mine');
  for (const dir of [stale, fresh, other, outside]) fs.mkdirSync(path.join(dir, 'info'), { recursive: true });
  fs.symlinkSync(outside, link);
  for (const dir of [stale, other, outside]) fs.utimesSync(dir, old, old);
  fs.lutimesSync(link, old, old);
  await snapshotTree(wt.path, await trustedEnv(wt), indexDir);
  assert.deepEqual([stale, fresh, link, other, outside].map((p) => fs.existsSync(p)), [false, true, true, true, true]);
  assert.ok(fs.existsSync(path.join(outside, 'info')));
});
