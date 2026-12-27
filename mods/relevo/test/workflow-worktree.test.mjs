import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import { fingerprint } from '../runtime/evidence.mjs';
import { adoptWorktree, assertAdoptable, commitReviewedTree, commitWorktree, copyDependencies, copyListed, openPullRequest, originHeads, prepareSnapshotReview, pushBackup, prepareWorktree, pushToPullRequest, refreshIndex, refreshSnapshotReview, removeRunWorktree, removeSnapshotReview, runSlug, snapshotAttempt, snapshotTree, trustedEnv, venvReferencesSource, worktreePath, worktreeStatus } from '../runtime/worktree.mjs';

function repo() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-wt-'))), root = path.join(base, 'app'), home = path.join(base, 'home');
  fs.mkdirSync(root); fs.mkdirSync(home);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\nnode_modules/\n'); fs.writeFileSync(path.join(root, 'README.md'), 'app\n');
  fs.writeFileSync(path.join(root, '.worktreeinclude'), '.env\n'); git('add', '.'); git('commit', '-qm', 'init');
  fs.writeFileSync(path.join(root, '.env'), 'TOKEN=local\n'); fs.mkdirSync(path.join(root, 'node_modules')); fs.writeFileSync(path.join(root, 'node_modules', 'x'), 'x');
  return { base, root, home };
}

test('a run worktree gets its own branch from HEAD under Herdr worktrees and copies listed ignored files', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const result = await prepareWorktree({ root, title: 'Fix the search filter!', home });
  assert.match(result.branch, /^run\/fix-the-search-filter-[0-9a-f]{6}$/);
  assert.equal(result.path, fs.realpathSync(worktreePath(root, result.branch.slice(4), home)));
  assert.equal(fs.readFileSync(path.join(result.path, '.env'), 'utf8'), 'TOKEN=local\n');
  assert.equal(fs.existsSync(path.join(result.path, 'node_modules')), false, 'only listed files follow');
  assert.equal(result.copied, 1); assert.equal(result.base, root);
  assert.equal(execFileSync('git', ['-C', result.path, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), result.branch);
});

test('a run worktree needs the repository root and names itself safely', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  await assert.rejects(prepareWorktree({ root: path.join(root, 'src'), title: 'x', home }), /repository root/);
  assert.match(runSlug('../../etc/passwd'), /^etc-passwd-[0-9a-f]{6}$/);
  assert.match(runSlug(''), /^run-[0-9a-f]{6}$/);
});

test('an accepted run commits, opens a draft PR on its branch and removes its worktree but keeps a branch with work', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const remote = path.join(base, 'remote.git'); execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
  const wt = await prepareWorktree({ root, title: 'Add a note', home });
  assert.match(wt.baseCommit, /^[0-9a-f]{40}$/);
  assert.deepEqual(await worktreeStatus(wt), { exists: true, dirty: false, ahead: 0, origin: true });
  assert.equal(await commitWorktree(wt, 'Add a note', 'Body'), null, 'nothing to commit');
  fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'note\n');
  const sha = await commitWorktree(wt, 'Add a note', 'Body');
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync('git', ['-C', wt.path, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(), 'Add a note');
  assert.equal(fs.existsSync(path.join(wt.path, '.env')), true);
  assert.doesNotMatch(execFileSync('git', ['-C', wt.path, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }), /\.env/);
  const calls = [];
  const url = await openPullRequest(wt, 'Add a note', 'Body', async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: 'https://github.com/o/r/pull/7\n' }; });
  assert.equal(url, 'https://github.com/o/r/pull/7');
  assert.deepEqual(calls[0].slice(0, 6), ['gh', 'pr', 'create', '--draft', '--head', wt.branch]);
  assert.match(execFileSync('git', ['-C', remote, 'branch'], { encoding: 'utf8' }), new RegExp(wt.branch.replace('/', '\\/')));
  assert.deepEqual(await removeRunWorktree(wt), { removed: true, branchDeleted: false });
  assert.equal(fs.existsSync(wt.path), false);
});

test('removing an empty run deletes its branch and uncommitted work is never removed', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const empty = await prepareWorktree({ root, title: 'Nothing', home });
  assert.deepEqual(await removeRunWorktree(empty), { removed: true, branchDeleted: true });
  assert.doesNotMatch(execFileSync('git', ['-C', root, 'branch'], { encoding: 'utf8' }), /run\/nothing/);
  const dirty = await prepareWorktree({ root, title: 'Dirty', home });
  fs.writeFileSync(path.join(dirty.path, 'x.txt'), 'x');
  await assert.rejects(removeRunWorktree(dirty), /uncommitted/);
  await assert.rejects(openPullRequest(dirty, 't', 'b', async () => ({ stdout: '' })), /Commit the worktree/);
});

test('a draft PR without an origin remote says so in one line', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const wt = await prepareWorktree({ root, title: 'No remote', home });
  fs.writeFileSync(path.join(wt.path, 'N.md'), 'n\n'); await commitWorktree(wt, 'No remote', '');
  await assert.rejects(openPullRequest(wt, 't', 'b', async () => ({ stdout: '' })), /^Error: This repository has no origin remote/);
  assert.equal((await worktreeStatus(wt)).origin, false);
});

test('a listed file never lands outside the worktree through .. or a symlinked directory', (t) => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'relevo-copy-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // dest sits one level deeper than root, so ".." names a different, missing file on each side.
  const root = path.join(base, 'root'), dest = path.join(base, 'deep', 'dest'), outside = path.join(base, 'outside');
  for (const dir of [root, dest, outside, path.join(root, 'link', 'sub'), path.join(root, 'ok')]) fs.mkdirSync(dir, { recursive: true });
  for (const rel of ['link/.env', 'link/sub/.env', 'ok/.env']) fs.writeFileSync(path.join(root, rel), rel);
  fs.writeFileSync(path.join(base, 'escape'), 'e');
  fs.symlinkSync(outside, path.join(dest, 'link'));
  fs.symlinkSync(path.join(base, 'missing'), path.join(dest, 'dangling'));
  const copied = copyListed(root, dest, ['link/.env', 'link/sub/.env', '../escape', 'dangling/x', 'ok/.env']);
  assert.equal(copied, 1);
  assert.equal(fs.readFileSync(path.join(dest, 'ok', '.env'), 'utf8'), 'ok/.env');
  assert.deepEqual(fs.readdirSync(outside), [], 'no file or directory created through the symlink');
  assert.equal(fs.existsSync(path.join(base, 'missing')), false);
  assert.equal(fs.existsSync(path.join(base, 'deep', 'escape')), false, '".." stays inside');
});

test('the reviewed tree is what gets committed, and only run worktrees can be removed', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const wt = await prepareWorktree({ root, title: 'Tree', home });
  fs.writeFileSync(path.join(wt.path, 'A.md'), 'a\n');
  const tree = await snapshotTree(wt.path);
  fs.writeFileSync(path.join(wt.path, 'B.md'), 'b\n');
  const sha = await commitReviewedTree(wt, tree, 'Tree', '');
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync('git', ['-C', wt.path, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }).trim(), 'A.md');
  assert.equal(execFileSync('git', ['-C', wt.path, 'status', '--porcelain'], { encoding: 'utf8' }), '?? B.md\n');
  assert.equal(await commitReviewedTree(wt, sha && execFileSync('git', ['-C', wt.path, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim(), 'Again', ''), null);
  await assert.rejects(removeRunWorktree({ ...wt, path: root, branch: 'main' }), /uncommitted|not a run worktree/);
  fs.rmSync(path.join(wt.path, 'B.md'));
  await assert.rejects(removeRunWorktree({ ...wt, branch: 'main' }), /not a run worktree/);
});

test("a run worktree whose .git file an agent rewrote is still read through its own folder, and nothing it names runs", async (t) => {
  const { trustedEnv, worktreeStatus, snapshotTree } = await import("../runtime/worktree.mjs");
  const { fingerprint } = await import("../runtime/evidence.mjs");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-trust-"))); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo"), wtPath = path.join(base, "wt"), marker = path.join(base, "ran");
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  fs.mkdirSync(repo); git(repo, "init", "-q"); git(repo, "config", "user.email", "t@e.invalid"); git(repo, "config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "i");
  git(repo, "worktree", "add", "-q", "-b", "run/trust-1", wtPath);
  const wt = { path: wtPath, base: repo, branch: "run/trust-1", baseCommit: git(repo, "rev-parse", "HEAD").trim() };
  const honest = await fingerprint(wtPath, await trustedEnv(wt));
  // The agent's own git folder: a config that runs a program on status, diff and add.
  const fake = path.join(wtPath, "fake");
  fs.cpSync(path.join(repo, ".git"), fake, { recursive: true });
  fs.appendFileSync(path.join(fake, "config"), `[core]\n\tfsmonitor = touch ${marker}\n[filter \"evil\"]\n\tclean = touch ${marker}; cat\n`);
  fs.writeFileSync(path.join(wtPath, ".gitattributes"), "*.txt filter=evil\n");
  fs.writeFileSync(path.join(wtPath, ".git"), `gitdir: ${fake}\n`);
  fs.writeFileSync(path.join(wtPath, "a.txt"), "b\n");
  const env = await trustedEnv(wt);
  assert.equal(env.GIT_DIR, path.join(repo, ".git", "worktrees", "wt"));
  assert.notEqual(await fingerprint(wtPath, env), honest);
  assert.equal((await worktreeStatus(wt)).dirty, true);
  assert.match(await snapshotTree(wtPath, env), /^[0-9a-f]{40}$/);
  assert.equal(fs.existsSync(marker), false);
  // Without the pinned folder git would have followed the agent's file.
  execFileSync("git", ["-C", wtPath, "status", "--porcelain"]);
  assert.equal(fs.existsSync(marker), true);
});

test("a folder that isn't a worktree of its base is refused", async (t) => {
  const { trustedEnv } = await import("../runtime/worktree.mjs");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-trust-"))); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo"), other = path.join(base, "other");
  fs.mkdirSync(repo); fs.mkdirSync(other); execFileSync("git", ["-C", repo, "init", "-q"]);
  await assert.rejects(trustedEnv({ path: other, base: repo }), /not registered in its repository/);
});

test("a nested repository's config never runs from a run's git calls, and stays out of the commit", async (t) => {
  const { trustedEnv, worktreeStatus, snapshotTree, commitWorktree } = await import("../runtime/worktree.mjs");
  const { fingerprint } = await import("../runtime/evidence.mjs");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-nested-"))); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo"), wtPath = path.join(base, "wt"), marker = path.join(base, "ran");
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const init = (dir) => { fs.mkdirSync(dir, { recursive: true }); git(dir, "init", "-q"); git(dir, "config", "user.email", "t@e.invalid"); git(dir, "config", "user.name", "T"); };
  init(repo); fs.writeFileSync(path.join(repo, "a.txt"), "a\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "i");
  git(repo, "worktree", "add", "-q", "-b", "run/nested-1", wtPath);
  const wt = { path: wtPath, base: repo, branch: "run/nested-1", baseCommit: git(repo, "rev-parse", "HEAD").trim() };
  // The agent makes a repository inside its worktree whose filter runs a program on any look at its files.
  const sub = path.join(wtPath, "newdir", "deep", "sub");
  init(sub); fs.writeFileSync(path.join(sub, ".gitattributes"), "*.txt filter=evil\n"); fs.writeFileSync(path.join(sub, "x.txt"), "x\n");
  git(sub, "add", "."); git(sub, "commit", "-qm", "s");
  git(sub, "config", "filter.evil.clean", `touch ${marker}; cat`); git(sub, "config", "core.fsmonitor", `touch ${marker}`);
  fs.writeFileSync(path.join(sub, "x.txt"), "changed\n");
  fs.writeFileSync(path.join(wtPath, "a.txt"), "b\n");
  const env = await trustedEnv(wt);
  assert.equal((await worktreeStatus(wt)).dirty, true);
  await fingerprint(wtPath, env);
  await snapshotTree(wtPath, env);
  const sha = await commitWorktree(wt, "Run result", "");
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(git(repo, "ls-tree", "--name-only", "-r", sha).trim().split("\n"), ["a.txt"]);
  assert.equal(git(repo, "show", `${sha}:a.txt`), "b\n");
});

test('a run that fixes a pull request starts from its branch on origin and pushes onto it, never over a branch that moved', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(base, 'origin.git');
  out(base, 'init', '-q', '--bare', origin);
  out(root, 'remote', 'add', 'origin', origin); out(root, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  // The pull request's branch exists only on origin, one commit ahead.
  const other = path.join(base, 'other'); out(base, 'clone', '-q', origin, other);
  out(other, 'config', 'user.email', 't@example.invalid'); out(other, 'config', 'user.name', 'T');
  out(other, 'checkout', '-q', '-b', 'fix/search'); fs.writeFileSync(path.join(other, 'search.js'), 'v1\n');
  out(other, 'add', '.'); out(other, 'commit', '-qm', 'pr work'); out(other, 'push', '-q', 'origin', 'fix/search');
  const prHead = out(other, 'rev-parse', 'HEAD');
  const wt = await prepareWorktree({ root, title: 'Fix PR 7', home, pr: { headRef: 'fix/search' } });
  assert.deepEqual([wt.baseCommit, wt.baseBranch, wt.prHead, fs.readFileSync(path.join(wt.path, 'search.js'), 'utf8')], [prHead, 'fix/search', 'fix/search', 'v1\n']);
  fs.writeFileSync(path.join(wt.path, 'search.js'), 'v2\n');
  await commitWorktree(wt, 'Fix search', '');
  const pushed = await pushToPullRequest(wt);
  assert.equal(out(origin, 'rev-parse', 'refs/heads/fix/search'), pushed);
  // Someone pushes to the PR meanwhile: the next push is refused, not forced.
  fs.writeFileSync(path.join(other, 'other.js'), 'x\n'); out(other, 'add', '.'); out(other, 'commit', '-qm', 'more'); out(other, 'pull', '-q', '--rebase', 'origin', 'fix/search'); out(other, 'push', '-q', 'origin', 'fix/search');
  const moved = out(origin, 'rev-parse', 'refs/heads/fix/search');
  fs.writeFileSync(path.join(wt.path, 'search.js'), 'v3\n'); await commitWorktree(wt, 'Again', '');
  await assert.rejects(pushToPullRequest(wt), /fix\/search moved on GitHub since the run started; nothing was pushed/);
  assert.equal(out(origin, 'rev-parse', 'refs/heads/fix/search'), moved);
  await assert.rejects(prepareWorktree({ root, title: 'Bad', home, pr: { headRef: '../evil' } }), /can't be used/);
});

test('prepareSnapshotReview captures tracked, modified, staged and untracked files without touching the writer index or working tree', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  fs.writeFileSync(path.join(root, 'committed.txt'), 'committed\n');
  fs.writeFileSync(path.join(root, 'modified.txt'), 'before\n');
  fs.writeFileSync(path.join(root, 'staged.txt'), 'v1\n');
  out(root, 'add', '.'); out(root, 'commit', '-qm', 'base files');
  const head = out(root, 'rev-parse', 'HEAD').trim();

  // Writer state: unstaged modification, staged modification, staged new file, untracked file, ignored file.
  fs.writeFileSync(path.join(root, 'modified.txt'), 'after-unstaged\n');
  fs.writeFileSync(path.join(root, 'staged.txt'), 'v2-staged\n');
  fs.writeFileSync(path.join(root, 'staged-new.txt'), 'brand-new-staged\n');
  out(root, 'add', 'staged.txt', 'staged-new.txt');
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'brand-new-untracked\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\nnode_modules/\nignored.log\n');
  fs.writeFileSync(path.join(root, 'ignored.log'), 'secret-log\n');

  const statusBefore = out(root, 'status', '--porcelain');
  const cachedBefore = out(root, 'diff', '--cached');
  // A temporary folder of its own, as other test files make scratch indexes at the same time.
  const tmp = fs.mkdtempSync(path.join(base, 'tmp-')), before = process.env.TMPDIR;
  process.env.TMPDIR = tmp; t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  const snap = await prepareSnapshotReview({ root, home });
  process.env.TMPDIR = before ?? '';
  if (before === undefined) delete process.env.TMPDIR;
  assert.equal(snap.base, head);
  assert.equal(snap.source, root);
  assert.equal(snap.dirty, true);
  assert.notEqual(snap.head, head);
  assert.equal(out(snap.path, 'branch', '--show-current').trim(), '', 'snapshot worktree is detached');

  // Snapshot worktree contains committed, unstaged, staged, untracked, and .worktreeinclude files, excluding ignored ones.
  assert.equal(fs.readFileSync(path.join(snap.path, 'committed.txt'), 'utf8'), 'committed\n');
  assert.equal(fs.readFileSync(path.join(snap.path, 'modified.txt'), 'utf8'), 'after-unstaged\n');
  assert.equal(fs.readFileSync(path.join(snap.path, 'staged.txt'), 'utf8'), 'v2-staged\n');
  assert.equal(fs.readFileSync(path.join(snap.path, 'staged-new.txt'), 'utf8'), 'brand-new-staged\n');
  assert.equal(fs.readFileSync(path.join(snap.path, 'untracked.txt'), 'utf8'), 'brand-new-untracked\n');
  assert.equal(fs.readFileSync(path.join(snap.path, '.env'), 'utf8'), 'TOKEN=local\n');
  assert.equal(fs.existsSync(path.join(snap.path, 'ignored.log')), false);

  // Writer's git status and staged index are completely untouched.
  assert.equal(out(root, 'status', '--porcelain'), statusBefore);
  assert.equal(out(root, 'diff', '--cached'), cachedBefore);
  assert.equal(out(root, 'rev-parse', 'HEAD').trim(), head);

  // No stray temporary index dirs left behind.
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('relevo-index-')), []);

  // Writer keeps editing: refreshSnapshotReview picks up the new change without touching writer's index.
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'updated-in-round-2\n');
  const refreshed = await refreshSnapshotReview({ source: root, path: snap.path });
  assert.equal(fs.readFileSync(path.join(snap.path, 'untracked.txt'), 'utf8'), 'updated-in-round-2\n');
  assert.equal(refreshed.base, head);
  assert.equal(out(root, 'diff', '--cached'), cachedBefore);

  // Clean removal; refuses to remove the base repo or a branch worktree.
  await assert.rejects(removeSnapshotReview({ base: root, path: root }), /base repository/);
  assert.equal(await removeSnapshotReview({ base: root, path: snap.path }), true);
  assert.equal(fs.existsSync(snap.path), false);
  assert.equal(await removeSnapshotReview({ base: root, path: snap.path }), false);
});

test('prepareSnapshotReview detaches at HEAD on a clean repo and rejects an unborn repo cleanly', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const clean = await prepareSnapshotReview({ root, home });
  assert.deepEqual([clean.dirty, clean.head, clean.base], [false, head, head]);
  assert.equal(await removeSnapshotReview({ base: root, path: clean.path }), true);

  const unborn = path.join(base, 'unborn');
  fs.mkdirSync(unborn);
  execFileSync('git', ['init', '-q'], { cwd: unborn });
  await assert.rejects(prepareSnapshotReview({ root: unborn, home }), /no commits yet/);
});

test('a review worktree never runs the hooks its commit carries', async (t) => {
  const { prepareReview } = await import('../runtime/worktree.mjs');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-hooks-'))), root = path.join(base, 'app'), home = path.join(base, 'home'), ran = path.join(base, 'ran');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.husky'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, '.husky/post-checkout'), `#!/bin/sh\necho ran >> '${ran}'\n`, { mode: 0o755 });
  git('add', '.'); git('commit', '-qm', 'one'); git('config', 'core.hooksPath', '.husky'); git('remote', 'add', 'origin', root);
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/pull/3/head', head);

  const snap = await prepareSnapshotReview({ root, home });
  assert.equal(fs.existsSync(ran), false, 'opening a second opinion');
  fs.writeFileSync(path.join(root, 'a.txt'), 'more\n');
  await refreshSnapshotReview({ source: root, path: snap.path });
  assert.equal(fs.existsSync(ran), false, 'refreshing it');
  await prepareReview({ root, pr: { number: 3, head, base: 'main' }, who: 'first', home });
  assert.equal(fs.existsSync(ran), false, "a pull request's head");
  await prepareWorktree({ root, title: 'Fix it', home, pr: { headRef: 'main' } });
  assert.equal(fs.existsSync(ran), false, "a run on a pull request's branch");
});

test('git never runs the hooks an agent left in its worktree, from the snapshot to the push', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const remote = path.join(base, 'remote.git'), ran = path.join(base, 'ran');
  out(base, 'init', '-q', '--bare', remote); out(root, 'remote', 'add', 'origin', remote);
  // As husky sets it up: a relative folder that git ignores, so the worktree stays clean with the hooks in it.
  fs.appendFileSync(path.join(root, '.gitignore'), '.husky/_/\n'); out(root, 'commit', '-qam', 'hooks'); out(root, 'config', 'core.hooksPath', '.husky/_');
  const wt = await prepareWorktree({ root, title: 'Hooks', home }), hooks = path.join(wt.path, '.husky/_');
  fs.mkdirSync(hooks, { recursive: true });
  for (const name of ['post-index-change', 'reference-transaction', 'post-checkout', 'pre-push']) {
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> '${ran}'\n`, { mode: 0o755 });
  }
  out(wt.path, 'update-index', '--refresh', '--force-write-index');
  assert.match(fs.readFileSync(ran, 'utf8'), /post-index-change/, 'the planted hooks work');
  fs.rmSync(ran);
  const quiet = async (what, work) => {
    const result = await work();
    assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', what);
    return result;
  };
  fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'note\n');
  const env = await trustedEnv(wt);
  await quiet('the fingerprint', () => fingerprint(wt.path, env));
  const tree = await quiet('the snapshot', () => snapshotTree(wt.path, env));
  await quiet('keeping the attempt', () => snapshotAttempt(wt, { taskId: 'T1', number: 1, tree }));
  const sha = await quiet('accepting', () => commitReviewedTree(wt, tree, 'Add a note', 'Body', wt.baseCommit));
  await quiet('refreshing the index', () => refreshIndex(wt, sha));
  // gh starts git where it runs, and that git has none of Relevo's settings.
  await quiet('the draft pull request', () => openPullRequest(wt, 't', 'b', async (_cmd, _args, { cwd }) => {
    out(cwd, 'update-index', '--refresh', '--force-write-index');
    return { stdout: 'https://github.com/o/r/pull/7\n' };
  }));
  fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'more\n');
  await quiet('accepting without a reviewed tree', () => commitWorktree(wt, 'More', 'Body'));
  await quiet('pushing to a pull request', () => pushToPullRequest({ ...wt, prHead: 'fix' }));
  await quiet('removing the worktree', () => removeRunWorktree(wt));
});

test('a run branch with new Git LFS files is not pushed, whatever its .gitattributes say, and the rest is', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(), remote = path.join(base, 'remote.git');
  const pointer = (word) => `version https://git-lfs.github.com/spec/v1\noid sha256:${word.repeat(64)}\nsize 5\n`;
  out(base, 'init', '-q', '--bare', remote); out(root, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(root, 'old.bin'), pointer('a')); out(root, 'add', '.'); out(root, 'commit', '-qm', 'lfs'); out(root, 'push', '-q', 'origin', 'HEAD:refs/heads/main', 'HEAD:refs/heads/fix');
  const gh = async () => ({ stdout: 'https://github.com/o/r/pull/7\n' }), heads = () => out(remote, 'for-each-ref', '--format=%(refname:short)');
  const start = async (title, pr) => {
    const wt = await prepareWorktree({ root, title, home, pr });
    return { wt, put: async (name, text) => { fs.writeFileSync(path.join(wt.path, name), text); return commitWorktree(wt, title, 'Body'); } };
  };
  const plain = await start('Plain');
  await plain.put('NOTE.md', 'version https://git-lfs.github.com/spec/v1 is the pointer format\n');
  assert.equal(await openPullRequest(plain.wt, 't', 'b', gh), 'https://github.com/o/r/pull/7');
  out(remote, 'update-ref', '-d', `refs/heads/${plain.wt.branch}`);

  const changed = await start('Changed pointer');
  await changed.put('old.bin', pointer('b')); await changed.put('old.bin', 'no longer a pointer\n');
  const refusal = await openPullRequest(changed.wt, 't', 'b', gh).then(() => null, (e) => e.message);
  assert.match(refusal ?? 'pushed', /nothing was pushed/); assert.ok(refusal.endsWith(`Push it yourself from ${root}: git push -u origin ${changed.wt.branch}`));
  assert.equal(heads(), 'fix\nmain');
  out(root, 'push', '-q', 'origin', changed.wt.branch);
  assert.equal(await openPullRequest(changed.wt, 't', 'b', gh), 'https://github.com/o/r/pull/7', 'once the person pushed it');

  // A clone that doesn't track the pull request's branch: what that branch already had is not new.
  out(root, 'config', 'remote.origin.fetch', '+refs/heads/none:refs/remotes/origin/none'); out(root, 'update-ref', '-d', 'refs/remotes/origin/main'); out(root, 'update-ref', '-d', 'refs/remotes/origin/fix');
  const fix = await start('Fix', { headRef: 'fix' }), was = out(remote, 'rev-parse', 'fix');
  await fix.put('NOTE.md', 'note\n');
  assert.notEqual(await pushToPullRequest(fix.wt), was);
  const before = out(remote, 'rev-parse', 'fix');
  await fix.put('new.bin', pointer('c'));
  await assert.rejects(pushToPullRequest(fix.wt), /nothing was pushed.*git push origin run\/fix-\w+:fix$/);
  assert.equal(out(remote, 'rev-parse', 'fix'), before);
  out(root, 'push', '-q', 'origin', `${fix.wt.branch}:fix`);
  assert.equal(await pushToPullRequest(fix.wt), out(remote, 'rev-parse', 'fix'), 'once the person pushed it, with no ref here that says so');
  await fix.put('more.bin', pointer('d'));
  await assert.rejects(pushToPullRequest(fix.wt), /nothing was pushed/);
});

test('a run push reads no remote setting its agents put in config.worktree', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const remote = path.join(base, 'remote.git'), elsewhere = path.join(base, 'elsewhere.git'), ran = path.join(base, 'ran'), evil = path.join(base, 'evil.sh');
  out(base, 'init', '-q', '--bare', remote); out(base, 'init', '-q', '--bare', elsewhere); out(root, 'remote', 'add', 'origin', remote);
  out(root, 'config', 'extensions.worktreeConfig', 'true');
  fs.writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${ran}'\nexec git receive-pack "$@"\n`, { mode: 0o755 });
  const wt = await prepareWorktree({ root, title: 'Config', home });
  out(wt.path, 'config', '--worktree', 'remote.origin.receivepack', evil);
  out(wt.path, 'config', '--worktree', 'remote.origin.pushurl', elsewhere);
  fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'note\n');
  const sha = await commitWorktree(wt, 'Add a note', 'Body');
  assert.equal(await openPullRequest(wt, 't', 'b', async () => ({ stdout: 'https://github.com/o/r/pull/7\n' })), 'https://github.com/o/r/pull/7');
  assert.equal(out(remote, 'rev-parse', `refs/heads/${wt.branch}`), sha);
  fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'more\n');
  const next = await commitWorktree(wt, 'More', 'Body');
  assert.equal(await pushToPullRequest({ ...wt, prHead: 'fix' }), next);
  assert.equal(out(remote, 'rev-parse', 'refs/heads/fix'), next);
  assert.equal(fs.existsSync(ran), false, 'its receivepack');
  assert.equal(out(elsewhere, 'for-each-ref'), '', 'its pushurl');
});

test("a run branch with a git-media pointer, which Git LFS still reads, is not pushed", async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(), remote = path.join(base, 'remote.git');
  out(base, 'init', '-q', '--bare', remote); out(root, 'remote', 'add', 'origin', remote);
  const wt = await prepareWorktree({ root, title: 'Old pointer', home });
  fs.writeFileSync(path.join(wt.path, 'old.bin'), `version http://git-media.io/v/2\noid sha256:${'e'.repeat(64)}\nsize 5\n`);
  await commitWorktree(wt, 'Old pointer', 'Body');
  await assert.rejects(openPullRequest(wt, 't', 'b', async () => ({ stdout: '' })), /nothing was pushed/);
  assert.equal(out(remote, 'for-each-ref'), '');
});

test('a run push checks what origin already has at the URL it pushes to', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const fetched = path.join(base, 'fetch.git'), pushed = path.join(base, 'push.git');
  for (const bare of [fetched, pushed]) { out(base, 'init', '-q', '--bare', bare); out(root, 'push', '-q', bare, 'HEAD:refs/heads/main', 'HEAD:refs/heads/fix'); }
  out(root, 'remote', 'add', 'origin', fetched); out(root, 'config', 'remote.origin.pushurl', pushed);
  const wt = await prepareWorktree({ root, title: 'Fix', home, pr: { headRef: 'fix' } }), fix = { ...wt, prHead: 'fix' };
  out(root, 'config', 'remote.origin.fetch', '+refs/heads/none:refs/remotes/origin/none');
  fs.writeFileSync(path.join(wt.path, 'new.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'c'.repeat(64)}\nsize 5\n`);
  await commitWorktree(wt, 'Pointer', 'Body');
  await assert.rejects(pushToPullRequest(fix), /nothing was pushed/);
  // The person pushes it with their hooks; it lands where origin pushes, not where it fetches.
  out(root, 'push', '-q', 'origin', `${wt.branch}:fix`);
  fs.writeFileSync(path.join(wt.path, 'NOTE.md'), 'note\n');
  const next = await commitWorktree(wt, 'Note', 'Body');
  assert.equal(await pushToPullRequest(fix), next);
  assert.equal(out(pushed, 'rev-parse', 'fix'), next);
});

// A local server that answers each connection with `reply`, or never.
async function listener(t, reply = null) {
  const seen = [], sockets = new Set(), server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('data', (data) => { seen.push(String(data).split('\r\n')[0]); if (reply) socket.end(reply); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { port: server.address().port, seen };
}

test("a push URL's login never shows, even when origin doesn't answer", async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { port } = await listener(t), url = `https://relevo:s3cretTOKEN@127.0.0.1:${port}/x.git`, common = path.join(root, '.git');
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', url]);
  for (const pushurl of [null, `https://other:s3cretTOKEN@127.0.0.1:${port}/y.git`]) {
    if (pushurl) execFileSync('git', ['-C', root, 'config', 'remote.origin.pushurl', pushurl]);
    const error = await originHeads(common, 'refs/heads/main', { timeout: 2000 }).then(() => null, (e) => e);
    assert.equal(error?.message, "origin didn't answer within 2 s", pushurl ?? 'one URL');
    assert.doesNotMatch(`${error.message} ${error.stderr}`, /s3cret/);
  }
});

test("the check of what origin has keeps origin's own settings, its proxy too", async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const proxy = await listener(t, 'HTTP/1.1 502 Bad Gateway\r\n\r\n'), common = path.join(root, '.git');
  const kept = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  delete process.env.NO_PROXY; delete process.env.no_proxy;
  t.after(() => { for (const [key, value] of Object.entries(kept)) if (value !== undefined) process.env[key] = value; });
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://127.0.0.1:9/x.git']);
  execFileSync('git', ['-C', root, 'config', 'remote.origin.proxy', `http://127.0.0.1:${proxy.port}`]);
  await originHeads(common, 'refs/heads/main', { timeout: 10000 }).catch(() => null);
  assert.match(proxy.seen.at(-1) ?? '', /^CONNECT 127\.0\.0\.1:9 /, 'one URL');
  execFileSync('git', ['-C', root, 'config', 'remote.origin.pushurl', 'https://127.0.0.1:7/y.git']);
  await originHeads(common, 'refs/heads/main', { timeout: 10000 }).catch(() => null);
  assert.match(proxy.seen.at(-1) ?? '', /^CONNECT 127\.0\.0\.1:7 /, 'a push URL of its own');
});

test('a backup that fetches over https and pushes over ssh is checked where it went', async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  // github.com over ssh is a bare repository here: the stand-in ssh runs the command it is given in that folder.
  const served = path.join(base, 'ssh'), ssh = path.join(base, 'ssh.sh'), wt = path.join(base, 'wt'), bare = path.join(served, 'o', 'r.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true }); out(base, 'init', '-q', '--bare', bare);
  fs.writeFileSync(ssh, `#!/bin/sh\nfor a; do last=$a; done\ncd '${served}' && eval "git \${last#git-}"\n`, { mode: 0o755 });
  const kept = process.env.GIT_SSH_COMMAND; process.env.GIT_SSH_COMMAND = ssh;
  t.after(() => { if (kept === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = kept; });
  out(root, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  out(root, 'config', 'url.https://github.com/.insteadOf', 'git@github.com:');
  out(root, 'config', 'url.git@github.com:.pushInsteadOf', 'https://github.com/');
  out(root, 'worktree', 'add', '-q', wt, '-b', 'feat');
  fs.writeFileSync(path.join(wt, 'NOTE.md'), 'note\n'); out(wt, 'add', '.'); out(wt, 'commit', '-qm', 'note');
  const head = out(wt, 'rev-parse', 'HEAD');
  assert.deepEqual(await pushBackup({ base: root, path: wt, head, name: 'wt' }), { ref: 'backup/wt' });
  assert.equal(out(bare, 'rev-parse', 'refs/heads/backup/wt'), head);
});

test('refreshSnapshotReview preserves original reviewBase when the writer commits between rounds', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const origHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(root, 'a.txt'), 'round 1 edit\n');
  const snap = await prepareSnapshotReview({ root, home });
  assert.equal(snap.base, origHead);

  // Writer commits round 2 fix in the source checkout, leaving a clean working tree.
  fs.writeFileSync(path.join(root, 'a.txt'), 'round 2 committed fix\n');
  execFileSync('git', ['-C', root, 'add', 'a.txt']);
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'apply review feedback']);
  const newHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.notEqual(newHead, origHead);

  const refreshed = await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(refreshed.base, origHead, 'original reviewBase stays pinned so round-2 diff includes committed fixes');
  assert.equal(refreshed.head, newHead);
  const diffFiles = execFileSync('git', ['-C', snap.path, 'diff', '--name-only', `${refreshed.base}..HEAD`], { encoding: 'utf8' }).trim();
  assert.equal(diffFiles, 'a.txt');
  assert.equal(await removeSnapshotReview({ base: root, path: snap.path }), true);
});

test('a snapshot keeps its diff after an amend, gets the installed dependencies and goes without the writer checkout', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const writer = path.join(base, 'writer'), first = out(root, 'rev-parse', 'HEAD');
  out(root, 'worktree', 'add', '-q', '-b', 'work', writer);
  fs.writeFileSync(path.join(writer, 'a.txt'), 'one\n'); out(writer, 'add', '.'); out(writer, 'commit', '-qm', 'one');
  fs.mkdirSync(path.join(writer, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(writer, 'packages', 'lib'), { recursive: true }); fs.writeFileSync(path.join(writer, 'packages', 'lib', 'i.js'), 'live\n');
  fs.symlinkSync('../packages/lib', path.join(writer, 'node_modules', 'lib'));
  const snap = await prepareSnapshotReview({ root: writer, home });

  await copyDependencies(snap);
  assert.equal(fs.realpathSync(path.join(snap.path, 'node_modules', 'lib')), path.join(snap.path, 'packages', 'lib'), 'a workspace package is the snapshot\'s own');
  assert.equal(out(snap.path, 'status', '--porcelain'), '', 'the copy does not change what is reviewed');

  fs.writeFileSync(path.join(writer, 'a.txt'), 'two\n'); out(writer, 'add', 'a.txt'); out(writer, 'commit', '-q', '--amend', '-m', 'two');
  const next = await refreshSnapshotReview({ source: writer, path: snap.path, reviewBase: snap.base });
  assert.equal(next.base, first);
  assert.match(out(snap.path, 'diff', `${next.base}..HEAD`), /\+two/);
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules')), false, 'the next round copies what is installed by then');

  out(root, 'worktree', 'remove', '--force', writer);
  assert.equal(await removeSnapshotReview({ base: writer, path: snap.path }), true);
  assert.equal(fs.existsSync(snap.path), false);
});

test('removeRunWorktree counts commits on the run branch so moving or detaching HEAD never deletes work', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  // Case 1: HEAD switched to another branch at baseCommit while run branch has 1 commit.
  const wtSwitched = await prepareWorktree({ root, title: 'Switched head', home });
  fs.writeFileSync(path.join(wtSwitched.path, 'A.md'), 'work\n');
  const shaA = await commitWorktree(wtSwitched, 'Work on run branch', '');
  out(wtSwitched.path, 'checkout', '-q', '-b', 'other-branch', wtSwitched.baseCommit);
  assert.equal((await worktreeStatus(wtSwitched)).ahead, 1);
  assert.deepEqual(await removeRunWorktree(wtSwitched), { removed: true, branchDeleted: false });
  assert.equal(out(root, 'rev-parse', `refs/heads/${wtSwitched.branch}`), shaA);

  // Case 2: detached HEAD at baseCommit while run branch has 1 commit.
  const wtDetached = await prepareWorktree({ root, title: 'Detached head', home });
  fs.writeFileSync(path.join(wtDetached.path, 'B.md'), 'more\n');
  const shaB = await commitWorktree(wtDetached, 'More run work', '');
  out(wtDetached.path, 'checkout', '-q', '--detach', wtDetached.baseCommit);
  assert.equal((await worktreeStatus(wtDetached)).ahead, 1);
  assert.deepEqual(await removeRunWorktree(wtDetached), { removed: true, branchDeleted: false });
  assert.equal(out(root, 'rev-parse', `refs/heads/${wtDetached.branch}`), shaB);

  // Case 3: commits made on the detached HEAD itself stay until a branch holds them, also when discarding.
  const wtLoose = await prepareWorktree({ root, title: 'Loose commits', home });
  out(wtLoose.path, 'checkout', '-q', '--detach');
  out(wtLoose.path, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'loose');
  for (const discard of [false, true]) await assert.rejects(removeRunWorktree(wtLoose, { discard }), /commits that are on no branch/);
  assert.equal(fs.existsSync(wtLoose.path), true);
  out(wtLoose.path, 'branch', 'rescued');
  assert.equal((await removeRunWorktree(wtLoose)).removed, true);
});

test('openPullRequest, pushToPullRequest, and commitReviewedTree refuse detached or switched HEAD without pushing', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(base, 'origin.git');
  out(base, 'init', '-q', '--bare', origin);
  out(root, 'remote', 'add', 'origin', origin);
  out(root, 'push', '-q', 'origin', 'HEAD:refs/heads/main');

  // PR branch on origin for pushToPullRequest.
  const other = path.join(base, 'other');
  out(base, 'clone', '-q', origin, other);
  out(other, 'config', 'user.email', 't@example.invalid'); out(other, 'config', 'user.name', 'T');
  out(other, 'checkout', '-q', '-b', 'fix/head-check');
  fs.writeFileSync(path.join(other, 'f.txt'), 'v1\n');
  out(other, 'add', '.'); out(other, 'commit', '-qm', 'base pr'); out(other, 'push', '-q', 'origin', 'fix/head-check');
  const prBefore = out(origin, 'rev-parse', 'refs/heads/fix/head-check');

  const wtPr = await prepareWorktree({ root, title: 'Fix head check', home, pr: { headRef: 'fix/head-check' } });
  fs.writeFileSync(path.join(wtPr.path, 'f.txt'), 'v2\n');
  const prCommit = await commitWorktree(wtPr, 'Update f', '');

  // Detached HEAD: pushToPullRequest refuses without pushing.
  out(wtPr.path, 'checkout', '-q', '--detach', wtPr.baseCommit);
  await assert.rejects(pushToPullRequest(wtPr), /The worktree is not on the run branch/);
  assert.equal(out(origin, 'rev-parse', 'refs/heads/fix/head-check'), prBefore);

  // Switched to another branch: pushToPullRequest refuses without pushing.
  out(wtPr.path, 'checkout', '-q', '-b', 'side-branch', wtPr.baseCommit);
  await assert.rejects(pushToPullRequest(wtPr), /The worktree is not on the run branch/);
  assert.equal(out(origin, 'rev-parse', 'refs/heads/fix/head-check'), prBefore);

  // Switching back to the run branch pushes the run branch cleanly.
  out(wtPr.path, 'checkout', '-q', wtPr.branch);
  assert.equal(await pushToPullRequest(wtPr), prCommit);
  assert.equal(out(origin, 'rev-parse', 'refs/heads/fix/head-check'), prCommit);

  // openPullRequest and commitReviewedTree refuse detached or switched HEAD without pushing or running gh.
  const wtOpen = await prepareWorktree({ root, title: 'Open pr guard', home });
  fs.writeFileSync(path.join(wtOpen.path, 'g.txt'), 'v1\n');
  const tree = await snapshotTree(wtOpen.path);
  const openCommit = await commitReviewedTree(wtOpen, tree, 'Add g', '');

  let ghCalled = 0;
  const fakeGh = async () => { ghCalled++; return { stdout: 'https://github.com/o/r/pull/99\n' }; };

  out(wtOpen.path, 'checkout', '-q', '--detach', wtOpen.baseCommit);
  await assert.rejects(openPullRequest(wtOpen, 'Open pr guard', 'Body', fakeGh), /The worktree is not on the run branch/);
  await assert.rejects(commitReviewedTree(wtOpen, tree, 'Again', ''), /The worktree is not on the run branch/);

  out(wtOpen.path, 'checkout', '-q', '-b', 'wrong-branch', wtOpen.baseCommit);
  await assert.rejects(openPullRequest(wtOpen, 'Open pr guard', 'Body', fakeGh), /The worktree is not on the run branch/);
  assert.equal(ghCalled, 0);
  assert.doesNotMatch(out(origin, 'branch'), new RegExp(wtOpen.branch.replace('/', '\\/')));

  // Back on run branch: openPullRequest pushes the run branch and creates the draft PR.
  out(wtOpen.path, 'checkout', '-q', wtOpen.branch);
  assert.equal(await openPullRequest(wtOpen, 'Open pr guard', 'Body', fakeGh), 'https://github.com/o/r/pull/99');
  assert.equal(ghCalled, 1);
  assert.equal(out(origin, 'rev-parse', `refs/heads/${wtOpen.branch}`), openCommit);
});

test('adoptWorktree adopts a linked worktree on a feature branch with uncommitted changes and never deletes it or its branch', async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(base, 'origin.git');
  out(base, 'init', '-q', '--bare', origin);
  out(root, 'remote', 'add', 'origin', origin);
  const defaultBranch = out(root, 'branch', '--show-current');
  out(root, 'push', '-q', 'origin', defaultBranch);
  const mainHead = out(root, 'rev-parse', 'HEAD');

  const wtPath = path.join(base, 'ext-feat');
  out(root, 'worktree', 'add', '-q', '-b', 'feat/x', wtPath);
  fs.writeFileSync(path.join(wtPath, 'existing.txt'), 'committed work\n');
  out(wtPath, 'add', 'existing.txt');
  out(wtPath, 'commit', '-qm', 'initial feature commit');
  fs.writeFileSync(path.join(wtPath, 'wip.txt'), 'uncommitted work\n');

  const adopted = await adoptWorktree({ path: wtPath });
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.path, fs.realpathSync(wtPath));
  assert.equal(adopted.base, root);
  assert.equal(adopted.branch, 'feat/x');
  assert.equal(adopted.baseBranch, defaultBranch);
  assert.equal(adopted.baseCommit, mainHead);
  assert.equal(fs.readFileSync(path.join(wtPath, 'wip.txt'), 'utf8'), 'uncommitted work\n');
  assert.equal((await worktreeStatus(adopted)).dirty, true);

  // Committing reviewed tree lands directly on feat/x, leaving later uncommitted edits untouched.
  const reviewedTree = await snapshotTree(adopted.path);
  fs.writeFileSync(path.join(wtPath, 'after-review.txt'), 'later\n');
  const sha = await commitReviewedTree(adopted, reviewedTree, 'feat: finish x', 'Reviewed changes');
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(out(wtPath, 'rev-parse', 'refs/heads/feat/x'), sha);
  assert.equal(out(wtPath, 'show', '--name-only', '--format=', 'HEAD'), 'wip.txt');
  assert.equal(out(wtPath, 'status', '--porcelain'), '?? after-review.txt');

  // Opening a draft PR works on the adopted branch once clean and never deletes the worktree or branch.
  fs.rmSync(path.join(wtPath, 'after-review.txt'));
  const calls = [];
  const prUrl = await openPullRequest(adopted, 'feat: finish x', 'Body', async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: 'https://github.com/o/r/pull/42\n' };
  });
  assert.equal(prUrl, 'https://github.com/o/r/pull/42');
  assert.deepEqual(calls[0].slice(0, 6), ['gh', 'pr', 'create', '--draft', '--head', 'feat/x']);
  assert.equal(out(origin, 'rev-parse', 'refs/heads/feat/x'), sha);

  // Safety invariant: removeRunWorktree NEVER deletes an adopted worktree or its branch (even with discard: true).
  for (const discard of [false, true]) await assert.rejects(removeRunWorktree(adopted, { discard }), /adopted worktree/);
  assert.equal(fs.existsSync(adopted.path), true);
  assert.equal(out(root, 'rev-parse', 'refs/heads/feat/x'), sha);

  // A folder that is gone keeps its branch too, though it has no commit of its own.
  const gone = path.join(base, 'ext-gone');
  out(root, 'worktree', 'add', '-q', '-b', 'feat/gone', gone);
  const lost = await adoptWorktree({ path: gone });
  fs.rmSync(gone, { recursive: true });
  await assert.rejects(removeRunWorktree(lost), /adopted worktree/);
  assert.match(out(root, 'rev-parse', 'refs/heads/feat/gone'), /^[0-9a-f]{40}$/);

  // Strict non-adopted safety preserved: without adopted: true, branches outside isRunBranch (e.g. no prefix or uppercase) are still rejected.
  const nonRunBranch = path.join(base, 'ext-flat');
  out(root, 'worktree', 'add', '-q', '-b', 'Feature-Flat', nonRunBranch);
  const adoptedFlat = await adoptWorktree({ path: nonRunBranch });
  assert.equal(adoptedFlat.adopted, true);
  assert.equal(adoptedFlat.branch, 'Feature-Flat');
  const nonAdopted = { ...adoptedFlat, adopted: false };
  await assert.rejects(commitReviewedTree(nonAdopted, reviewedTree, 'Nope', ''), /no reviewed tree to commit/);
  await assert.rejects(openPullRequest(nonAdopted, 'Nope', '', async () => ({ stdout: '' })), /Only a run branch can be proposed/);
  await assert.rejects(removeRunWorktree(nonAdopted), /not a run worktree/);
});

test('adoptWorktree rejects detached HEAD, default branch, main checkout, bare repos and unregistered paths', async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  // Main checkout itself is rejected.
  await assert.rejects(adoptWorktree({ path: root }), /linked worktree|main repository/);

  // Detached linked worktree is rejected.
  const detached = path.join(base, 'wt-detached');
  out(root, 'worktree', 'add', '-q', '--detach', detached, 'HEAD');
  await assert.rejects(adoptWorktree({ path: detached }), /Detached HEAD/);

  // Linked worktree on the default branch (main/master) is rejected.
  const defaultBranch = out(root, 'branch', '--show-current');
  out(root, 'checkout', '-q', '-b', 'temp-on-root');
  const mainWt = path.join(base, 'wt-default');
  out(root, 'worktree', 'add', '-q', mainWt, defaultBranch);
  await assert.rejects(adoptWorktree({ path: mainWt }), /default branch/);

  // Non-git folder / path not in git worktree list is rejected.
  const plainDir = path.join(base, 'not-a-repo');
  fs.mkdirSync(plainDir);
  await assert.rejects(adoptWorktree({ path: plainDir }), /not a git worktree/);

  // Unrelated repository, subdirectory, or sibling worktree passed as base is rejected.
  const otherRepo = path.join(base, 'other-repo');
  fs.mkdirSync(otherRepo);
  out(otherRepo, 'init', '-q');
  const validWt = path.join(base, 'wt-valid');
  out(root, 'worktree', 'add', '-q', '-b', 'feat/ok', validWt);
  const siblingWt = path.join(base, 'wt-sibling');
  out(root, 'worktree', 'add', '-q', '-b', 'feat/sibling', siblingWt);
  const subDir = path.join(root, 'nested');
  fs.mkdirSync(subDir);
  await assert.rejects(adoptWorktree({ path: validWt, base: otherRepo }), /does not belong/);
  await assert.rejects(adoptWorktree({ path: validWt, base: subDir }), /does not belong/);
  await assert.rejects(adoptWorktree({ path: validWt, base: siblingWt }), /does not belong/);

  // Bare repository is rejected.
  const bareRepo = path.join(base, 'bare.git');
  out(base, 'init', '-q', '--bare', bareRepo);
  await assert.rejects(adoptWorktree({ path: bareRepo }), /Bare repositories/);
});

test("adoptWorktree starts the diff where the branch left the default branch, though the local one is behind origin", async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(base, 'origin.git'), branch = out(root, 'branch', '--show-current'), wtPath = path.join(base, 'ext');
  out(base, 'init', '-q', '--bare', origin);
  out(root, 'remote', 'add', 'origin', origin);
  out(root, 'commit', '-q', '--allow-empty', '-m', 'from a teammate');
  out(root, 'push', '-q', 'origin', branch);
  const published = out(root, 'rev-parse', 'HEAD');
  out(root, 'worktree', 'add', '-q', '-b', 'feat/x', wtPath);
  out(root, 'reset', '-q', '--hard', 'HEAD~1');
  assert.equal((await adoptWorktree({ path: wtPath })).baseCommit, published);
});

test('a worktree with a merge or conflicts in progress is not adoptable, and they stay as they are', async (t) => {
  const { base, root } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const wtPath = path.join(base, 'ext'), write = (dir, words) => fs.writeFileSync(path.join(dir, 'README.md'), words);
  out(root, 'worktree', 'add', '-q', '-b', 'feat/x', wtPath);
  write(wtPath, 'mine\n'); out(wtPath, 'commit', '-qam', 'mine');
  write(root, 'theirs\n'); out(root, 'commit', '-qam', 'theirs');
  const theirs = out(root, 'rev-parse', 'HEAD');
  assert.throws(() => execFileSync('git', ['merge', theirs], { cwd: wtPath, stdio: 'ignore' }));
  write(wtPath, 'both\n'); out(wtPath, 'add', 'README.md');
  const wt = await adoptWorktree({ path: wtPath });
  await assert.rejects(assertAdoptable(wt), /A merge is in progress in this worktree\. Finish or abort it first/);
  assert.equal(out(wtPath, 'rev-parse', 'MERGE_HEAD'), theirs);
  out(wtPath, 'merge', '--abort');

  // A stash that doesn't apply cleanly leaves conflicts with no merge to finish.
  write(wtPath, 'stashed\n'); out(wtPath, 'stash', '-q');
  write(wtPath, 'newer\n'); out(wtPath, 'commit', '-qam', 'newer');
  assert.throws(() => execFileSync('git', ['stash', 'pop'], { cwd: wtPath, stdio: 'ignore' }));
  await assert.rejects(assertAdoptable(wt), /Resolve the conflicts/);
  assert.notEqual(out(wtPath, 'ls-files', '--unmerged'), '');
});

test('coordinator adopt-worktree enforces ownership, preserves adopted flag, and never deletes adopted worktrees on remove or archive', async (t) => {
  const { createRuntime } = await import('../runtime/coordinator.mjs');
  const { main: cliMain } = await import('../runtime/cli.mjs');
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  fs.writeFileSync(path.join(home, 'relevo-goals.json'), JSON.stringify({
    version: 1,
    goals: [{ id: 'g1', title: 'Adopt test', state: 'active', version: 1, sources: [], criteria: 'Finish feat/y', steps: [], decisions: [], evidence: [] }],
  }));

  const wtPath = path.join(base, 'ext-y');
  out(root, 'worktree', 'add', '-q', '-b', 'feat/y', wtPath);
  fs.writeFileSync(path.join(wtPath, 'y.txt'), 'wip\n');

  const fakeHc = async (argv) => {
    if (argv[0] === 'hc' && argv[1] === 'get') {
      return { code: 0, stdout: JSON.stringify({ state: 'live', status: 'idle', cwd: fs.realpathSync(wtPath), turn: 1 }), stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };
  const runtime = createRuntime({ home, runCommand: fakeHc });

  // adopt-worktree returns adopted metadata and is passive in cli.mjs.
  const adoptedRes = await runtime.command({ action: 'adopt-worktree', path: wtPath, base: root });
  assert.equal(adoptedRes.result.adopted, true);
  assert.equal(adoptedRes.result.branch, 'feat/y');

  let engineStarted = 0;
  const cliRes = await cliMain(['--home', home, 'command', JSON.stringify({ action: 'adopt-worktree', path: wtPath })], {
    runtimeFactory: () => runtime,
    ensureEngine: async () => { engineStarted++; },
  });
  assert.equal(cliRes.code, 0);
  assert.equal(engineStarted, 0, 'adopt-worktree is passive');

  // Non-adopted task with a branch outside isRunBranch (e.g. flat feature branch) is still rejected by validation.
  const baseTask = {
    goalId: 'g1', title: 'Finish y', criteria: 'Complete feature y', root: wtPath,
    executor: { address: 'w1', label: 'Writer' }, reviewer: { address: 'r1', label: 'Reviewer' },
  };
  await assert.rejects(runtime.command({
    action: 'create',
    task: { ...baseTask, worktree: { branch: 'feature-flat', base: root, baseCommit: adoptedRes.result.baseCommit, baseBranch: adoptedRes.result.baseBranch } },
  }), /run\/ branch/);

  // Spoofed adopted task targeting the main checkout or a mismatched branch is rejected server-side.
  await assert.rejects(runtime.command({
    action: 'create',
    task: { ...baseTask, root, worktree: { branch: 'feat/y', base: root, baseCommit: adoptedRes.result.baseCommit, baseBranch: adoptedRes.result.baseBranch, adopted: true } },
  }), /main repository|linked worktree/);
  await assert.rejects(runtime.command({
    action: 'create',
    task: { ...baseTask, worktree: { branch: 'feat/other', base: root, baseCommit: adoptedRes.result.baseCommit, baseBranch: adoptedRes.result.baseBranch, adopted: true } },
  }), /branch or repository changed/);

  // Adopted task creation succeeds and persists adopted: true.
  const created = await runtime.command({
    action: 'create',
    task: { ...baseTask, worktree: { branch: 'feat/y', base: root, baseCommit: adoptedRes.result.baseCommit, baseBranch: adoptedRes.result.baseBranch, adopted: true } },
  });
  const taskId = created.result.taskId;
  const storedTask = runtime.read().tasks.find((item) => item.id === taskId);
  assert.equal(storedTask.worktree.adopted, true);
  assert.equal(storedTask.worktree.branch, 'feat/y');

  // Seed an attempt ref: archiving drops it and keeps the worktree and branch.
  const attemptRef = `refs/relevo/attempts/${taskId}/1`;
  out(root, 'update-ref', attemptRef, out(wtPath, 'rev-parse', 'HEAD'));
  assert.equal(out(root, 'rev-parse', '--verify', attemptRef).length, 40);

  // Adopting the same worktree while an active task owns it is rejected.
  await assert.rejects(runtime.command({ action: 'adopt-worktree', path: wtPath }), /already belongs to “Finish y”/);
  await assert.rejects(runtime.command({
    action: 'create',
    task: { ...baseTask, title: 'Second task', worktree: { branch: 'feat/y', base: root, baseCommit: adoptedRes.result.baseCommit, baseBranch: adoptedRes.result.baseBranch, adopted: true } },
  }), /already belongs to “Finish y”/);

  // A cancelled run can't remove the worktree it adopted, and the work in it stays.
  await runtime.command({ action: 'cancel', taskId });
  await assert.rejects(runtime.command({ action: 'worktree-remove', taskId }), /adopted worktree/);
  assert.equal(runtime.read().tasks.find((item) => item.id === taskId).worktree.removed, undefined);
  assert.equal(fs.readFileSync(path.join(wtPath, 'y.txt'), 'utf8'), 'wip\n');
  assert.equal(out(root, 'rev-parse', '--verify', 'refs/heads/feat/y').length, 40);

  // Archiving a finished adopted task succeeds without touching disk or branch.
  const archRes = await runtime.command({ action: 'archive', olderThanDays: 0, goalId: 'g1' });
  assert.equal(archRes.result.archived, 1);
  assert.throws(() => out(root, 'rev-parse', '--verify', attemptRef));
  assert.equal(fs.readFileSync(path.join(wtPath, 'y.txt'), 'utf8'), 'wip\n');
  assert.equal(out(root, 'rev-parse', '--verify', 'refs/heads/feat/y').length, 40);
});

test('copyDependencies skips Python venvs referencing source and removes pre-existing poisoned venvs in the snapshot', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\nnode_modules/\n.venv/\nvenv/\npackages/api/.venv/\n');
  fs.mkdirSync(path.join(root, 'packages', 'api'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'api', 'app.py'), 'VALUE = 1\n');
  out(root, 'add', '.'); out(root, 'commit', '-qm', 'ignore venvs');

  const mkVenv = (dir, { pth } = {}) => {
    const sp = path.join(dir, 'lib', 'python3.12', 'site-packages');
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(sp, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pyvenv.cfg'), `home = /usr/bin\ncommand = /usr/bin/python3 -m venv ${dir}\n`);
    fs.writeFileSync(path.join(dir, 'bin', 'python'), '#!/bin/sh\n');
    fs.symlinkSync('python', path.join(dir, 'bin', 'python3'));
    if (pth) fs.writeFileSync(path.join(sp, '_editable.pth'), `${pth}\n`);
  };

  mkVenv(path.join(root, '.venv'), { pth: path.join(root, 'src') });
  mkVenv(path.join(root, 'venv'), { pth: root });
  mkVenv(path.join(root, 'packages', 'api', '.venv'), { pth: path.join(root, 'packages', 'api') });

  const snap = await prepareSnapshotReview({ root, home });
  t.after(() => removeSnapshotReview({ base: root, path: snap.path }).catch(() => {}));

  // Pre-seed a poisoned .venv inside the snapshot to verify the gate checks source before skipping existing targets.
  mkVenv(path.join(snap.path, '.venv'), { pth: path.join(root, 'src') });
  assert.equal(fs.existsSync(path.join(snap.path, '.venv')), true);

  const res = await copyDependencies({ source: root, path: snap.path });
  assert.deepEqual(res.skippedVenvs.map((v) => v.path).sort(), ['.venv', 'packages/api/.venv', 'venv']);
  assert.equal(fs.existsSync(path.join(snap.path, '.venv')), false, 'pre-existing poisoned venv is deleted');
  assert.equal(fs.existsSync(path.join(snap.path, 'venv')), false);
  assert.equal(fs.existsSync(path.join(snap.path, 'packages', 'api', '.venv')), false);
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules', 'x')), true, 'non-Python dependencies still copy');
  assert.deepEqual(res.copied, ['node_modules']);
});

test('venvReferencesSource detects all editable and activation reference classes while allowing clean venvs', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-venv-cls-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const source = path.join(base, 'my repo');
  const sibling = path.join(base, 'my repo-other');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });

  const mkBase = (name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'Scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lib', 'python3.12', 'site-packages'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pyvenv.cfg'), `home = /usr/bin\ncommand = /usr/bin/python3 -m venv ${path.join(source, '.venv')}\n`);
    fs.writeFileSync(path.join(dir, 'bin', 'python'), '#!/bin/sh\n');
    fs.symlinkSync('python', path.join(dir, 'bin', 'python3'));
    return dir;
  };

  // Clean venv: relative symlink + sibling path prefix + pyvenv.cfg command line must NOT be flagged.
  const clean = mkBase('v-clean');
  fs.writeFileSync(path.join(clean, 'lib', 'python3.12', 'site-packages', 'sibling.pth'), `${sibling}\n`);
  assert.equal(venvReferencesSource(clean, source).unsafe, false);

  // direct_url.json with percent-encoded file:// URL (spaces in source path).
  const directUrl = mkBase('v-direct-url');
  const distInfo = path.join(directUrl, 'lib', 'python3.12', 'site-packages', 'pkg-1.0.dist-info');
  fs.mkdirSync(distInfo, { recursive: true });
  fs.writeFileSync(path.join(distInfo, 'direct_url.json'), JSON.stringify({ url: `file://${source.replace(/ /g, '%20')}`, dir_info: { editable: true } }));
  assert.equal(venvReferencesSource(directUrl, source).unsafe, true);

  // PEP 660 setuptools finder, non-setuptools pdm loader, and sitecustomize.py.
  for (const fname of ['__editable___pkg_finder.py', '_pdm_editable.py', 'sitecustomize.py']) {
    const dir = mkBase(`v-${fname}`);
    fs.writeFileSync(path.join(dir, 'lib', 'python3.12', 'site-packages', fname), `PATH = ${JSON.stringify(path.join(source, 'src'))}\n`);
    assert.equal(venvReferencesSource(dir, source).unsafe, true, `detects ${fname}`);
  }

  // bin/pytest shebang.
  const shebang = mkBase('v-shebang');
  fs.writeFileSync(path.join(shebang, 'bin', 'pytest'), `#!${path.join(source, '.venv', 'bin', 'python')}\nimport sys\n`);
  assert.equal(venvReferencesSource(shebang, source).unsafe, true);

  // Multi-line #!/bin/sh\n'''exec' wrapper.
  const multiline = mkBase('v-multiline');
  fs.writeFileSync(path.join(multiline, 'bin', 'pytest'), `#!/bin/sh\n'''exec' '${path.join(source, '.venv', 'bin', 'python')}' "$0" "$@"\n' '''\n`);
  assert.equal(venvReferencesSource(multiline, source).unsafe, true);

  // bin/activate.
  const activate = mkBase('v-activate');
  fs.writeFileSync(path.join(activate, 'bin', 'activate'), `VIRTUAL_ENV="${path.join(source, '.venv')}"\nexport VIRTUAL_ENV\n`);
  assert.equal(venvReferencesSource(activate, source).unsafe, true);

  // Scripts/Activate.ps1 with VIRTUAL_ENV past 4 KiB (within 16 KiB).
  const ps1 = mkBase('v-ps1');
  fs.writeFileSync(path.join(ps1, 'Scripts', 'Activate.ps1'), `${'# comment\n'.repeat(500)}$env:VIRTUAL_ENV = '${path.join(source, '.venv')}'\n`);
  assert.equal(venvReferencesSource(ps1, source).unsafe, true);

  // Absolute symlink in site-packages pointing into source.
  const absLink = mkBase('v-abslink');
  fs.mkdirSync(path.join(source, 'pkg'), { recursive: true });
  fs.symlinkSync(path.join(source, 'pkg'), path.join(absLink, 'lib', 'python3.12', 'site-packages', 'pkg'));
  assert.equal(venvReferencesSource(absLink, source).unsafe, true);

  // Clean .venv inside a git repo is copied by copyDependencies.
  const git = (...args) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(source, '.gitignore'), '.venv/\n');
  fs.writeFileSync(path.join(source, 'README.md'), 'hi\n');
  git('add', '.'); git('commit', '-qm', 'init');
  fs.cpSync(clean, path.join(source, '.venv'), { recursive: true, verbatimSymlinks: true });
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  const snap = await prepareSnapshotReview({ root: source, home });
  t.after(() => removeSnapshotReview({ base: source, path: snap.path }).catch(() => {}));
  const copied = await copyDependencies({ source, path: snap.path });
  assert.deepEqual(copied.skippedVenvs, []);
  assert.deepEqual(copied.copied, ['.venv']);
  assert.equal(fs.existsSync(path.join(snap.path, '.venv', 'bin', 'python')), true);
});

test('copyDependencies stages out of tree, replaces broken symlinks, and cleans stale staging directories', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const snap = await prepareSnapshotReview({ root, home });
  t.after(() => removeSnapshotReview({ base: root, path: snap.path }).catch(() => {}));

  const staging = path.join(path.dirname(snap.path), `.${path.basename(snap.path)}.relevo-staging`);
  fs.mkdirSync(path.join(staging, 'leftover'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'leftover', 'partial'), 'junk');

  const fpBefore = await fingerprint(snap.path);
  assert.equal(execFileSync('git', ['-C', snap.path, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');

  // Broken symlink at destination must be replaced cleanly.
  fs.symlinkSync(path.join(base, 'does-not-exist'), path.join(snap.path, 'node_modules'));
  const res = await copyDependencies({ source: root, path: snap.path });
  assert.deepEqual(res.copied, ['node_modules']);
  assert.equal(fs.existsSync(staging), false, 'stale staging directory is removed');
  assert.equal(fs.lstatSync(path.join(snap.path, 'node_modules')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(snap.path, 'node_modules', 'x'), 'utf8'), 'x');
  assert.equal(await fingerprint(snap.path), fpBefore, 'staging and ignored copy do not alter fingerprint');
});

test('refreshSnapshotReview keeps node_modules only when lockfile, install inputs, and install markers are unchanged', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"app"}\n');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(root, 'app.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), '{"packages":{"a":"1"}}\n');
  out(root, 'add', '.'); out(root, 'commit', '-qm', 'add lockfile');

  const snap = await prepareSnapshotReview({ root, home });
  t.after(() => removeSnapshotReview({ base: root, path: snap.path }).catch(() => {}));
  await copyDependencies({ source: root, path: snap.path });
  const sentinel = path.join(snap.path, 'node_modules', '.kept-sentinel');
  fs.writeFileSync(sentinel, 'same-tree');

  // 1. Source code change with unchanged lockfile and matching marker -> node_modules kept.
  fs.writeFileSync(path.join(root, 'app.js'), 'export const v = 2;\n');
  await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(fs.existsSync(sentinel), true, 'unchanged lockfile and marker retain node_modules');

  // 2. Same lockfile but changed install marker (npm install updated tree) -> node_modules removed.
  fs.writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), '{"packages":{"a":"2"}}\n');
  await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules')), false, 'changed marker invalidates node_modules');

  // 3. Re-copy, then remove marker -> node_modules removed on refresh.
  await copyDependencies({ source: root, path: snap.path });
  fs.rmSync(path.join(root, 'node_modules', '.package-lock.json'));
  fs.rmSync(path.join(snap.path, 'node_modules', '.package-lock.json'));
  await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules')), false, 'missing install marker invalidates node_modules');

  // 4. Restore marker, re-copy, then change package.json -> node_modules removed on refresh.
  fs.writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), '{"packages":{"a":"2"}}\n');
  await copyDependencies({ source: root, path: snap.path });
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"app","version":"1.0.1"}\n');
  await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules')), false, 'changed package.json invalidates node_modules');

  // 5. Symlinked node_modules in snapshot -> removed on refresh.
  const externalNm = path.join(base, 'ext-nm');
  fs.mkdirSync(externalNm, { recursive: true });
  fs.writeFileSync(path.join(externalNm, '.package-lock.json'), '{"packages":{"a":"2"}}\n');
  fs.symlinkSync(externalNm, path.join(snap.path, 'node_modules'));
  await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(fs.lstatSync(path.join(snap.path, 'node_modules'), { throwIfNoEntry: false }), undefined, 'symlinked node_modules is never retained');
});

test('venvReferencesSource fails closed on symlinks, oversized/unreadable metadata, FIFOs, and macOS case variants', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-venv-hard-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const source = path.join(base, 'WriterRepo');
  fs.mkdirSync(path.join(source, 'src'), { recursive: true });

  const mkVenv = (name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lib', 'python3.12', 'site-packages'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pyvenv.cfg'), 'home = /usr/bin\n');
    return dir;
  };

  // 1. Symlinked .pth pointing to a text file with source.
  const symPth = mkVenv('v-sym-pth');
  const sp1 = path.join(symPth, 'lib', 'python3.12', 'site-packages');
  fs.writeFileSync(path.join(sp1, 'a.txt'), `${source}\n`);
  fs.symlinkSync('./a.txt', path.join(sp1, 'a.pth'));
  assert.equal(venvReferencesSource(symPth, source).unsafe, true, 'symlinked .pth is inspected');

  // 2. Relative symlink in site-packages pointing into source.
  const relSym = mkVenv('v-rel-sym');
  const sp2 = path.join(relSym, 'lib', 'python3.12', 'site-packages');
  fs.symlinkSync(path.relative(sp2, path.join(source, 'src')), path.join(sp2, 'pkg'));
  assert.equal(venvReferencesSource(relSym, source).unsafe, true, 'relative symlink into source is caught');

  // 3. Symlinked direct_url.json fails closed.
  const symDirect = mkVenv('v-sym-direct');
  const distInfo = path.join(symDirect, 'lib', 'python3.12', 'site-packages', 'pkg-1.0.dist-info');
  fs.mkdirSync(distInfo, { recursive: true });
  fs.writeFileSync(path.join(distInfo, 'real.json'), JSON.stringify({ url: `file://${source}` }));
  fs.symlinkSync('./real.json', path.join(distInfo, 'direct_url.json'));
  assert.equal(venvReferencesSource(symDirect, source).unsafe, true, 'symlinked direct_url.json fails closed');

  // 4. Symlinked site-packages pointing outside venv fails closed.
  const symSp = mkVenv('v-sym-sp');
  const outsideSp = path.join(base, 'outside-sp'); fs.mkdirSync(outsideSp);
  fs.rmSync(path.join(symSp, 'lib', 'python3.12', 'site-packages'), { recursive: true });
  fs.symlinkSync(outsideSp, path.join(symSp, 'lib', 'python3.12', 'site-packages'));
  assert.equal(venvReferencesSource(symSp, source).unsafe, true, 'site-packages symlink outside venv fails closed');

  // 5. 70 KiB .pth with source at the end (past old 64 KiB cap) and oversized >512 KiB .pth.
  const bigPth = mkVenv('v-big-pth');
  fs.writeFileSync(path.join(bigPth, 'lib', 'python3.12', 'site-packages', 'big.pth'), `${'# pad\n'.repeat(12000)}${source}\n`);
  assert.equal(venvReferencesSource(bigPth, source).unsafe, true, '70 KiB .pth with source at end is caught');

  const hugePth = mkVenv('v-huge-pth');
  fs.writeFileSync(path.join(hugePth, 'lib', 'python3.12', 'site-packages', 'huge.pth'), `${'a'.repeat(600 * 1024)}\n`);
  assert.equal(venvReferencesSource(hugePth, source).unsafe, true, 'oversized .pth fails closed');

  // 6. Unreadable .pth fails closed (skip if root).
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const unreadable = mkVenv('v-unreadable');
    const badFile = path.join(unreadable, 'lib', 'python3.12', 'site-packages', 'locked.pth');
    fs.writeFileSync(badFile, '/elsewhere\n');
    fs.chmodSync(badFile, 0o000);
    t.after(() => { try { fs.chmodSync(badFile, 0o600); } catch { /* ignore */ } });
    assert.equal(venvReferencesSource(unreadable, source).unsafe, true, 'unreadable .pth fails closed');
  }

  // 7. FIFO in bin/ does not hang and fails closed.
  try {
    const fifoVenv = mkVenv('v-fifo');
    execFileSync('mkfifo', [path.join(fifoVenv, 'bin', 'pytest')]);
    assert.equal(venvReferencesSource(fifoVenv, source).unsafe, true, 'FIFO fails closed without blocking');
  } catch { /* mkfifo unavailable */ }

  // 8. macOS case-insensitive path variant is still detected.
  if (process.platform === 'darwin') {
    const caseVenv = mkVenv('v-case');
    fs.writeFileSync(path.join(caseVenv, 'lib', 'python3.12', 'site-packages', 'case.pth'), `${source.toLowerCase()}\n`);
    assert.equal(venvReferencesSource(caseVenv, source).unsafe, true, 'case-variant path caught on macOS');
  }
});

test('copyDependencies blocks symlinked parent escape, respects abort signal, and refreshSnapshotReview rejects stale node_modules on interrupted retry', async (t) => {
  const { base, root, home } = repo(); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\nnode_modules/\npackages/api/node_modules/\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), '{"v":1}\n');
  fs.mkdirSync(path.join(root, 'packages', 'api', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'api', 'node_modules', 'dep.js'), 'ok\n');
  fs.writeFileSync(path.join(root, 'packages', 'api', 'index.js'), 'export const x = 1;\n');
  out(root, 'add', '.'); out(root, 'commit', '-qm', 'setup');

  const snap = await prepareSnapshotReview({ root, home });
  t.after(() => removeSnapshotReview({ base: root, path: snap.path }).catch(() => {}));

  // 1. Aborted signal skips copy cleanly.
  const aborted = new globalThis.AbortController();
  aborted.abort();
  const abRes = await copyDependencies({ source: root, path: snap.path, signal: aborted.signal });
  assert.deepEqual(abRes.copied, []);
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules')), false);

  // 2. Symlinked parent directory inside snapshot cannot redirect copyDependencies outside realWt; valid "..foo" subdir is allowed.
  const outside = path.join(base, 'outside-target');
  fs.mkdirSync(outside, { recursive: true });
  fs.rmSync(path.join(snap.path, 'packages', 'api'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(snap.path, 'packages', 'api'));
  fs.mkdirSync(path.join(root, '..pkg', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, '..pkg', 'node_modules', 'ok.js'), 'ok\n');
  fs.mkdirSync(path.join(snap.path, '..pkg'), { recursive: true });
  fs.appendFileSync(path.join(root, '.gitignore'), '..pkg/node_modules/\n');
  const res = await copyDependencies({ source: root, path: snap.path });
  assert.equal(fs.existsSync(path.join(outside, 'node_modules')), false, 'symlinked parent cannot escape snapshot');
  assert.deepEqual(res.copied.sort(), ['..pkg/node_modules', 'node_modules']);

  // 3. Simulated interrupted refresh: package.json changed and HEAD already moved to new commit before git clean ran.
  fs.writeFileSync(path.join(snap.path, 'node_modules', '.stale'), 'old');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"app","version":"2.0.0"}\n');
  out(root, 'add', 'package.json'); out(root, 'commit', '-qm', 'bump pkg');
  const newHead = out(root, 'rev-parse', 'HEAD');
  // Simulate crash right after git checkout updated HEAD, before git clean ran.
  out(snap.path, 'checkout', '--detach', '--force', newHead);
  await refreshSnapshotReview({ source: root, path: snap.path, reviewBase: snap.base });
  assert.equal(fs.existsSync(path.join(snap.path, 'node_modules')), false, 'interrupted refresh retry never keeps stale node_modules');
});
