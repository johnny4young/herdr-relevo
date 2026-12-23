// A run on a worktree the person already works in, end to end on real git: what it refuses, and what it must never
// lose, overwrite or publish.
import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRuntime } from '../runtime/coordinator.mjs';
import { transaction } from '../runtime/store.mjs';
import { adoptWorktree, commitReviewedTree, snapshotTree } from '../runtime/worktree.mjs';

const mac = fs.existsSync('/usr/bin/sandbox-exec') ? {} : { skip: "needs macOS's sandbox-exec" };

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

async function setup(t, options = {}, adopted = true) {
  const branch = adopted ? 'feat/x' : 'run/x';
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-adopt-'))), root = path.join(base, 'app'), home = path.join(base, 'home'), wt = path.join(base, 'ext');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(root); fs.mkdirSync(home);
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 't@example.invalid'); git(root, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(root, '.gitignore'), '*.secret\n'); fs.writeFileSync(path.join(root, 'app.conf'), 'shared\n'); fs.writeFileSync(path.join(root, 'README.md'), 'one\n');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'init');
  git(root, 'worktree', 'add', '-q', '-b', branch, wt);
  fs.writeFileSync(path.join(home, 'relevo-goals.json'), JSON.stringify({ goals: [{ id: 'g1', state: 'open' }] }));
  const sends = [];
  const runCommand = async ([, ...args]) => {
    if (args[0] === 'get') return { code: 0, stdout: JSON.stringify({ state: 'live', status: { state: 'idle' }, cwd: wt, turn: 1 }) };
    if (args[0] === 'send') sends.push(args.at(-1));
    return { code: 0, stdout: '', stderr: '' };
  };
  const runtime = createRuntime({ home, runCommand, ...(typeof options === 'function' ? options({ root }) : options) });
  const write = (name, words) => fs.writeFileSync(path.join(wt, name), words);
  const adopt = async () => (await runtime.command({ action: 'adopt-worktree', path: wt, base: root })).result;
  const task = (id) => runtime.read().tasks.find((item) => item.id === id);
  const create = async (title = 'Finish x') => {
    const { baseBranch, baseCommit } = adopted ? await adopt() : { baseBranch: 'main', baseCommit: git(root, 'rev-parse', 'main') };
    return (await runtime.command({ action: 'create', start: true, task: { goalId: 'g1', title, criteria: 'Works', root: wt, checks: [],
      executor: { address: 'w1' }, reviewer: { address: 'r1' }, worktree: { branch, base: root, baseBranch, baseCommit, ...(adopted ? { adopted } : {}) } } })).result.taskId;
  };
  const report = async (id, role, status = 'completed') => {
    for (let i = 0; i < 5 && !(task(id).attempts.at(-1)?.role === role && task(id).attempts.at(-1).state === 'running'); i++) await runtime.tick();
    const attempt = task(id).attempts.at(-1);
    assert.equal(attempt.role, role);
    const token = sends.find((words) => words.includes(attempt.id)).match(/"token":"([^"]+)"/)[1];
    fs.writeFileSync(path.join(home, 'relevo-workflow', 'reports', `${attempt.id}.json`), JSON.stringify({ attemptId: attempt.id, token, status, summary: 'Done' }));
    for (let i = 0; i < 5 && task(id).attempts.find((a) => a.id === attempt.id).state === 'running'; i++) await runtime.tick();
  };
  // `work` is what the writer does before it reports.
  const reviewed = async (work = () => {}) => {
    const id = await create();
    await runtime.tick(); work();
    await report(id, 'executor'); await report(id, 'reviewer');
    return id;
  };
  const accept = (id, extra = {}) => runtime.command({ action: 'decide', taskId: id, outcome: 'accept', revision: task(id).revision, ...extra });
  return { base, root, home, wt, branch, sent: () => sends.at(-1), runtime, write, adopt, create, task, report, reviewed, accept, git: (...args) => git(wt, ...args) };
}

// An origin with main published, and a `gh` that logs its calls and lists `open` as the branch's pull requests.
function publish(t, f, open = []) {
  const origin = path.join(f.base, 'origin.git'), bin = path.join(f.base, 'bin'), log = path.join(f.base, 'gh.log'), was = process.env.PATH;
  git(f.base, 'init', '-q', '--bare', origin); git(f.root, 'remote', 'add', 'origin', origin); git(f.root, 'push', '-q', 'origin', 'main');
  fs.mkdirSync(bin); fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$1 $2" >> '${log}'\nif [ "$2" = list ]; then echo '${JSON.stringify(open)}'; else echo https://github.com/me/app/pull/9; fi\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${was}`; t.after(() => { process.env.PATH = was; });
  return { origin, ghCalls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

test('work that came after a run ended is never undone by committing the old reviewed tree', async (t) => {
  const f = await setup(t);
  // The writer commits by itself, so the acceptance has nothing to commit and the run is done.
  const id = await f.reviewed(() => { f.write('a.txt', 'a\n'); f.git('add', '.'); f.git('commit', '-qm', 'a'); });
  await f.accept(id);
  assert.deepEqual([f.task(id).worktree.commit, f.task(id).worktree.settled], [undefined, true]);
  f.write('later.txt', 'later\n'); f.git('add', '.'); f.git('commit', '-qm', 'later');
  const tip = f.git('rev-parse', 'HEAD');
  f.write('wip.txt', 'wip\n');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /nothing left to commit/);
  assert.equal(f.git('rev-parse', 'HEAD'), tip);
});

test('a commit that did not land is refused once the branch moved on, or while another run has the worktree', async (t) => {
  const f = await setup(t);
  const id = await f.reviewed(() => f.write('a.txt', 'a\n'));
  // What an interrupted acceptance leaves: accepted, with no commit recorded.
  transaction(f.home, (doc) => { const task = doc.tasks.find((item) => item.id === id); task.state = 'accepted';
    task.decisions.push({ id: 'd1', outcome: 'accept', text: '', revision: task.revision, at: new Date().toISOString() }); });
  assert.equal((await f.runtime.command({ action: 'archive', olderThanDays: 0, goalId: 'g1' })).result.archived, 0, 'the run that can still commit it stays');
  const second = await f.create('Second');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /“Second” is open in this worktree/);
  await f.runtime.command({ action: 'cancel', taskId: second });
  f.git('add', '.'); f.git('commit', '-qm', 'mine'); f.write('b.txt', 'b\n'); f.git('add', '.'); f.git('commit', '-qm', 'more');
  const tip = f.git('rev-parse', 'HEAD');
  await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /commits made after the review/);
  assert.equal(f.git('rev-parse', 'HEAD'), tip);
  assert.equal((await f.runtime.command({ action: 'archive', olderThanDays: 0, goalId: 'g1' })).result.archived, 2, 'with nothing left to commit, it can go');
});

// Accepting says the same of a worktree the run made and of one the person did.
for (const adopted of [true, false]) {
  const kind = adopted ? 'an adopted' : 'a run';
  test(`${kind} worktree: a merge in progress keeps its other parent, and aborting it lets the accepted work land`, async (t) => {
    const f = await setup(t, {}, adopted), id = await f.reviewed(() => f.write('a.txt', 'a\n'));
    git(f.root, 'commit', '-q', '--allow-empty', '-m', 'theirs');
    const theirs = git(f.root, 'rev-parse', 'main'), tip = f.git('rev-parse', 'HEAD'), merge = f.git('rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
    fs.writeFileSync(merge, `${theirs}\n`);
    const { result } = await f.accept(id);
    assert.equal(result.commitError, 'A merge is in progress in this worktree. Abort it (git merge --abort) and what you accepted can still be committed; finish it and the result needs a new review');
    assert.deepEqual([f.git('rev-parse', 'HEAD'), f.git('rev-parse', 'MERGE_HEAD')], [tip, theirs]);
    fs.rmSync(merge);
    await f.runtime.command({ action: 'worktree-commit', taskId: id });
    assert.equal(f.git('show', '--name-only', '--format=%P', 'HEAD'), `${tip}\n\na.txt`);
  });

  test(`${kind} worktree: with nothing to commit the run is done, and the draft pull request still opens`, async (t) => {
    const hooks = [], f = await setup(t, ({ root }) => ({ repoRuns: { [root]: { acceptCommand: 'echo' } }, acceptCommandImpl: async (task) => { hooks.push(task.id); return { state: 'ok', code: 0 }; } }), adopted);
    const { origin, ghCalls } = publish(t, f);
    const id = await f.reviewed(() => { f.write('a.txt', 'a\n'); f.git('add', '.'); f.git('commit', '-qm', 'a'); });
    const { result } = await f.accept(id, { openPR: true }), { commit, settled } = f.task(id).worktree;
    assert.deepEqual([result, commit, settled, hooks], [{ pr: 'https://github.com/me/app/pull/9' }, undefined, true, [id]]);
    assert.deepEqual(ghCalls(), adopted ? ['pr list', 'pr create'] : ['pr create']);
    assert.equal(git(origin, 'rev-parse', f.branch), f.git('rev-parse', 'HEAD'));
    await assert.rejects(f.runtime.command({ action: 'worktree-commit', taskId: id }), /nothing left to commit/);
  });
}

for (const [name, work, why] of [
  ['a local change hidden with skip-worktree', (f) => { f.git('update-index', '--skip-worktree', 'app.conf'); f.write('app.conf', 'password\n'); }, /“app\.conf” has changes you told git to skip/],
  ['a local change hidden with assume-unchanged', (f) => { f.git('update-index', '--assume-unchanged', 'app.conf'); f.write('app.conf', 'password\n'); }, /“app\.conf” has changes you told git to skip/],
  ['an ignored file added by force', (f) => { f.write('a.secret', 's\n'); f.git('add', '-f', 'a.secret'); }, /“a\.secret” is ignored by git and was added by force/],
  ['a submodule staged at another commit', (f) => { const link = () => f.git('update-index', '--add', '--cacheinfo', `160000,${f.git('rev-parse', 'HEAD')},lib`); link(); f.git('commit', '-qm', 'lib'); link(); }, /submodule change.*“lib”/],
  ['a staged submodule removal', (f) => { f.git('update-index', '--add', '--cacheinfo', `160000,${f.git('rev-parse', 'HEAD')},lib`); f.git('commit', '-qm', 'lib'); f.git('rm', '-q', '--cached', 'lib'); }, /submodule change.*“lib”/],
  ['a new staged submodule', (f) => f.git('update-index', '--add', '--cacheinfo', `160000,${f.git('rev-parse', 'HEAD')},lib`), /submodule change.*“lib”/],
  ['a file that is staged one way and reads another', (f) => { f.write('README.md', 'staged\n'); f.git('add', '.'); f.write('README.md', 'on disk\n'); }, /staged for “README\.md” differs/],
  ['a file git stopped tracking that is still there', (f) => f.git('rm', '-q', '--cached', 'README.md'), /staged for “README\.md” differs/],
  ['an untracked link, which no run can read', (f) => fs.symlinkSync('README.md', path.join(f.wt, 'link')), /Expected regular file/],
]) {
  test(`adopting refuses ${name}, and leaves the index as it was`, async (t) => {
    const f = await setup(t); work(f);
    const before = [f.git('ls-files', '-v', '--stage'), f.git('status', '--porcelain')];
    await assert.rejects(f.adopt(), why);
    assert.deepEqual([f.git('ls-files', '-v', '--stage'), f.git('status', '--porcelain')], before);
  });
}

test('staged work that is also on disk, and a sparse checkout, can be adopted', async (t) => {
  const f = await setup(t);
  f.git('sparse-checkout', 'set', '--no-cone', '/README.md', '/new.txt');
  f.write('new.txt', 'new\n'); f.git('add', 'new.txt'); f.write('README.md', 'two\n');
  assert.equal((await f.adopt()).branch, 'feat/x');
});

test('an edit made during the run to a file git was told to skip is shown to the reviewer and committed as reviewed', async (t) => {
  const f = await setup(t), id = await f.create();
  f.git('update-index', '--skip-worktree', 'app.conf');
  await f.runtime.tick(); f.write('app.conf', 'changed\n');
  await f.report(id, 'executor'); await f.report(id, 'reviewer');
  assert.match(f.sent(), /-shared\n\+changed/);
  await f.accept(id);
  assert.equal(f.git('show', 'HEAD:app.conf'), 'changed');
});

test('the uncommitted work a run starts from is kept until the run is archived, whatever the writer does', async (t) => {
  const f = await setup(t); f.write('wip.txt', 'mine\n'); f.write('README.md', 'edited\n');
  const id = await f.create(), ref = `refs/relevo/attempts/${id}/0`;
  fs.rmSync(path.join(f.wt, 'wip.txt')); f.git('checkout', '-q', '--', 'README.md');
  assert.deepEqual([git(f.root, 'show', `${ref}:wip.txt`), git(f.root, 'show', `${ref}:README.md`)], ['mine', 'edited']);
  await f.runtime.command({ action: 'cancel', taskId: id });
  assert.equal(git(f.root, 'show', `${ref}:wip.txt`), 'mine');
  await f.runtime.command({ action: 'archive', olderThanDays: 0, goalId: 'g1' });
  assert.throws(() => git(f.root, 'rev-parse', '--verify', ref));
});

test('a worktree whose cancelled run still has an attempt there waits for it to be reconciled', async (t) => {
  const f = await setup(t), id = await f.create();
  await f.runtime.tick();
  await f.runtime.command({ action: 'cancel', taskId: id });
  await assert.rejects(f.adopt(), /Reconcile “Finish x” first/);
  await f.runtime.command({ action: 'reconcile', taskId: id, attemptId: f.task(id).attempts[0].id, confirmStopped: true });
  assert.equal((await f.adopt()).branch, 'feat/x');
});

test('the default branch is what origin says, never what the repository has checked out', async (t) => {
  const f = await setup(t);
  git(f.root, 'checkout', '-q', '-b', 'feat/other'); publish(t, f);
  git(f.root, 'branch', '-D', 'main');
  assert.equal((await f.adopt()).baseBranch, 'main', 'from origin/main, with no origin/HEAD');
  git(f.root, 'push', '-q', 'origin', 'feat/other'); git(f.root, 'update-ref', '-d', 'refs/remotes/origin/main');
  await assert.rejects(f.adopt(), /git remote set-head origin --auto/);
});

test('a branch with no common commit, or one that reads as a default branch, is refused', async (t) => {
  const f = await setup(t);
  f.git('checkout', '-q', '-b', 'develop');
  await assert.rejects(f.adopt(), /“develop” is a default branch/);
  f.git('checkout', '-q', '--orphan', 'feat/new'); f.git('commit', '-qm', 'new root');
  await assert.rejects(f.adopt(), /shares no commit with main/);
});

test('a branch with an open pull request gets no push until the person asks for it', async (t) => {
  const f = await setup(t), url = 'https://github.com/me/app/pull/7', { origin, ghCalls } = publish(t, f, [{ url, headRepositoryOwner: { login: 'me' } }]);
  f.git('push', '-q', 'origin', 'feat/x');
  const published = git(origin, 'rev-parse', 'feat/x'), id = await f.reviewed(() => f.write('a.txt', 'a\n'));
  const { result } = await f.accept(id, { openPR: true });
  assert.deepEqual(result, { prHead: 'feat/x' });
  assert.deepEqual([f.task(id).worktree.pr, f.task(id).worktree.prHead], [url, 'feat/x']);
  assert.deepEqual([git(origin, 'rev-parse', 'feat/x'), ghCalls()], [published, ['pr list']]);
  await f.runtime.command({ action: 'worktree-push', taskId: id });
  assert.equal(git(origin, 'rev-parse', 'feat/x'), f.git('rev-parse', 'HEAD'));
});

test('one acceptance also pushes a fix to its pull request; a push that is refused is kept in the task until one lands', async (t) => {
  const f = await setup(t), { origin } = publish(t, f);
  f.git('push', '-q', 'origin', 'feat/x');
  const fixes = (id) => transaction(f.home, (doc) => { doc.tasks.find((x) => x.id === id).worktree.prHead = 'feat/x'; });
  const at = () => git(origin, 'rev-parse', 'feat/x');
  const id = await f.reviewed(() => f.write('a.txt', 'a\n')); fixes(id);
  // Someone pushed to the pull request while it was reviewed.
  const other = git(f.root, 'commit-tree', '-p', 'feat/x', '-m', 'theirs', 'feat/x^{tree}');
  git(f.root, 'push', '-q', 'origin', `${other}:refs/heads/feat/x`);
  const { result, doc } = await f.accept(id, { push: true });
  assert.match(result.pushError, /feat\/x moved on GitHub/);
  const task = doc.tasks.find((x) => x.id === id);
  assert.deepEqual([task.state, task.worktree.pushError, task.worktree.pushed, at()], ['accepted', result.pushError, undefined, other]);
  assert.ok(doc.events.some((e) => e.type === 'Not pushed to the pull request'));

  git(origin, 'update-ref', 'refs/heads/feat/x', f.git('rev-parse', 'HEAD~1'));
  await f.runtime.command({ action: 'worktree-push', taskId: id });
  const head = f.git('rev-parse', 'HEAD');
  assert.deepEqual([f.task(id).worktree.pushed, f.task(id).worktree.pushError, at()], [head, undefined, head]);
});

test('an acceptance that did not commit pushes nothing, and one that pushes says so', async (t) => {
  for (const commits of [false, true]) {
    const f = await setup(t), { origin } = publish(t, f);
    f.git('push', '-q', 'origin', 'feat/x');
    const id = await f.reviewed(() => f.write('a.txt', 'a\n')), was = git(origin, 'rev-parse', 'feat/x');
    transaction(f.home, (doc) => { doc.tasks.find((x) => x.id === id).worktree.prHead = 'feat/x'; });
    // Another git holds the branch, so the acceptance is saved without its commit.
    if (!commits) fs.writeFileSync(path.join(f.root, '.git/refs/heads/feat/x.lock'), '');
    const { result } = await f.accept(id, { push: true });
    assert.equal(f.task(id).state, 'accepted');
    const now = git(origin, 'rev-parse', 'feat/x');
    if (commits) assert.deepEqual([result.pushed, now], [f.git('rev-parse', 'HEAD'), f.git('rev-parse', 'HEAD')]);
    else assert.deepEqual([Boolean(result.commitError), result.pushed, result.pushError, f.task(id).worktree.pushError, now], [true, undefined, undefined, undefined, was]);
  }
});

test("a branch's own upstream is never changed, and one that pushes elsewhere is not published", async (t) => {
  const f = await setup(t), { origin, ghCalls } = publish(t, f);
  f.git('branch', '-q', '--set-upstream-to', 'origin/main');
  const id = await f.reviewed(() => f.write('a.txt', 'a\n'));
  git(f.root, 'config', 'branch.feat/x.pushRemote', 'fork');
  const { result } = await f.accept(id, { openPR: true });
  assert.match(result.prError, /set to push somewhere other than origin\/feat\/x/);
  assert.deepEqual(ghCalls(), []); assert.equal(git(origin, 'for-each-ref', 'refs/heads/feat'), '');
  git(f.root, 'config', '--unset', 'branch.feat/x.pushRemote');
  await f.runtime.command({ action: 'worktree-pr', taskId: id });
  assert.equal(git(origin, 'rev-parse', 'feat/x'), f.git('rev-parse', 'HEAD'));
  assert.equal(f.git('rev-parse', '--abbrev-ref', 'feat/x@{upstream}'), 'origin/main');
});

test('a changed file whose filter the sandbox leaves off is refused before the run, and adopts once committed', mac, async (t) => {
  const f = await setup(t);
  git(f.root, 'config', 'filter.x.clean', 'cat');
  f.write('.gitattributes', '*.txt filter=x\n'); f.git('add', '.gitattributes'); f.git('commit', '-qm', 'attributes');
  f.write('a.txt', 'a\n');
  await assert.rejects(f.adopt(), /a\.txt looks changed, and Relevo can't check or take it as the "x" filter would.*commit or undo it yourself before adopting this worktree/);
  f.git('add', 'a.txt'); f.git('commit', '-qm', 'a');
  assert.equal((await f.adopt()).branch, 'feat/x');
});

const scratch = (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-adopt-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
};
const identity = (dir) => { git(dir, 'config', 'user.email', 't@example.invalid'); git(dir, 'config', 'user.name', 'T'); };
const REFUSED_LAYOUT = /git folder is named \.git and its main checkout is the folder holding it/;

test('a bare repository cloned into proj/.git adopts with proj as its repository, and accepting commits to the branch', async (t) => {
  const base = scratch(t), src = path.join(base, 'src'), proj = path.join(base, 'proj'), wt = path.join(proj, 'feat'), home = path.join(base, 'home');
  fs.mkdirSync(src); fs.mkdirSync(proj); fs.mkdirSync(home);
  git(src, 'init', '-q', '-b', 'main'); identity(src); fs.writeFileSync(path.join(src, 'a.txt'), 'a\n'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'init');
  execFileSync('git', ['clone', '-q', '--bare', src, path.join(proj, '.git')]); identity(path.join(proj, '.git'));
  git(path.join(proj, '.git'), 'worktree', 'add', '-q', '-b', 'feat/x', wt);
  fs.writeFileSync(path.join(home, 'relevo-goals.json'), JSON.stringify({ goals: [{ id: 'g1', state: 'open' }] }));
  const runtime = createRuntime({ home, runCommand: async () => ({ code: 0, stdout: '', stderr: '' }) });
  const adopted = (await runtime.command({ action: 'adopt-worktree', path: wt, base: proj })).result;
  assert.deepEqual([adopted.base, adopted.branch, adopted.baseBranch], [proj, 'feat/x', 'main']);
  fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n');
  const sha = await commitReviewedTree(adopted, await snapshotTree(wt), 'feat: b', '');
  assert.equal(git(wt, 'rev-parse', 'feat/x'), sha);
  assert.equal(git(wt, 'show', '--name-only', '--format=', 'HEAD'), 'b.txt');
});

test('a git folder kept apart is refused unless git itself takes the folder around it for the main checkout', async (t) => {
  const base = scratch(t), app = path.join(base, 'app'), store = path.join(base, 'store');
  const make = (gitDir, wt) => {
    execFileSync('git', ['init', '-q', '-b', 'main', '--separate-git-dir', gitDir, app]); identity(app);
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init'); git(app, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
  };
  make(path.join(base, 'app.git'), path.join(base, 'ext'));
  await assert.rejects(adoptWorktree({ path: path.join(base, 'ext') }), REFUSED_LAYOUT);
  fs.rmSync(app, { recursive: true, force: true }); fs.mkdirSync(store);
  // Named .git, it records nothing of the checkout: git lists store as the main one, and so does Relevo.
  make(path.join(store, '.git'), path.join(base, 'ext2'));
  assert.equal((await adoptWorktree({ path: path.join(base, 'ext2') })).base, store);
  await assert.rejects(adoptWorktree({ path: path.join(base, 'ext2'), base: app }), /does not belong/);
  git(path.join(store, '.git'), 'config', 'core.worktree', app);
  await assert.rejects(adoptWorktree({ path: path.join(base, 'ext2') }), REFUSED_LAYOUT);
});

for (const end of ['resume', 'cancel']) {
  test(`a stopped run keeps its adopted worktree until ${end}: another run there waits and names it`, async (t) => {
    let hold = true;
    const checksImpl = (_root, _checks, { signal }) => (hold ? new Promise((resolve) => { signal.addEventListener('abort', () => resolve([]), { once: true }); }) : []);
    const f = await setup(t, { checksImpl }), id = await f.create('First');
    await f.runtime.tick(); f.write('a.txt', 'a\n');
    await f.report(id, 'executor');
    await f.runtime.command({ action: 'stop' });
    assert.equal(f.task(id).attempts.at(-1).checksRun, 'stopped');
    hold = false;

    await assert.rejects(f.adopt(), /already belongs to “First”/);
    const { result } = await f.runtime.command({ action: 'create', start: true, task: { goalId: 'g1', title: 'Second', criteria: 'Works', root: f.wt, checks: [], executor: { address: 'w2' }, reviewer: { address: 'r2' } } });
    await f.runtime.tick(); await f.runtime.tick();
    const second = () => f.task(result.taskId);
    assert.deepEqual([second().attempts.length, second().waitsFor], [0, 'Waits for “First”, whose checks were stopped in the same checkout. Resume or cancel it.']);

    await f.runtime.command({ action: end, taskId: id });
    // Resumed, its checks pass and its reviewer takes the checkout first.
    if (end === 'resume') {
      for (let i = 0; i < 5 && f.task(id).attempts.length < 2; i++) await f.runtime.tick();
      await f.runtime.tick();
      assert.deepEqual([second().attempts.length, second().waitsFor], [0, 'Waits for “First”, which works in the same checkout.']);
      await f.report(id, 'reviewer');
    }
    for (let i = 0; i < 5 && !second().attempts.length; i++) await f.runtime.tick();
    assert.equal(f.task(id).attempts[0].state, end === 'resume' ? 'reported' : 'abandoned');
    assert.equal(second().attempts.length, 1);
    assert.deepEqual([fs.readFileSync(path.join(f.wt, 'a.txt'), 'utf8'), f.git('branch', '--show-current')], ['a\n', 'feat/x']);
  });
}

test("an adopted branch is pushed as its repository says, whatever the worktree's own config adds", async (t) => {
  const f = await setup(t), { origin, ghCalls } = publish(t, f), elsewhere = path.join(f.base, 'elsewhere.git');
  git(f.base, 'init', '-q', '--bare', elsewhere); git(f.root, 'config', 'extensions.worktreeConfig', 'true');
  const id = await f.reviewed(() => {
    f.write('a.txt', 'a\n');
    f.git('config', '--worktree', 'remote.origin.pushurl', elsewhere); f.git('config', '--worktree', 'branch.feat/x.pushRemote', 'fork');
  });
  const { result } = await f.accept(id, { openPR: true });
  assert.equal(result.pr, 'https://github.com/me/app/pull/9');
  assert.deepEqual(ghCalls(), ['pr list', 'pr create']);
  assert.equal(git(origin, 'rev-parse', 'feat/x'), f.git('rev-parse', 'HEAD'));
  assert.equal(git(elsewhere, 'for-each-ref'), '');
});
