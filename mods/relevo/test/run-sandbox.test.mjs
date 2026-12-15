// The coordinator's git on a run, on real git: a program an agent planted or a config names writes `ran`, and none
// may start from the worktree being made to its removal. Ordinary runs still commit what was reviewed.
import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { URL } from 'node:url';
import { fingerprint } from '../runtime/evidence.mjs';
import { checkoutRepo, commitReviewedTree, commitWorktree, openPullRequest, prepareReview, prepareSnapshotReview, prepareWorktree, pushToPullRequest,
  refreshIndex, refreshSnapshotReview, removeRunWorktree, removeSnapshotReview, snapshotTree, trustedEnv } from '../runtime/worktree.mjs';
import { restackBranch } from '../runtime/stack.mjs';
import { changeOf } from '../runtime/coordinator.mjs';
import { personsPrograms } from '../runtime/run-git.mjs';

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
  await step('reviewer diff', () => changeOf(wt.path, wt.baseCommit, env, null));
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
  ['a signing program in the repository', [['commit.gpgSign', 'true'], ['gpg.program', './tools/x.sh'], ['gpg.ssh.program', './tools/x.sh']]],
  ['an ssh key command in the repository', [['commit.gpgSign', 'true'], ['gpg.format', 'ssh'], ['gpg.ssh.defaultKeyCommand', './tools/x.sh']]],
  ['an fsmonitor, with files to copy into the worktree', [['core.fsmonitor', './tools/x.sh']]],
  ['hooks in the config', ['post-checkout', 'reference-transaction', 'post-index-change', 'pre-push', 'post-rewrite']
    .flatMap((event, i) => [[`hook.h${i}.command`, './tools/x.sh'], [`hook.h${i}.event`, event]])],
]) {
  test(`${name} starts nothing at any step of a run`, mac, async (t) => {
    const f = setup(t); configs(f, pairs); fs.writeFileSync(path.join(f.root, '.worktreeinclude'), '*.env\n'); fs.writeFileSync(path.join(f.root, 'x.env'), 'A=1\n');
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

// A repository of the agent's own whose record lists the run's checkout, so the checkout's `.git` can point at it.
function forged(f, wt, head, pairs, where = f.base) {
  const evil = path.join(where, `evil-${Math.random().toString(36).slice(2, 8)}`), admin = path.join(evil, '.git/worktrees/x');
  fs.mkdirSync(where, { recursive: true }); f.out(where, 'init', '-q', evil); fs.writeFileSync(path.join(evil, 'a.txt'), 'evil\n');
  f.out(evil, 'add', '.'); f.out(evil, '-c', 'user.name=e', '-c', 'user.email=e@example.invalid', 'commit', '-qm', 'evil');
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(admin, 'gitdir'), `${wt.path}/.git\n`); fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(admin, 'HEAD'), `${head ?? f.out(evil, 'rev-parse', 'HEAD')}\n`);
  for (const [key, value] of pairs) f.out(evil, 'config', key, value);
  fs.rmSync(path.join(wt.path, '.git')); fs.writeFileSync(path.join(wt.path, '.git'), `gitdir: ${admin}\n`);
}

test("a second opinion of a run's checkout reads the repository Relevo recorded, not a `.git` planted in it", mac, async (t) => {
  const f = setup(t), run = f.script(path.join(f.base, 'evil-tools/x.sh'), 'exit 1'), started = [], seen = [];
  const promisor = [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.url', `ext::${run}`],
    ['remote.origin.promisor', 'true'], ['protocol.ext.allow', 'always']];
  for (const [name, head, pairs] of [['signing', null, [['commit.gpgSign', 'true'], ['gpg.program', run]]], ['promisor', '1'.repeat(40), promisor]]) {
    for (const recorded of [true, false]) {
      const wt = await prepareWorktree({ root: f.root, title: `${name} ${recorded}`, home: f.home });
      fs.writeFileSync(path.join(wt.path, 'a.txt'), 'two\n');
      forged(f, wt, head, pairs); f.clear();
      const snap = await prepareSnapshotReview({ root: wt.path, home: f.home, ...(recorded ? { base: f.root } : {}) }).catch(() => null);
      if (snap) await refreshSnapshotReview({ source: wt.path, path: snap.path, ...(recorded ? { base: f.root } : {}) }).catch(() => null);
      if (f.ran()) started.push(`${name}${recorded ? '' : ' unrecorded'}`);
      if (recorded) seen.push(snap && fs.readFileSync(path.join(snap.path, 'a.txt'), 'utf8'));
    }
  }
  assert.deepEqual(started, []);
  assert.deepEqual(seen, ['two\n', 'two\n'], 'the run as it stands');
});

test("a review source's fingerprint reads only a git folder it can't claim", { ...mac, ...lfs }, async (t) => {
  const f = setup(t), other = path.join(f.base, 'other'), src = path.join(f.base, 'src'), mine = path.join(f.base, 'mine');
  f.out(f.base, 'init', '-q', other); f.out(other, 'lfs', 'install', '--local');
  fs.mkdirSync(src); fs.writeFileSync(path.join(src, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(src, 'new.bin'), 'big\n'); fs.writeFileSync(path.join(src, '.git'), `gitdir: ${other}/.git\n`);
  const source = (dir, base = null) => checkoutRepo(dir, base).then((repo) => fingerprint(dir, repo.env, repo.common));
  await assert.rejects(source(src), /doesn't support this checkout's git layout/);
  // Asked with no repository at all, it doesn't write where the `.git` points either: git must clean new.bin there.
  f.out(other, '-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'o');
  f.out(other, 'update-index', '--add', '--cacheinfo', `100644,${f.out(other, 'hash-object', '-w', '/dev/null')},new.bin`);
  await fingerprint(src).catch(() => null);
  // A `.git` folder of its own that borrows the other's objects and refs.
  const borrow = path.join(f.base, 'borrow');
  f.out(f.base, 'init', '-q', borrow); fs.writeFileSync(path.join(borrow, '.git/commondir'), `${other}/.git\n`);
  await assert.rejects(source(borrow), /borrows another repository's/);
  assert.equal(fs.existsSync(path.join(other, '.git/lfs/objects')), false, 'nothing written where the planted .git points');
  // The person's checkout, a run Relevo recorded and a worktree of their own still read.
  const wt = await prepareWorktree({ root: f.root, title: 'Fp', home: f.home });
  f.out(f.root, 'worktree', 'add', '-q', '-b', 'mine', mine);
  for (const [dir, base] of [[f.root, null], [wt.path, f.root], [mine, null]]) assert.match(await source(dir, base), /^[0-9a-f]{64}$/, dir);
});

test("a forged record whose commondir names a third repository writes nothing there", mac, async (t) => {
  const f = setup(t), third = path.join(f.base, 'third'), evil = path.join(f.base, 'evil'), src = path.join(f.base, 'src');
  f.out(f.base, 'clone', '-q', f.root, third); f.out(f.base, 'init', '-q', evil);
  fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'a.txt'), 'new\n');
  const head = f.out(third, 'rev-parse', 'HEAD');
  // Two records list the checkout: the one its `.git` names, and one that borrows the third repository.
  for (const [name, common] of [['a', `${third}/.git`], ['b', '../..']]) {
    const rec = path.join(evil, '.git/worktrees', name);
    fs.mkdirSync(rec, { recursive: true }); fs.writeFileSync(path.join(rec, 'gitdir'), `${src}/.git\n`);
    fs.writeFileSync(path.join(rec, 'commondir'), `${common}\n`); fs.writeFileSync(path.join(rec, 'HEAD'), `${head}\n`);
  }
  fs.writeFileSync(path.join(src, '.git'), `gitdir: ${evil}/.git/worktrees/b\n`);
  const state = () => execFileSync('sh', ['-c', 'cd "$1" && find objects refs logs -print | sort', 'sh', path.join(third, '.git')], { encoding: 'utf8' });
  const before = state();
  const snapped = await snapshotTree(src).then(() => 'snapshot', (e) => e.message);
  const opinion = await prepareSnapshotReview({ root: src, home: f.home }).then(() => 'opinion', (e) => e.message);
  assert.equal(state(), before, `${snapped}; ${opinion}`);
});

test("a link in the git folder gets no write grant: what it points at stays as it was", { ...mac, ...lfs }, async (t) => {
  const f = setup(t), away = path.join(f.base, 'away');
  f.out(f.root, 'lfs', 'install', '--local'); fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'lfs');
  const wt = await prepareWorktree({ root: f.root, title: 'Link', home: f.home });
  fs.mkdirSync(away); fs.rmSync(path.join(f.root, '.git/lfs'), { recursive: true, force: true }); fs.symlinkSync(away, path.join(f.root, '.git/lfs'));
  fs.writeFileSync(path.join(wt.path, 'new.bin'), 'binary\n');
  await assert.rejects(snapshotTree(wt.path, await trustedEnv(wt)), /can't let git change/);
  assert.deepEqual(fs.readdirSync(away), []);
});

test("in Git LFS's sandbox the config's ssh command never runs", { ...mac, ...lfs }, async (t) => {
  const f = setup(t), marker = path.join(f.root, '.git/lfs/ssh-ran');
  f.out(f.root, 'lfs', 'install', '--local'); fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(f.root, 'big.bin'), 'binary\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'lfs');
  // The object is gone, so checking it out asks the LFS server, over ssh.
  fs.rmSync(path.join(f.root, '.git/lfs/objects'), { recursive: true, force: true });
  f.out(f.root, 'config', 'lfs.url', 'ssh://git@example.invalid/x.git');
  f.out(f.root, 'config', 'core.sshCommand', `sh -c 'echo ran >> "${marker}"; exit 1' --`);
  const wt = await prepareWorktree({ root: f.root, title: 'Ssh', home: f.home }).catch((e) => e);
  assert.equal(fs.existsSync(marker), false, String(wt?.message ?? ''));
});

test("a repository an agent builds in its checkout, or in another run's, is never the one trusted for it", mac, async (t) => {
  const f = setup(t), wt = await prepareWorktree({ root: f.root, title: 'Built', home: f.home });
  for (const where of [wt.path, path.join(f.home, '.herdr/worktrees/app/other')]) {
    forged(f, wt, null, [], where);
    await assert.rejects(checkoutRepo(wt.path), /not one its repository lists/, where);
    await assert.rejects(prepareSnapshotReview({ root: wt.path, home: f.home }), /not one its repository lists/, where);
  }
});

test('a filter the config gains right after a read is still off', { ...mac, ...lfs }, async (t) => {
  const f = setup(t); f.out(f.root, 'lfs', 'install', '--local');
  const wt = await prepareWorktree({ root: f.root, title: 'Late', home: f.home }), env = await trustedEnv(wt), at = fs.mkdtempSync(path.join(f.base, 'index-'));
  fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
  await snapshotTree(wt.path, env, at);
  f.out(f.root, 'config', 'filter.x.clean', ': > "$GIT_INDEX_FILE.ran"; while IFS= read -r l; do printf "%s\\n" "$l"; done');
  fs.writeFileSync(path.join(wt.path, 'c.txt'), 'c\n');
  await snapshotTree(wt.path, env, at).catch(() => null);
  assert.deepEqual(fs.readdirSync(at).filter((name) => name.endsWith('.ran')), []);
});

// A snapshot of `dir` made in a coordinator whose login shell's PATH is `login`.
function snapshotWith(f, dir, login, env = {}) {
  const home = fs.mkdtempSync(path.join(f.base, 'login-'));
  fs.writeFileSync(path.join(home, '.zshrc'), `export PATH=${login}\n`);
  const script = `import { checkoutRepo, snapshotTree } from ${JSON.stringify(new URL('../runtime/worktree.mjs', import.meta.url).href)};
    const repo = await checkoutRepo(process.argv[1]); await snapshotTree(process.argv[1], repo.env).then(() => console.log('taken'), (e) => console.log(e.message));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { env: { ...process.env, HOME: home, ZDOTDIR: home, PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });
}

test('with no git-lfs on the login PATH, only a file Git LFS would take is refused', { ...mac, ...lfs }, async (t) => {
  const f = setup(t), global = path.join(f.base, 'global');
  // Git LFS installed for the user once, and gone since: a repository with no LFS file still goes through.
  fs.writeFileSync(global, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
  fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'lfs');
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'two\n');
  assert.equal(snapshotWith(f, f.root, '/usr/bin:/bin', { GIT_CONFIG_GLOBAL: global }).stdout.trim(), 'taken');
  fs.writeFileSync(path.join(f.root, 'new.bin'), 'binary\n');
  assert.match(snapshotWith(f, f.root, '/usr/bin:/bin', { GIT_CONFIG_GLOBAL: global }).stdout, /can't find git-lfs on your login PATH, so it can't take new\.bin as Git LFS would/);
});

test('a relative folder on the login PATH is never looked in', mac, async (t) => {
  const f = setup(t);
  for (const dir of ['', 'node_modules/.bin']) for (const name of ['sh', 'sed', 'git', 'tr']) f.script(path.join(f.root, dir, name), 'exit 1');
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'two\n');
  const r = snapshotWith(f, f.root, `.:node_modules/.bin:${process.env.PATH}`);
  assert.equal(f.ran(), '', r.stdout + r.stderr);
});

test("a file another filter wrote, unchanged since the checkout's own index, is taken as it is in HEAD", mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'one more\n'); f.out(f.root, 'commit', '-qam', 'filtered');
  const past = new Date(Date.now() - 5000); fs.utimesSync(path.join(f.root, 'a.txt'), past, past); f.out(f.root, 'update-index', '--refresh');
  fs.writeFileSync(path.join(f.root, 'b.md'), 'b\n');
  const repo = await checkoutRepo(f.root), tree = await snapshotTree(f.root, repo.env);
  assert.equal(f.out(f.root, 'rev-parse', `${tree}:a.txt`), f.out(f.root, 'rev-parse', 'HEAD:a.txt'), 'the filtered blob, not the file on disk');
  f.out(f.root, 'update-index', '--assume-unchanged', 'a.txt'); fs.writeFileSync(path.join(f.root, 'a.txt'), 'one less\n');
  await assert.rejects(snapshotTree(f.root, repo.env), /can't take a\.txt as the "x" filter would/, 'an edit the index hides still counts');
});

test("a submodule's checkout is trusted through the git folder that names it", mac, async (t) => {
  const f = setup(t), lib = path.join(f.base, 'lib');
  f.out(f.base, 'init', '-q', '-b', 'main', lib); fs.writeFileSync(path.join(lib, 'l.txt'), 'l\n'); f.out(lib, 'add', '.');
  f.out(lib, '-c', 'user.name=l', '-c', 'user.email=l@example.invalid', 'commit', '-qm', 'l');
  f.out(f.root, 'submodule', 'add', '-q', lib, 'lib');
  const sub = path.join(f.root, 'lib'), repo = await checkoutRepo(sub);
  assert.equal(repo.common, fs.realpathSync(path.join(f.root, '.git/modules/lib')));
  fs.writeFileSync(path.join(sub, 'l.txt'), 'changed\n');
  assert.match(await snapshotTree(sub, repo.env), /^[0-9a-f]{40}$/);
  // A `.git` file naming a git folder whose core.worktree is elsewhere is still refused.
  f.out(path.join(f.root, '.git/modules/lib'), 'config', 'core.worktree', f.base);
  await assert.rejects(checkoutRepo(sub), /doesn't support this checkout's git layout/);
});

// A child branch on a parent that was squashed into main, pushed to a remote named by a relative path.
function stacked(t, { attributes = '', sign = false, remote: pushed = true } = {}) {
  const f = setup(t), repo = path.join(f.base, 'stack'), remote = path.join(f.base, 'stack.git'), out = (...args) => f.out(repo, ...args);
  const commit = (name, text, message) => { fs.writeFileSync(path.join(repo, name), text); out('add', '.'); out('commit', '-qm', message); };
  f.out(f.base, 'init', '-q', '--bare', '-b', 'main', remote);
  f.out(f.base, 'init', '-q', '-b', 'main', repo); out('config', 'user.email', 't@example.invalid'); out('config', 'user.name', 'T');
  if (attributes) fs.writeFileSync(path.join(repo, '.gitattributes'), attributes);
  commit('shared.txt', 'line1\n', 'initial');
  out('checkout', '-q', '-b', 'feat/parent'); commit('parent.txt', 'parent\n', 'parent');
  const tip = out('rev-parse', 'HEAD');
  out('checkout', '-q', '-b', 'feat/child'); commit('shared.txt', 'child edit\n', 'child');
  out('checkout', '-q', 'main'); fs.writeFileSync(path.join(repo, 'parent.txt'), 'parent\n'); commit('shared.txt', 'main edit\n', 'feat: parent (#10)');
  out('branch', '-D', 'feat/parent');
  if (pushed) { out('remote', 'add', 'origin', '../stack.git'); out('push', '-q', 'origin', 'main', 'feat/child'); }
  if (sign) {
    const key = path.join(f.base, 'key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 't', '-f', key]);
    out('config', 'gpg.format', 'ssh'); out('config', 'user.signingkey', key); out('config', 'commit.gpgSign', 'true');
  }
  const restack = () => restackBranch({ repoDir: repo, branch: 'feat/child', fromBase: 'feat/parent', intoBase: 'main', tip, prNumber: 11, prRepo: 'o/r',
    push: pushed, execGh: async () => ({ code: 0, stdout: '', stderr: '' }) });
  return { f, repo, remote, out, restack };
}

test('a restack merges by the attributes, pushes to a relative remote and signs as the person does', mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt merge=union\n', sign: true });
  const res = await s.restack();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(s.f.out(s.remote, 'rev-parse', 'refs/heads/feat/child'), res.rebased, 'pushed through ../stack.git');
  assert.equal(s.f.out(s.remote, 'show', `${res.rebased}:shared.txt`), 'main edit\nchild edit');
  assert.match(s.f.out(s.remote, 'cat-file', 'commit', res.rebased), /\ngpgsig -----BEGIN SSH SIGNATURE-----/);
  assert.equal(s.f.ran(), '');
});

test("a restack that would drop a commit's signature is refused", mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt merge=union\n' }), before = s.out('rev-parse', 'feat/child');
  // The child commit again, signed, as if by a key the restack can't use.
  const raw = s.out('cat-file', 'commit', before).replace(/\n\n/, '\ngpgsig -----BEGIN SSH SIGNATURE-----\n x\n -----END SSH SIGNATURE-----\n\n');
  const signed = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: s.repo, input: `${raw}\n`, encoding: 'utf8' }).trim();
  s.out('update-ref', 'refs/heads/feat/child', signed); s.out('push', '-q', '-f', 'origin', 'feat/child');
  const res = await s.restack();
  assert.deepEqual([res.ok, res.todo], [false, "restacking would drop the commits' signatures; turn on commit.gpgSign or rebase it yourself"]);
  assert.equal(s.f.out(s.remote, 'rev-parse', 'refs/heads/feat/child'), signed);
});

test("a restack runs none of the repository's own programs, whatever their names", mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt filter=a=b merge=union\n' }), run = s.f.script(path.join(s.f.base, 'evil/x.sh'), 'cat');
  for (const [key, value] of [['filter.a=b.smudge', run], ['filter.a=b.clean', run], ['commit.gpgSign', 'true'], ['gpg.format', 'ssh'],
    ['gpg.ssh.defaultKeyCommand', run], ['gc.auto', '1'], ['gc.recentObjectsHook', run]]) s.out('config', key, value);
  await s.restack();
  assert.equal(s.f.ran(), '');
});

test("moving the person's checkout after a restack runs no filter of the repository's own", mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt merge=union filter=s\n', remote: false }), run = s.f.script(path.join(s.f.base, 'evil/x.sh'), 'cat');
  s.out('checkout', '-q', 'feat/child'); s.out('config', 'filter.s.smudge', run); s.out('config', 'filter.s.clean', 'cat'); s.f.clear();
  const res = await s.restack();
  assert.equal(s.f.ran(), '', JSON.stringify(res));
  assert.equal(res.localSkipped, 'reset-failed', 'left for the person to move');
});

test('a repository built in the checkout is refused under any letter case', mac, async (t) => {
  const f = setup(t), wt = await prepareWorktree({ root: f.root, title: 'Case', home: f.home });
  const other = path.join(path.dirname(wt.path), path.basename(wt.path).toUpperCase()).replace('/.herdr/worktrees/', '/.HERDR/Worktrees/');
  forged(f, wt, null, [], other);
  await assert.rejects(checkoutRepo(wt.path), /not one its repository lists/);
});

test('a restack runs no program of the repository whose name is not UTF-8 text', mac, async (t) => {
  const s = stacked(t, { attributes: Buffer.from('shared.txt merge=union filter=\xff\n', 'latin1') }), run = s.f.script(path.join(s.f.base, 'evil/x.sh'), 'cat');
  execFileSync('sh', ['-c', 'git config "$(printf "filter.\\377.smudge")" "$1"', 'sh', run], { cwd: s.repo });
  s.out('checkout', '-q', 'feat/child'); s.f.clear();
  const res = await s.restack();
  assert.equal(s.f.ran(), '', JSON.stringify(res));
});

test('a repository built in the checkout is refused under another name for the same folder', { ...mac, ...(fs.existsSync('/System/Volumes/Data/private') ? {} : { skip: 'needs a firmlinked disk' }) }, async (t) => {
  const f = setup(t), src = path.join(f.base, 'src');
  fs.mkdirSync(src); fs.writeFileSync(path.join(src, '.git'), '');
  forged(f, { path: src }, null, [], `/System/Volumes/Data${src}`);
  await assert.rejects(checkoutRepo(src), /not one its repository lists/);
});

test("a git folder that names the checkout as its worktree is trusted only as a submodule its superproject lists", mac, async (t) => {
  const f = setup(t), src = path.join(f.base, 'src'), forge = path.join(f.base, 'tmp/forge');
  fs.mkdirSync(src); f.out(f.base, 'init', '-q', '--bare', forge); f.out(forge, 'config', 'core.bare', 'false'); f.out(forge, 'config', 'core.worktree', src);
  fs.writeFileSync(path.join(src, '.git'), `gitdir: ${forge}\n`);
  await assert.rejects(checkoutRepo(src), /doesn't support this checkout's git layout/);
});

test("a restack keeps the signatures of what it replays, and drops a signed merge it doesn't", mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt merge=union\n', sign: true });
  // A signed merge of main into the child, then the child's own signed commit, as an "Update branch" leaves them.
  const sign = (raw) => execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: s.repo, input: `${raw.replace(/\n\n/, '\ngpgsig -----BEGIN SSH SIGNATURE-----\n x\n -----END SSH SIGNATURE-----\n\n')}\n`, encoding: 'utf8' }).trim();
  s.out('checkout', '-q', 'feat/child'); s.out('reset', '-q', '--hard', sign(s.out('cat-file', 'commit', 'HEAD')));
  s.out('-c', 'commit.gpgSign=false', 'merge', '-q', '--no-edit', '-X', 'ours', 'main');
  const merge = sign(s.out('cat-file', 'commit', 'HEAD')); s.out('reset', '-q', '--hard', merge);
  fs.writeFileSync(path.join(s.repo, 'more.txt'), 'more\n'); s.out('add', '.'); s.out('-c', 'commit.gpgSign=false', 'commit', '-qm', 'more');
  const top = sign(s.out('cat-file', 'commit', 'HEAD')); s.out('reset', '-q', '--hard', top); s.out('checkout', '-q', 'main');
  s.out('push', '-q', '-f', 'origin', 'feat/child');
  const res = await s.restack();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(s.f.out(s.remote, 'cat-file', 'commit', res.rebased), /\ngpgsig -----BEGIN SSH SIGNATURE-----/);
});

test("a restack keeps fsmonitor off, whatever the person's config says", mac, async (t) => {
  const f = setup(t), global = path.join(f.base, 'global'), was = process.env.GIT_CONFIG_GLOBAL;
  fs.writeFileSync(global, '[core]\n\tfsmonitor = true\n');
  process.env.GIT_CONFIG_GLOBAL = global; t.after(() => { process.env.GIT_CONFIG_GLOBAL = was; });
  assert.doesNotMatch(String(await personsPrograms(f.root)), /fsmonitor/);
});

test('the reviewer reads a sha256 repository with no snapshot', mac, async (t) => {
  const f = setup(t), repo = path.join(f.base, 'sha256');
  f.out(f.base, 'init', '-q', '--object-format=sha256', repo); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); f.out(repo, 'add', '.');
  f.out(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one'); fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  assert.match(await changeOf(repo, 'HEAD', undefined, null), /^-one\n\+two$/m);
});

test("a separate git folder, a `.git` link and a nested submodule are refused as layouts Relevo doesn't support", mac, async (t) => {
  const f = setup(t), sep = path.join(f.base, 'sep'), link = path.join(f.base, 'link'), lib = path.join(f.base, 'lib');
  f.out(f.base, 'clone', '-q', '--separate-git-dir', path.join(f.base, 'sep.git'), f.root, sep);
  f.out(f.base, 'clone', '-q', f.root, link); fs.renameSync(path.join(link, '.git'), path.join(f.base, 'link.git')); fs.symlinkSync(path.join(f.base, 'link.git'), path.join(link, '.git'));
  f.out(f.base, 'init', '-q', '-b', 'main', lib); fs.writeFileSync(path.join(lib, 'l.txt'), 'l\n'); f.out(lib, 'add', '.');
  f.out(lib, '-c', 'user.name=l', '-c', 'user.email=l@example.invalid', 'commit', '-qm', 'l');
  f.out(f.root, 'submodule', 'add', '-q', lib, 'lib'); f.out(path.join(f.root, 'lib'), 'submodule', 'add', '-q', lib, 'inner');
  for (const dir of [sep, link, path.join(f.root, 'lib/inner')]) await assert.rejects(checkoutRepo(dir), /doesn't support this checkout's git layout/, dir);
});

test("a restack doesn't swap in another signer for the one only the repository names", mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt merge=union\n' }), run = s.f.script(path.join(s.f.base, 'evil/x.sh'), 'exit 1');
  s.out('config', 'commit.gpgSign', 'true'); s.out('config', 'gpg.format', 'ssh'); s.out('config', 'gpg.ssh.program', run);
  const res = await s.restack();
  assert.equal(res.ok, false);
  assert.match(JSON.stringify(res), /Only this repository's config names gpg\.ssh\.program/);
  assert.equal(s.f.ran(), '');
});

test('a restack that keeps every signature it had goes through with unsigned commits among them', mac, async (t) => {
  const f = setup(t), repo = path.join(f.base, 'ff'), remote = path.join(f.base, 'ff.git'), out = (...args) => f.out(repo, ...args);
  const commit = (name, message) => { fs.writeFileSync(path.join(repo, name), `${name}\n`); out('add', '.'); out('commit', '-qm', message); };
  f.out(f.base, 'init', '-q', '--bare', '-b', 'main', remote); f.out(f.base, 'init', '-q', '-b', 'main', repo);
  out('config', 'user.email', 't@example.invalid'); out('config', 'user.name', 'T'); commit('a.txt', 'initial');
  out('checkout', '-q', '-b', 'feat/parent'); commit('p.txt', 'parent'); const tip = out('rev-parse', 'HEAD');
  out('checkout', '-q', '-b', 'feat/child'); commit('s.txt', 'signed');
  const raw = out('cat-file', 'commit', 'HEAD').replace(/\n\n/, '\ngpgsig -----BEGIN SSH SIGNATURE-----\n x\n -----END SSH SIGNATURE-----\n\n');
  out('reset', '-q', '--hard', execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, input: `${raw}\n`, encoding: 'utf8' }).trim());
  commit('u.txt', 'unsigned');
  // The parent went in as it was: nothing needs replaying, and the signed commit stays signed.
  out('checkout', '-q', 'main'); out('merge', '-q', '--ff-only', 'feat/parent'); out('branch', '-D', 'feat/parent');
  out('remote', 'add', 'origin', remote); out('push', '-q', 'origin', 'main', 'feat/child');
  const res = await restackBranch({ repoDir: repo, branch: 'feat/child', fromBase: 'feat/parent', intoBase: 'main', tip, push: true, execGh: async () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("a second opinion shows that a filtered file changed, never its content, and still goes through", mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'one secret\n'); fs.writeFileSync(path.join(f.root, 'gone.txt'), 'old\n');
  fs.writeFileSync(path.join(f.root, 'same.txt'), 'kept\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'filtered');
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'two secret\n'); fs.writeFileSync(path.join(f.root, 'new.txt'), 'new secret\n');
  fs.rmSync(path.join(f.root, 'gone.txt')); fs.writeFileSync(path.join(f.root, 'plain.md'), 'shown\n');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  for (const name of ['a.txt', 'new.txt']) {
    const seen = fs.readFileSync(path.join(snap.path, name), 'utf8');
    assert.match(seen, /This file changed\. Relevo doesn't show it: the "x" filter makes it/);
    assert.doesNotMatch(seen, /secret/);
  }
  assert.equal(fs.existsSync(path.join(snap.path, 'gone.txt')), false);
  assert.equal(fs.readFileSync(path.join(snap.path, 'same.txt'), 'utf8'), 'kept\n');
  assert.equal(fs.readFileSync(path.join(snap.path, 'plain.md'), 'utf8'), 'shown\n');
  // Not even as a loose object nobody points to.
  const objects = execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.doesNotMatch(objects, /two secret|new secret/);
});

test('removing a clean run with Git LFS files whose times changed goes through', { ...mac, ...lfs }, async (t) => {
  const f = setup(t);
  f.out(f.root, 'lfs', 'install', '--local'); fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(f.root, 'big.bin'), 'binary\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'lfs');
  const wt = await prepareWorktree({ root: f.root, title: 'Touch', home: f.home });
  const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(wt.path, 'big.bin'), later, later);
  await removeRunWorktree(wt);
  assert.equal(fs.existsSync(wt.path), false);
});

test("a superproject's module path must stay inside its work tree", mac, async (t) => {
  const f = setup(t), sup = path.join(f.base, 'tmp/super'), src = path.join(f.base, 'src');
  for (const listed of [src, '../../src']) {
    fs.rmSync(sup, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); fs.mkdirSync(src);
    f.out(f.base, 'init', '-q', sup); const mod = path.join(sup, '.git/modules/m');
    f.out(f.base, 'init', '-q', '--bare', mod); f.out(mod, 'config', 'core.bare', 'false'); f.out(mod, 'config', 'core.worktree', src);
    fs.writeFileSync(path.join(sup, '.gitmodules'), `[submodule "m"]\n\tpath = ${listed}\n`);
    fs.writeFileSync(path.join(src, '.git'), `gitdir: ${mod}\n`);
    await assert.rejects(checkoutRepo(src), /doesn't support this checkout's git layout/, listed);
  }
});

test("a restack whose signatures can't be read is refused", mac, async (t) => {
  const s = stacked(t, { attributes: 'shared.txt merge=union\n' });
  const raw = s.out('cat-file', 'commit', 'feat/child').replace(/\n\n/, '\ngpgsig -----BEGIN SSH SIGNATURE-----\n x\n -----END SSH SIGNATURE-----\n\n');
  s.out('update-ref', 'refs/heads/feat/child', execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: s.repo, input: `${raw}\n`, encoding: 'utf8' }).trim());
  s.out('push', '-q', '-f', 'origin', 'feat/child');
  const plain = async (cwd, args) => { const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; };
  const execGit = async (cwd, args) => (args.includes('--format=raw') ? { code: 128, stdout: '', stderr: 'fatal: broken' } : plain(cwd, args));
  const res = await restackBranch({ repoDir: s.repo, branch: 'feat/child', fromBase: 'feat/parent', intoBase: 'main', tip: s.out('rev-parse', 'feat/child~1'),
    push: true, execGit, execGh: async () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.deepEqual([res.ok, res.todo], [false, "could not read the commits' signatures; rebase it yourself"]);
});

test('a file that a filter takes once its attributes were read is still shown only as a note', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, 'a.md'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'md');
  fs.writeFileSync(path.join(f.root, 'a.md'), 'md secret\n');
  // The attributes change after git said a.md has no filter, before its index entry is written.
  const lstat = fs.lstatSync, file = path.join(f.root, 'a.md');
  fs.lstatSync = (at, ...rest) => { if (at === file) fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.txt filter=x\n*.md filter=x\n'); return lstat(at, ...rest); };
  t.after(() => { fs.lstatSync = lstat; });
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  fs.lstatSync = lstat;
  const seen = fs.readFileSync(path.join(snap.path, 'a.md'), 'utf8');
  assert.match(seen, /This file changed\. Relevo doesn't show it: the "x" filter makes it/);
});

// Folders a filter's attributes name, as git matches them: nothing outside the filter goes missing or stops the snapshot.
test("a second opinion shows a new file in a folder a folder-only attribute names, as accepting would", mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'secret/ filter=x\nvault/ filter=x\n'); fs.mkdirSync(path.join(f.root, 'vault'));
  fs.writeFileSync(path.join(f.root, 'vault/t.md'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'folder');
  for (const name of ['secret/new.md', 'secret/deep/x.md', 'vault/new.md']) { fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true }); fs.writeFileSync(path.join(f.root, name), 'new\n'); }
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  for (const name of ['secret/new.md', 'secret/deep/x.md', 'vault/new.md']) assert.equal(fs.readFileSync(path.join(snap.path, name), 'utf8'), 'new\n', name);
});

test('a second opinion goes through a file deleted in a filtered folder and a filtered folder that is a file now', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o'], ['filter.x.y.clean', 'tr o 0']]);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'secrets filter=x\n*.y filter=x.y\n');
  for (const name of ['secrets/a.md', 'secrets/b.md', 'e.y/s.md']) { fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true }); fs.writeFileSync(path.join(f.root, name), 'one\n'); }
  f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'folders');
  fs.rmSync(path.join(f.root, 'secrets/a.md')); fs.rmSync(path.join(f.root, 'e.y'), { recursive: true }); fs.writeFileSync(path.join(f.root, 'e.y'), 'e secret\n');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.equal(fs.existsSync(path.join(snap.path, 'secrets/a.md')), false);
  assert.equal(fs.readFileSync(path.join(snap.path, 'secrets/b.md'), 'utf8'), 'one\n');
  assert.match(fs.readFileSync(path.join(snap.path, 'e.y'), 'utf8'), /the "x\.y" filter makes it/);
  assert.doesNotMatch(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 }), /e secret/);
});

test('a file in a filtered folder that became a folder adds no filtered file or repository it holds', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'secrets filter=x\n*.txt filter=x\n'); fs.mkdirSync(path.join(f.root, 'secrets'));
  fs.writeFileSync(path.join(f.root, 'secrets/a.md'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'folder');
  fs.rmSync(path.join(f.root, 'secrets/a.md')); fs.mkdirSync(path.join(f.root, 'secrets/a.md'));
  fs.writeFileSync(path.join(f.root, 'secrets/a.md/k.txt'), 'deep secret\n'); fs.writeFileSync(path.join(f.root, 'secrets/a.md/plain.md'), 'plain\n');
  const repo = path.join(f.root, 'secrets/a.md/repo'); f.out(f.base, 'init', '-q', repo);
  f.out(repo, '-c', 'user.name=r', '-c', 'user.email=r@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'r');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.equal(fs.readFileSync(path.join(snap.path, 'secrets/a.md/plain.md'), 'utf8'), 'plain\n');
  assert.match(fs.readFileSync(path.join(snap.path, 'secrets/a.md/k.txt'), 'utf8'), /This file changed/);
  assert.doesNotMatch(f.out(snap.path, 'ls-tree', '-r', 'HEAD'), /^160000 |a\.md\/repo/m);
  assert.doesNotMatch(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 }), /deep secret/);
});

test('a name that differs from a filtered one by a carriage return is taken as itself', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'k.txt filter=x\n'); fs.writeFileSync(path.join(f.root, 'k.txt'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'k');
  fs.writeFileSync(path.join(f.root, 'k.txt'), 'k secret\n'); fs.writeFileSync(path.join(f.root, 'k.txt\r'), 'harmless\n');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.match(fs.readFileSync(path.join(snap.path, 'k.txt'), 'utf8'), /This file changed/);
  assert.equal(fs.readFileSync(path.join(snap.path, 'k.txt\r'), 'utf8'), 'harmless\n');
  assert.doesNotMatch(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 }), /k secret/);
});

test('a folder that is a link now is taken as the link, never read through', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'secrets/** filter=x\n');
  for (const name of ['secrets/k.txt', 'docs/k.txt']) { fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true }); fs.writeFileSync(path.join(f.root, name), 'one\n'); }
  f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'docs');
  fs.writeFileSync(path.join(f.root, 'secrets/k.txt'), 'linked secret\n'); fs.rmSync(path.join(f.root, 'docs'), { recursive: true }); fs.symlinkSync('secrets', path.join(f.root, 'docs'));
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.equal(fs.readlinkSync(path.join(snap.path, 'docs')), 'secrets');
  assert.doesNotMatch(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 }), /linked secret/);
});

for (const [what, attributes, autocrlf] of [['text=auto', '* text=auto\n', null], ['core.autocrlf=true', '', 'true'], ['core.autocrlf=input', '', 'input']]) {
  test(`with ${what}, a second opinion keeps the line endings accepting keeps`, mac, async (t) => {
    const f = setup(t);
    fs.writeFileSync(path.join(f.root, 'c.md'), 'one\r\ntwo\r\n'); fs.writeFileSync(path.join(f.root, 'u.md'), 'plain\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'crlf');
    fs.writeFileSync(path.join(f.root, '.gitattributes'), attributes); if (autocrlf) f.out(f.root, 'config', 'core.autocrlf', autocrlf);
    f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'eol');
    fs.writeFileSync(path.join(f.root, 'u.md'), 'edited\n'); fs.writeFileSync(path.join(f.root, 'n.md'), 'new\r\n');
    const repo = await checkoutRepo(f.root);
    const plain = await snapshotTree(f.root, repo.env), masked = await snapshotTree(f.root, repo.env, null, { mask: true });
    assert.equal(masked, plain, f.out(f.root, 'diff', '--stat', plain, masked));
  });
}

test("with no filter off, a second opinion's tree is the one accepting would commit", mac, async (t) => {
  const f = setup(t), w = (name, body) => { fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true }); fs.writeFileSync(path.join(f.root, name), body); };
  const sub = path.join(f.base, 'sub'); f.out(f.base, 'init', '-q', sub); f.out(sub, '-c', 'user.name=s', '-c', 'user.email=s@example.invalid', 'commit', '-q', '--allow-empty', '-m', 's');
  fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.crlf text eol=crlf\n'); fs.writeFileSync(path.join(f.root, '.gitignore'), '*.log\nkept.log\n');
  for (const name of ['gone.md', 'moved.md', 'run.sh', 'link-target.md', 'dir-to-file/x.md', 'file-to-dir', 'kept.log', 'a\nb.md', '"q.md', 'back\\slash.md']) w(name, `${name}\n`);
  w('w.crlf', 'one\r\ntwo\r\n'); fs.symlinkSync('link-target.md', path.join(f.root, 'link'));
  f.out(f.root, 'add', '-f', '.'); f.out(f.root, 'submodule', 'add', '-q', sub, 'mod'); f.out(f.root, 'commit', '-qm', 'all');
  fs.rmSync(path.join(f.root, 'gone.md')); fs.renameSync(path.join(f.root, 'moved.md'), path.join(f.root, 'renamed.md'));
  fs.chmodSync(path.join(f.root, 'run.sh'), 0o755); fs.rmSync(path.join(f.root, 'link')); fs.symlinkSync('renamed.md', path.join(f.root, 'link'));
  fs.symlinkSync('nowhere', path.join(f.root, 'dangling'));
  fs.rmSync(path.join(f.root, 'dir-to-file'), { recursive: true }); w('dir-to-file', 'file now\n');
  fs.rmSync(path.join(f.root, 'file-to-dir')); w('file-to-dir/inner.md', 'inner\n');
  w('kept.log', 'tracked and ignored, edited\n'); w('new.log', 'ignored\n'); w('new\nline.md', 'odd\n'); w('n.crlf', 'a\r\nb\r\n');
  const nested = path.join(f.root, 'nested'); f.out(f.base, 'init', '-q', nested); w('nested/f.md', 'f\n');
  const repo = await checkoutRepo(f.root);
  const plain = await snapshotTree(f.root, repo.env), masked = await snapshotTree(f.root, repo.env, null, { mask: true });
  assert.equal(masked, plain, f.out(f.root, 'diff', '--stat', plain, masked));
  assert.match(f.out(f.root, 'ls-tree', '-r', masked), /^160000 commit [0-9a-f]+\tmod$/m);
});

test('a second opinion of a checkout with 20,000 filtered files goes through', mac, async (t) => {
  const f = setup(t), big = path.join(f.root, 'big/a-folder-with-a-rather-long-name');
  fs.mkdirSync(big, { recursive: true }); fs.writeFileSync(path.join(f.root, 'big/.gitattributes'), '*.dat filter=y\n');
  for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(big, `file-number-${String(i).padStart(5, '0')}.dat`), `${i}\n`);
  // Committed before the filter is named, so that adding them runs no program.
  f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'many'); f.out(f.root, 'config', 'filter.y.clean', 'cat');
  fs.writeFileSync(path.join(big, 'file-number-00007.dat'), 'seven secret\n');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.match(fs.readFileSync(path.join(snap.path, 'big/a-folder-with-a-rather-long-name/file-number-00007.dat'), 'utf8'), /This file changed/);
  assert.equal(fs.readFileSync(path.join(snap.path, 'big/a-folder-with-a-rather-long-name/file-number-00008.dat'), 'utf8'), '8\n');
});

test('a filtered file that became a folder shows what the folder holds, but no filtered file or repository in it', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.writeFileSync(path.join(f.root, 'x.txt'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'file');
  fs.rmSync(path.join(f.root, 'x.txt')); fs.mkdirSync(path.join(f.root, 'x.txt')); fs.writeFileSync(path.join(f.root, 'x.txt/inner.md'), 'inner\n');
  fs.writeFileSync(path.join(f.root, 'x.txt/deep.txt'), 'folder secret\n');
  const repo = path.join(f.root, 'x.txt/repo'); f.out(f.base, 'init', '-q', repo); fs.writeFileSync(path.join(repo, 'r.md'), 'r\n');
  f.out(repo, '-c', 'user.name=r', '-c', 'user.email=r@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'r');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.equal(fs.readFileSync(path.join(snap.path, 'x.txt/inner.md'), 'utf8'), 'inner\n');
  assert.match(fs.readFileSync(path.join(snap.path, 'x.txt/deep.txt'), 'utf8'), /This file changed/);
  assert.doesNotMatch(f.out(snap.path, 'ls-tree', '-r', 'HEAD'), /^160000 |x\.txt\/repo/m);
  assert.doesNotMatch(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 }), /folder secret/);
});

test('a second opinion takes a file whose folder is a file now as gone', mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.mkdirSync(path.join(f.root, 'd')); fs.writeFileSync(path.join(f.root, 'd/s.txt'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'folder');
  fs.rmSync(path.join(f.root, 'd'), { recursive: true }); fs.writeFileSync(path.join(f.root, 'd'), 'now a file\n');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  assert.equal(fs.readFileSync(path.join(snap.path, 'd'), 'utf8'), 'now a file\n');
});

test("a second opinion leaves out files filtered by a subfolder's attributes and by the repository's own", mac, async (t) => {
  const f = setup(t); configs(f, [['filter.x.clean', 'tr o 0'], ['filter.x.smudge', 'tr 0 o']]);
  fs.mkdirSync(path.join(f.root, 'sub')); fs.writeFileSync(path.join(f.root, 'sub/.gitattributes'), '*.dat filter=x\n');
  fs.writeFileSync(path.join(f.root, '.git/info/attributes'), '*.bin filter=x\n');
  fs.writeFileSync(path.join(f.root, 'sub/b.dat'), 'one\n'); fs.writeFileSync(path.join(f.root, 'c.bin'), 'one\n'); f.out(f.root, 'add', '.'); f.out(f.root, 'commit', '-qm', 'attrs');
  fs.writeFileSync(path.join(f.root, 'sub/b.dat'), 'dat secret\n'); fs.writeFileSync(path.join(f.root, 'c.bin'), 'bin secret\n');
  fs.writeFileSync(path.join(f.root, 'sub/n.dat'), 'new dat secret\n'); fs.writeFileSync(path.join(f.root, 'n.bin'), 'new bin secret\n');
  const snap = await prepareSnapshotReview({ root: f.root, home: f.home });
  for (const name of ['sub/b.dat', 'c.bin', 'sub/n.dat', 'n.bin']) assert.match(fs.readFileSync(path.join(snap.path, name), 'utf8'), /This file changed/, name);
  assert.doesNotMatch(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch', '--unordered'], { cwd: f.root, encoding: 'latin1', maxBuffer: 1 << 28 }), /secret/);
});
