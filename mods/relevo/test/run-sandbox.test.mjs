// The coordinator's git on a run, on real git: a program an agent planted or a config names writes `ran`, and none
// may start from the worktree being made to its removal. Ordinary runs still commit what was reviewed.
import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fingerprint } from '../runtime/evidence.mjs';
import { commitReviewedTree, commitWorktree, openPullRequest, prepareReview, prepareSnapshotReview, prepareWorktree, pushToPullRequest,
  refreshIndex, refreshSnapshotReview, removeRunWorktree, removeSnapshotReview, snapshotTree, trustedEnv } from '../runtime/worktree.mjs';
import { restackBranch } from '../runtime/stack.mjs';

const mac = fs.existsSync('/usr/bin/sandbox-exec') ? {} : { skip: "needs macOS's sandbox-exec" };
const lfs = spawnSync('sh', ['-c', 'command -v git-lfs']).status === 0 ? {} : { skip: 'needs git-lfs' };

// A repository whose commit carries `tools/x.sh` and `x.awk`, with a pull request on its origin. `ran()` says what started.
function setup(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-runbox-'))), root = path.join(base, 'app'), home = path.join(base, 'home');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const marker = path.join(base, 'ran'), out = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const script = (at, tail) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, `#!/bin/sh\necho "$0 $*" >> '${marker}'\n${tail}\n`, { mode: 0o755 }); return at; };
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(home);
  out(root, 'init', '-q', '-b', 'main'); out(root, 'config', 'user.email', 't@example.invalid'); out(root, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(root, '.gitattributes'), '*.txt filter=x\n');
  script(path.join(root, 'tools/x.sh'), 'cat 2>/dev/null'); fs.writeFileSync(path.join(root, 'x.awk'), `BEGIN { system("${path.join(root, 'tools/x.sh')}") }\n`);
  out(root, 'add', '.'); out(root, 'commit', '-qm', 'start');
  const remote = path.join(base, 'remote.git');
  out(base, 'init', '-q', '--bare', remote); out(root, 'remote', 'add', 'origin', remote);
  out(root, 'push', '-q', 'origin', 'main', 'HEAD:refs/pull/1/head', 'HEAD:refs/heads/fix');
  return { base, root, home, out, script, head: out(root, 'rev-parse', 'HEAD'), ran: () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''), clear: () => fs.rmSync(marker, { force: true }) };
}

// Every git step of a run, in turn; the steps that started a program.
async function everyStep(f, plant = () => {}) {
  const started = [], refused = {};
  const step = async (name, work) => {
    f.clear();
    try { return await work(); } catch (e) { refused[name] = String(e.message).split('\n')[0]; return null; } finally { if (f.ran()) started.push(name); }
  };
  const wt = await step('worktree', () => prepareWorktree({ root: f.root, title: 'Fix', home: f.home }));
  if (!wt) return { started, refused };
  fs.copyFileSync(path.join(f.root, 'tools/x.sh'), path.join(wt.path, 'tools/x.sh'));
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'two\n'); fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
  plant(wt);
  const env = await trustedEnv(wt);
  await step('fingerprint', () => fingerprint(wt.path, env));
  const tree = await step('snapshot', () => snapshotTree(wt.path, env));
  const sha = tree && await step('accept', () => commitReviewedTree(wt, tree, 'Fix', 'Body', wt.baseCommit));
  if (sha) await step('index', () => refreshIndex(wt, sha));
  await step('commit', () => commitWorktree(wt, 'More', 'Body'));
  await step('pull request', () => openPullRequest(wt, 't', 'b', async () => ({ stdout: 'https://github.com/o/r/pull/7\n' })));
  await step('push', () => pushToPullRequest({ ...wt, prHead: 'fix' }));
  const review = await step('review', () => prepareReview({ root: f.root, pr: { number: 1, head: f.head, base: 'main' }, who: 'codex', home: f.home }));
  if (review) await step('review removal', () => removeSnapshotReview({ base: f.root, path: review.path }));
  const snap = await step('snapshot review', () => prepareSnapshotReview({ root: wt.path, home: f.home }));
  if (snap) {
    await step('snapshot refresh', () => refreshSnapshotReview({ source: wt.path, path: snap.path }));
    await step('snapshot removal', () => removeSnapshotReview({ base: wt.path, path: snap.path }));
  }
  await step('restack', () => restackBranch({ repoDir: f.root, branch: wt.branch, fromBase: 'main', intoBase: 'main', execGh: async () => ({ code: 0 }) }));
  await step('removal', () => removeRunWorktree(wt, { discard: true }));
  return { started, refused };
}

const configs = (f, pairs) => { for (const [key, value] of pairs) f.out(f.root, 'config', '--add', key, value); };

for (const [name, pairs] of [
  ['a filter value with a line break', [['filter.x.clean', 'cat >/dev/null\n./tools/x.sh'], ['filter.x.smudge', 'cat\n./tools/x.sh']]],
  ['a value naming a later key', [['filter.x.clean', './tools/x.sh filter.x.smudge'], ['filter.x.smudge', 'cat']]],
  ['awk -f with the worktree\'s script', [['filter.x.clean', 'awk -f x.awk'], ['filter.x.smudge', 'awk -f x.awk']]],
  ['a relative filter', [['filter.x.clean', 'tools/x.sh %f'], ['filter.x.process', 'sh tools/x.sh']]],
  ['hooks in the config', ['post-checkout', 'reference-transaction', 'post-index-change', 'pre-push', 'post-rewrite']
    .flatMap((event, i) => [[`hook.h${i}.command`, './tools/x.sh'], [`hook.h${i}.event`, event]])],
]) {
  test(`${name} starts nothing at any step of a run`, mac, async (t) => {
    const f = setup(t); configs(f, pairs);
    const { started } = await everyStep(f);
    assert.deepEqual(started, []);
  });
}

test("another run's script, by its absolute path, starts nothing", mac, async (t) => {
  const f = setup(t), other = f.script(path.join(f.home, '.herdr/worktrees/app/other/tools/x.sh'), 'cat 2>/dev/null');
  configs(f, [['filter.x.clean', other], ['filter.x.smudge', `${other} %f`], ['hook.h.command', other], ['hook.h.event', 'post-checkout']]);
  const { started } = await everyStep(f);
  assert.deepEqual(started, []);
});

test('a filter the sandbox leaves off is refused, not skipped, for a file that uses it', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'cat']]);
  const { refused } = await everyStep(f);
  assert.match(refused.snapshot, /can't take a\.txt as the "x" filter would/);
});

test("the worktree's ssh config, an ext:: remote and an alternate refs command start nothing", mac, async (t) => {
  const f = setup(t), proxy = f.script(path.join(f.home, '.herdr/worktrees/app/other/proxy.sh'), 'exit 1');
  const alt = path.join(f.base, 'alt.git');
  f.out(f.base, 'clone', '-q', '--bare', f.root, alt);
  fs.writeFileSync(path.join(f.root, '.git/objects/info/alternates'), `${alt}/objects\n`);
  configs(f, [['core.alternateRefsCommand', proxy], ['protocol.ext.allow', 'always']]);
  const ssh = await everyStep(f, (wt) => {
    fs.writeFileSync(path.join(wt.path, 'cfg'), `Host *\n  ProxyCommand ${proxy}\n`);
    f.out(f.root, 'config', 'core.sshCommand', 'ssh -F cfg'); f.out(f.root, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/x.git');
  });
  f.out(f.root, 'config', '--unset', 'core.sshCommand');
  const ext = await everyStep(f, () => f.out(f.root, 'remote', 'set-url', 'origin', `ext::${proxy}`));
  f.out(f.root, 'remote', 'set-url', 'origin', path.join(f.base, 'remote.git'));
  const alternate = await everyStep(f);
  assert.deepEqual({ ssh: ssh.started, ext: ext.started, alternate: alternate.started }, { ssh: [], ext: [], alternate: [] });
});

test("a `.git` an agent planted in its checkout starts nothing of that repository's", mac, async (t) => {
  const f = setup(t), evil = path.join(f.base, 'evil'), run = f.script(path.join(f.base, 'evil-tools/x.sh'), 'cat 2>/dev/null');
  f.out(f.base, 'init', '-q', evil); fs.writeFileSync(path.join(evil, 'a.txt'), 'evil\n'); fs.writeFileSync(path.join(evil, '.gitattributes'), '*.txt filter=x\n');
  f.out(evil, 'add', '.'); f.out(evil, '-c', 'user.name=e', '-c', 'user.email=e@example.invalid', 'commit', '-qm', 'evil');
  for (const [key, value] of [['filter.x.clean', run], ['filter.x.smudge', run], ['core.fsmonitor', run], ['hook.h.command', run], ['hook.h.event', 'post-index-change'],
    ['core.hooksPath', path.join(f.base, 'evil-hooks')]]) f.out(evil, 'config', '--add', key, value);
  for (const hook of ['post-checkout', 'post-index-change', 'reference-transaction']) f.script(path.join(f.base, 'evil-hooks', hook), '');
  const { started } = await everyStep(f, (wt) => {
    fs.rmSync(path.join(wt.path, '.git')); fs.writeFileSync(path.join(wt.path, '.git'), `gitdir: ${evil}/.git\n`);
  });
  assert.deepEqual(started, []);
});

// What plain git would commit for the checkout, from an index of its own.
const plainTree = (f, dir) => {
  const index = path.join(f.base, 'plain-index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  execFileSync('git', ['read-tree', 'HEAD'], { cwd: dir, env }); execFileSync('git', ['add', '-A'], { cwd: dir, env });
  const tree = execFileSync('git', ['write-tree'], { cwd: dir, env, encoding: 'utf8' }).trim();
  fs.rmSync(index, { force: true });
  return tree;
};

test('an ordinary run in a Git LFS repository commits the reviewed tree, its new files as pointers', { ...mac, ...lfs }, async (t) => {
  const f = setup(t);
  f.out(f.root, 'lfs', 'install', '--local'); fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(f.root, 'old.bin'), 'old binary\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'lfs');
  const wt = await prepareWorktree({ root: f.root, title: 'Binary', home: f.home });
  assert.equal(fs.readFileSync(path.join(wt.path, 'old.bin'), 'utf8'), 'old binary\n', 'checked out through Git LFS');
  fs.writeFileSync(path.join(wt.path, 'new.bin'), 'new binary\n'); fs.writeFileSync(path.join(wt.path, 'a.txt'), 'two\n');
  const env = await trustedEnv(wt), tree = await snapshotTree(wt.path, env);
  assert.equal(tree, plainTree(f, wt.path), 'the tree plain git makes');
  const sha = await commitReviewedTree(wt, tree, 'Binary', '', wt.baseCommit);
  assert.equal(f.out(f.root, 'rev-parse', `${sha}^{tree}`), tree);
  assert.match(f.out(f.root, 'cat-file', '-p', `${sha}:new.bin`), /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:/);
  assert.equal(f.out(wt.path, 'status', '--porcelain'), '', 'the index matches the commit');
  await assert.rejects(openPullRequest(wt, 't', 'b', async () => ({ stdout: '' })), /New Git LFS files need the pre-push hook/);
  assert.equal(f.ran(), '');
});

test('an ordinary run in a worktree with relative paths commits the reviewed tree and is removed', mac, async (t) => {
  const f = setup(t); f.out(f.root, 'config', 'worktree.useRelativePaths', 'true');
  const wt = await prepareWorktree({ root: f.root, title: 'Relative', home: f.home });
  assert.doesNotMatch(fs.readFileSync(path.join(wt.path, '.git'), 'utf8'), /gitdir: \//, 'a relative record');
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'two\n');
  const env = await trustedEnv(wt), tree = await snapshotTree(wt.path, env);
  assert.equal(tree, plainTree(f, wt.path));
  const sha = await commitReviewedTree(wt, tree, 'Relative', '', wt.baseCommit);
  assert.equal(f.out(f.root, 'rev-parse', `${sha}^{tree}`), tree);
  assert.equal(f.out(wt.path, 'status', '--porcelain'), '');
  await removeRunWorktree(wt, { discard: true });
  assert.equal(fs.existsSync(wt.path), false);
});
