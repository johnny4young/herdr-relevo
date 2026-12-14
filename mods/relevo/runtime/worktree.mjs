import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as nodeExecFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { WORKTREES } from '../lib/run-folder.js';
import { githubRepo, originDefault, withoutLogin } from '../lib/git.js';
import { formatRunBranch, isSafeAdoptedBranch, isSafeRunBranch } from '../lib/repo-runs.js';

const execFile = promisify(nodeExecFile);
const git = (cwd, args, env) => execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) });
// A checkout an agent writes to must not make git start a program of its own.
// Nested repositories keep their own config, and git starts itself inside them to look: submodules are left alone.
export const QUIET = ['-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'diff.ignoreSubmodules=all',
  '-c', 'submodule.recurse=false', '-c', 'status.submoduleSummary=false'];
// With a relative core.hooksPath (husky), checking out a commit runs the hooks that commit carries.
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

// A run's agents can rewrite its worktree, the `.git` file in it too, and point it at a config of theirs. Git reads the
// worktree's own folder, found from the base repository, which the agents can't write.
export async function trustedEnv(wt) {
  const common = path.resolve(wt.base, (await git(wt.base, ['rev-parse', '--git-common-dir'])).stdout.trim());
  const want = fs.realpathSync(wt.path), admin = path.join(common, 'worktrees');
  if (fs.realpathSync(path.dirname(common)) === want && path.basename(common) === '.git') return { GIT_DIR: common, GIT_WORK_TREE: want };
  for (const name of fs.existsSync(admin) ? fs.readdirSync(admin) : []) {
    try {
      const pointer = fs.readFileSync(path.join(admin, name, 'gitdir'), 'utf8').trim();
      if (fs.realpathSync(path.dirname(pointer)) === want) return { GIT_DIR: path.join(admin, name), GIT_WORK_TREE: want };
    } catch { /* another worktree, gone */ }
  }
  throw Error("This run's worktree is not registered in its repository; inspect it before continuing");
}
const wtGit = async (wt, args, extra) => git(wt.path, [...QUIET, ...args], { ...(await trustedEnv(wt)), ...extra });

export const headOf = async (wt) => (await wtGit(wt, ['rev-parse', 'HEAD'])).stdout.trim();

export const RUN_BRANCH = /^run\/[a-z0-9][a-z0-9-]{0,80}$/;
export const isRunBranch = (branch) => RUN_BRANCH.test(branch ?? '') || isSafeRunBranch(branch ?? '');
export const BASE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const SHA = /^[0-9a-f]{40}$/, TASK_ID = /^[A-Za-z0-9-]{1,100}$/;
export const isTaskBranch = (wt) => (wt?.adopted === true ? isSafeAdoptedBranch(wt.branch, wt.baseBranch) : isRunBranch(wt?.branch));

export const runSlug = (title) => {
  const words = String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  return `${words || 'run'}-${randomUUID().slice(0, 6)}`;
};

// Same place Herdr's worktree mod uses, so the sidebar nests it under the repo.
export function worktreePath(root, slug, home = os.homedir()) {
  return path.join(home, ...WORKTREES, path.basename(root), slug);
}

// Ignored files the repo lists in .worktreeinclude (an .env, say) follow the run, like cwt does.
async function copyIncluded(root, dest) {
  const list = path.join(root, '.worktreeinclude');
  if (!fs.existsSync(list)) return 0;
  const { stdout } = await git(root, ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${list}`]);
  return copyListed(root, dest, stdout.split('\0').filter((name) => name && !name.endsWith('/')));
}

// A listed path never lands outside dest, through ".." or a symlinked directory inside it.
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

export function copyListed(root, dest, rels) {
  const realDest = fs.realpathSync(dest), within = (p) => p === realDest || p.startsWith(`${realDest}${path.sep}`);
  // The nearest existing ancestor is resolved before mkdir, which would otherwise follow a symlink out.
  const resolvedAncestor = (p) => {
    while (!fs.existsSync(p) && !isLink(p)) { if (p === realDest) return null; p = path.dirname(p); }
    try { return fs.realpathSync(p); } catch { return null; }
  };
  let copied = 0;
  for (const rel of rels) {
    const target = path.resolve(realDest, rel);
    if (!within(path.dirname(target)) || target === realDest) continue;
    try { fs.lstatSync(target); continue; } catch { /* free to copy */ }
    const ancestor = resolvedAncestor(path.dirname(target));
    if (!ancestor || !within(ancestor)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (!within(fs.realpathSync(path.dirname(target)))) continue;
    fs.cpSync(path.join(root, rel), target, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    copied++;
  }
  return copied;
}

// Runs a shell command in its own process group so timeouts kill grandchildren (e.g. npm install) too.
function execShellGroup(command, { cwd, env, timeoutMs, maxBytes = 256 * 1024 }) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const append = (cur, chunk) => {
      const next = cur + chunk.toString('utf8');
      return next.length > maxBytes ? next.slice(-maxBytes) : next;
    };
    child.stdout?.on('data', (d) => { stdout = append(stdout, d); });
    child.stderr?.on('data', (d) => { stderr = append(stderr, d); });
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* exited */ } }
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => {
      globalThis.clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || err.message, timedOut });
    });
    child.on('close', (code) => {
      globalThis.clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stdout, stderr, timedOut });
    });
  });
}

// `pr` { headRef }: the run starts from that pull request's branch on origin, to fix it, instead of from HEAD.
// `repoConfig`: optional trusted per-repo hooks from user config.REPO_RUNS ({ branchPattern, setupCommand }).
export async function prepareWorktree({ root, title, home, pr = null, repoConfig = null }) {
  if (!path.isAbsolute(root ?? '')) throw Error('Choose a repository');
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).stdout.trim();
  if (fs.realpathSync(top) !== fs.realpathSync(root)) throw Error('Choose the repository root');
  const slug = runSlug(title), branch = formatRunBranch(repoConfig?.branchPattern, slug), dest = worktreePath(top, slug, home);
  if (fs.existsSync(dest)) throw Error('A worktree already exists for this run');
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (pr && (!BASE_BRANCH.test(pr.headRef ?? '') || pr.headRef.includes('..'))) throw Error("This pull request's branch can't be used");
  if (pr) await git(top, [...QUIET, 'fetch', '--no-tags', 'origin', `refs/heads/${pr.headRef}`]);
  const baseCommit = (await git(top, ['rev-parse', pr ? 'FETCH_HEAD' : 'HEAD'])).stdout.trim();
  const current = (await git(top, ['branch', '--show-current'])).stdout.trim(), baseBranch = pr ? pr.headRef : BASE_BRANCH.test(current) ? current : '';
  await git(top, ['worktree', 'add', '-b', branch, dest, baseCommit]);
  const realDest = fs.realpathSync(dest);
  const copied = await copyIncluded(top, dest);
  if (repoConfig?.setupCommand) {
    const res = await execShellGroup(repoConfig.setupCommand, {
      cwd: realDest, timeoutMs: 180000,
      env: { ...process.env, RELEVO_WORKTREE: realDest, RELEVO_BASE_REPO: top, RELEVO_BRANCH: branch, RELEVO_TASK_TITLE: String(title ?? '') },
    });
    if (res.code !== 0) {
      await git(top, ['worktree', 'remove', '--force', realDest]).catch(() => null);
      await git(top, ['branch', '-D', branch]).catch(() => null);
      const detail = (res.timedOut ? 'timed out after 180s' : String(res.stderr || res.stdout || `exit ${res.code}`).trim().split('\n').pop())?.slice(0, 240);
      throw Error(`Worktree setupCommand failed${detail ? `: ${detail}` : ''}`);
    }
  }
  return { path: realDest, branch, base: top, baseCommit, baseBranch, copied, ...(pr ? { prHead: pr.headRef } : {}) };
}

function parseWorktreeList(stdout) {
  const entries = [];
  let cur = null;
  for (const field of stdout.split('\0')) {
    if (!field) {
      if (cur) entries.push(cur);
      cur = null;
      continue;
    }
    if (field.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: field.slice(9), branch: null, detached: false, bare: false };
    } else if (cur && field.startsWith('branch refs/heads/')) {
      cur.branch = field.slice(18);
    } else if (cur && field === 'detached') {
      cur.detached = true;
    } else if (cur && field === 'bare') {
      cur.bare = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

// The branch an adopted one left. It decides what gets reviewed, so it is never guessed from what is checked out.
async function detectBaseBranch(base) {
  const read = (args) => git(base, [...QUIET, ...args]).then((r) => r.stdout, () => null);
  const remote = (await originDefault(read)).replace(/^origin\//, '');
  if (BASE_BRANCH.test(remote)) return remote;
  if (await read(['for-each-ref', '--count=1', 'refs/remotes/origin'])) throw Error("Could not tell origin's default branch. Run: git remote set-head origin --auto");
  for (const name of ['main', 'master']) if (await read(['rev-parse', '-q', '--verify', `refs/heads/${name}`])) return name;
  throw Error("Could not tell this repository's default branch");
}

// Accepting makes a commit with one parent and resets the index: a merge in progress would lose its other parent and
// its list of conflicts.
async function assertNothingInProgress(wt, why = (abort) => `Abort it (${abort}) and what you accepted can still be committed; finish it and the result needs a new review`) {
  for (const [ref, name, abort] of [['MERGE_HEAD', 'merge', 'git merge --abort'], ['CHERRY_PICK_HEAD', 'cherry-pick', 'git cherry-pick --abort'], ['REVERT_HEAD', 'revert', 'git revert --abort']]) {
    if (await wtGit(wt, ['rev-parse', '-q', '--verify', ref]).then(() => true, () => false)) throw Error(`A ${name} is in progress in this worktree. ${why(abort)}`);
  }
  if ((await wtGit(wt, ['ls-files', '--unmerged'])).stdout) throw Error('Resolve the conflicts in this worktree first');
}

const listed = async (wt, args) => (await wtGit(wt, args)).stdout.split('\0').filter(Boolean);
const some = (names) => names.slice(0, 3).map((name) => `“${name}”`).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');

// What accepting would do to the person's own index and files, said before a run starts: it resets the index, and commits
// what is on disk whatever git was told to skip.
export async function assertAdoptable(wt, indexDir = null) {
  await assertNothingInProgress(wt, () => 'Finish or abort it first');
  const staged = ['diff', '--cached', '--name-only', '--no-renames', '-z'], edited = new Set(await listed(wt, ['diff', '--name-only', '--no-renames', '-z']));
  const lost = [...(await listed(wt, staged)).filter((name) => edited.has(name)),
    ...(await listed(wt, [...staged, '--diff-filter=D'])).filter((name) => fs.existsSync(path.join(wt.path, name)))];
  if (lost.length) throw Error(`What is staged for ${some(lost)} differs from the file on disk, and a run would lose it. Commit or unstage it first`);
  const modules = (await listed(wt, ['diff', '--cached', '--raw', '--no-renames', '--ignore-submodules=dirty', '-z'])).reduce((names, field, i, all) => (/^:(160000 |\d+ 160000 )/.test(field) ? [...names, all[i + 1]] : names), []);
  if (modules.length) throw Error(`A run never commits a submodule change, and would unstage the one for ${some(modules)}. Commit or unstage it first`);
  const added = new Set(await listed(wt, [...staged, '--diff-filter=A'])), forced = (await listed(wt, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z'])).filter((name) => added.has(name));
  if (forced.length) throw Error(`${some(forced)} is ignored by git and was added by force; a run would unstage it and leave it out. Commit or unstage it first`);
  // S is skip-worktree and a lower case letter is assume-unchanged. A sparse checkout has S on files that aren't there.
  const flagged = (await listed(wt, ['ls-files', '-v', '-z'])).filter((line) => /^[Sa-z] /.test(line)).map((line) => line.slice(2));
  if (!flagged.length) return;
  const changed = new Set(await listed(wt, ['diff-tree', '-r', '--name-only', '--no-renames', '-z', 'HEAD', await snapshotTree(wt.path, await trustedEnv(wt), indexDir)]));
  const hidden = flagged.filter((name) => changed.has(name));
  if (hidden.length) throw Error(`${some(hidden)} has changes you told git to skip, and a run would commit them. Undo them, or clear it with git update-index --no-skip-worktree or --no-assume-unchanged`);
}

// Adopts an existing linked worktree created outside Relevo. Never modifies the checkout or deletes it later.
export async function adoptWorktree({ path: wtPath, base = null }) {
  if (typeof wtPath !== 'string' || !path.isAbsolute(wtPath)) throw Error('Choose an existing worktree directory');
  if (!fs.existsSync(wtPath) || !fs.statSync(wtPath).isDirectory()) throw Error('This worktree folder does not exist');
  const realWt = fs.realpathSync(wtPath);
  let isBare;
  try {
    isBare = (await git(realWt, [...QUIET, 'rev-parse', '--is-bare-repository'])).stdout.trim();
  } catch {
    throw Error('This folder is not a git worktree');
  }
  if (isBare === 'true') throw Error('Bare repositories cannot be adopted as a run');
  let info;
  try {
    info = (await git(realWt, [...QUIET, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])).stdout.split('\n');
  } catch {
    throw Error('This folder is not a git worktree');
  }
  const [topRaw, commonRaw] = info.map((s) => s.trim());
  if (!topRaw || !commonRaw) throw Error('This folder is not a git worktree');
  if (fs.realpathSync(topRaw) !== realWt) throw Error('Choose the worktree root folder');

  let listedOut;
  try {
    listedOut = (await git(realWt, [...QUIET, 'worktree', 'list', '--porcelain', '-z'])).stdout;
  } catch {
    throw Error('Could not read git worktree list for this repository');
  }
  const entries = parseWorktreeList(listedOut);
  const matchIndex = entries.findIndex((entry) => {
    try { return fs.realpathSync(entry.path) === realWt; } catch { return false; }
  });
  if (matchIndex < 0) throw Error('This folder is not listed in git worktree list for its repository');
  const entry = entries[matchIndex];
  if (entry.bare || entries[0]?.bare) throw Error('Bare repositories cannot be adopted as a run');
  const mainRoot = entries[0]?.path ? fs.realpathSync(entries[0].path) : null;
  if (!mainRoot) throw Error('Could not resolve the main repository checkout');

  let realBase = mainRoot;
  if (base != null) {
    if (typeof base !== 'string' || !path.isAbsolute(base) || !fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
      throw Error('The repository folder does not exist');
    }
    const candidateBase = fs.realpathSync(base);
    if (candidateBase !== mainRoot) throw Error('This worktree does not belong to the chosen repository');
    realBase = candidateBase;
  }
  if (matchIndex === 0 || realWt === realBase) throw Error('Choose a linked worktree rather than the main repository checkout');
  if (entry.detached || !entry.branch) throw Error('Detached HEAD worktrees cannot be adopted; check out a branch first');

  const baseBranch = await detectBaseBranch(realBase);
  if (!isSafeAdoptedBranch(entry.branch, baseBranch)) throw Error(`“${entry.branch}” is a default branch or has a name a run can't use; check out a feature branch first`);

  const head = await git(realWt, [...QUIET, 'rev-parse', '--verify', 'HEAD']).then((r) => r.stdout.trim(), () => '');
  if (!SHA.test(head)) throw Error('This worktree has no commits yet');
  // Against both at once: a local default branch behind origin would put other people's commits in the run's diff.
  const refs = (await git(realWt, [...QUIET, 'for-each-ref', '--format=%(refname)', `refs/heads/${baseBranch}`, `refs/remotes/origin/${baseBranch}`])).stdout.split('\n').filter(Boolean);
  const baseCommit = refs.length ? await git(realWt, [...QUIET, 'merge-base', 'HEAD', ...refs]).then((r) => r.stdout.trim(), () => '') : '';
  if (!SHA.test(baseCommit)) throw Error(`“${entry.branch}” shares no commit with ${baseBranch}, so there is nothing to review it against`);
  return { path: realWt, branch: entry.branch, base: realBase, baseBranch, baseCommit, adopted: true };
}

// Runs a user-configured post-accept cleanup command in the base repo; never throws or undoes acceptance.
export async function runAcceptCommand(task, command, { logDir, timeoutMs = 600000 } = {}) {
  const cwd = task.worktree?.base ?? task.root;
  const at = new Date().toISOString();
  if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return { state: 'failed', code: null, at, command, tail: 'Repository folder is missing or not a directory' };
  }
  const safeId = String(task.id ?? 'task').replace(/[^A-Za-z0-9._-]/g, '_');
  const log = logDir ? path.join(logDir, `${safeId}.log`) : null;
  if (log) fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    RELEVO_TASK_ID: String(task.id ?? ''),
    RELEVO_TASK_TITLE: String(task.title ?? ''),
    RELEVO_TASK_BRANCH: String(task.worktree?.branch ?? ''),
    RELEVO_TASK_BASE: String(task.worktree?.baseBranch ?? ''),
    RELEVO_TASK_WORKTREE: String(task.worktree?.path ?? ''),
    RELEVO_TASK_FOLDER: String(cwd),
  };
  const res = await execShellGroup(command, { cwd, env, timeoutMs });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (log) fs.writeFileSync(log, `$ ${command}\n${out}${res.timedOut ? '\nStopped: timed out.\n' : ''}`, { mode: 0o600 });
  if (res.code === 0) return { state: 'ok', code: 0, at, command, ...(log ? { log } : {}) };
  const tail = (res.timedOut ? 'Timed out' : out.trim() || `exit ${res.code ?? 'error'}`).slice(-600);
  return { state: 'failed', code: res.code, at, command, tail, ...(log ? { log } : {}) };
}

// Reads a regular file blob from the task's reviewed/accepted git tree (never follows symlinks or live disk edits).
export async function readTaskFile(wt, attempts = [], relPath, { maxBytes = 20000 } = {}) {
  if (!wt?.base || typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || relPath.includes('\0') || relPath.split('/').includes('..')) {
    throw Error('Invalid file path');
  }
  const snapshot = [...attempts].reverse().find((a) => a.snapshot?.commit)?.snapshot;
  const to = [wt.commit, wt.reviewedTree, snapshot?.commit].find((sha) => SHA.test(sha ?? ''));
  if (!to) throw Error('No reviewed tree is kept for this task');
  const entry = (await git(wt.base, ['--no-optional-locks', ...QUIET, 'ls-tree', '-z', to, '--', relPath])).stdout.split('\0')[0] ?? '';
  const mode = entry.split(' ')[0];
  if (mode !== '100644' && mode !== '100755') throw Error('File is not a regular file in the reviewed change');
  const blob = (await git(wt.base, ['--no-optional-locks', ...QUIET, 'show', `${to}:${relPath}`])).stdout;
  return blob.length > maxBytes ? blob.slice(0, maxBytes) : blob;
}

// A pull request's exact head in a detached worktree of its own, for a review that changes nothing. Forks too.
export async function prepareReview({ root, pr, who, home }) {
  if (!path.isAbsolute(root ?? '')) throw Error('Choose a repository');
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).stdout.trim();
  if (fs.realpathSync(top) !== fs.realpathSync(root)) throw Error('Choose the repository root');
  if (!Number.isInteger(pr?.number) || pr.number < 1 || !SHA.test(pr.head ?? '') || !BASE_BRANCH.test(pr.base ?? '') || pr.base.includes('..')
    || !/^[a-z]{1,20}$/.test(who ?? '')) throw Error("This pull request can't be reviewed here");
  const ref = `refs/relevo/pr/${pr.number}`, baseRef = `refs/remotes/origin/${pr.base}`;
  await git(top, [...QUIET, 'fetch', '--no-tags', 'origin', `+refs/pull/${pr.number}/head:${ref}`, `+refs/heads/${pr.base}:${baseRef}`]);
  if ((await git(top, ['rev-parse', ref])).stdout.trim() !== pr.head) throw Error('The pull request has new commits; refresh and review again');
  const base = (await git(top, ['merge-base', baseRef, pr.head])).stdout.trim();
  const dest = worktreePath(top, `review-${pr.number}-${pr.head.slice(0, 7)}-${who}`, home);
  if (fs.existsSync(dest)) {
    if ((await git(dest, ['rev-parse', 'HEAD'])).stdout.trim() !== pr.head) throw Error(`${dest} holds other work; remove it first`);
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    await git(top, [...QUIET, ...NO_HOOKS, 'worktree', 'add', '--detach', dest, pr.head]);
    if (!pr.untrusted) await copyIncluded(top, dest);
  }
  return { path: fs.realpathSync(dest), head: pr.head, base };
}

async function createSnapshotCommit(top) {
  let head;
  try { head = (await git(top, [...QUIET, 'rev-parse', '--verify', 'HEAD'])).stdout.trim(); }
  catch { throw Error('This repository has no commits yet'); }
  const headTree = (await git(top, [...QUIET, 'rev-parse', 'HEAD^{tree}'])).stdout.trim();
  const tree = await snapshotTree(top);
  let commit = head;
  if (tree !== headTree) {
    const when = new Date().toISOString();
    commit = (await git(top, [...QUIET, 'commit-tree', tree, '-p', head, '-m', 'relevo: second-opinion snapshot'],
      { ...SNAPSHOT_AUTHOR, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when })).stdout.trim();
  }
  return { head, commit, dirty: tree !== headTree };
}

// A detached worktree at a commit capturing the checkout's current working tree (tracked, staged and untracked)
// without touching its real index or working tree.
export async function prepareSnapshotReview({ root, home }) {
  if (!path.isAbsolute(root ?? '')) throw Error('Choose a repository');
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).stdout.trim();
  if (fs.realpathSync(top) !== fs.realpathSync(root)) throw Error('Choose the repository root');
  const { head, commit, dirty } = await createSnapshotCommit(top);
  const dest = worktreePath(top, `opinion-${commit.slice(0, 7)}-${randomUUID().slice(0, 6)}`, home);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  await git(top, [...QUIET, ...NO_HOOKS, 'worktree', 'add', '--detach', dest, commit]);
  try {
    await copyIncluded(top, dest);
    return { path: fs.realpathSync(dest), head: commit, base: head, source: fs.realpathSync(top), dirty };
  } catch (err) {
    await git(top, [...QUIET, 'worktree', 'remove', '--force', dest]).catch(() => null);
    throw err;
  }
}

// Refreshes a detached snapshot review worktree from the writer's checkout for a follow-up review round.
// The diff keeps starting at `reviewBase`, or where it meets the writer's HEAD after an amend or a rebase.
export async function refreshSnapshotReview({ source, path: wtPath, reviewBase = null }) {
  if (!path.isAbsolute(source ?? '') || !path.isAbsolute(wtPath ?? '')) throw Error('Choose a repository and snapshot worktree');
  const realSource = fs.realpathSync(source), realWt = fs.realpathSync(wtPath);
  if (realSource === realWt) throw Error('Snapshot worktree must differ from source repository');
  const branch = (await git(realWt, [...QUIET, 'branch', '--show-current'])).stdout.trim();
  if (branch) throw Error('Refusing to refresh a non-detached worktree');
  const { head, commit, dirty } = await createSnapshotCommit(realSource);
  const base = !SHA.test(reviewBase ?? '') ? head
    : await git(realSource, [...QUIET, 'merge-base', reviewBase, head]).then((r) => r.stdout.trim() || head, () => head);
  await git(realWt, [...QUIET, ...NO_HOOKS, 'checkout', '--detach', '--force', commit]);
  await git(realWt, [...QUIET, 'clean', '-fdx']);
  await copyIncluded(realSource, realWt);
  return { path: realWt, head: commit, base, source: realSource, dirty };
}

const DEPENDENCIES = new Set(['node_modules', '.venv', 'venv', 'vendor']);
// What the writer installed and git ignores, so the checks run in the snapshot. Copied, not linked: a link inside
// node_modules to a package of the same repository must reach the snapshot's. Cloned where the disk can.
export async function copyDependencies({ source, path: wtPath }) {
  const { stdout } = await git(source, [...QUIET, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  const clone = process.platform === 'darwin' ? ['-cR'] : ['-R', '--reflink=auto'];
  for (const name of stdout.split('\0').filter((item) => item.endsWith('/')).map((item) => item.slice(0, -1))) {
    const from = path.join(source, name), to = path.join(wtPath, name);
    if (!DEPENDENCIES.has(path.basename(name)) || fs.existsSync(to) || !fs.existsSync(path.dirname(to))) continue;
    await execFile('cp', [...clone, from, to], { timeout: 300000 });
  }
}

// Removes a disposable detached snapshot worktree; never touches the base repository or a branch checkout.
export async function removeSnapshotReview({ base, path: wtPath }) {
  if (!base || !wtPath) return false;
  const realBase = fs.existsSync(base) ? fs.realpathSync(base) : null;
  if (!fs.existsSync(wtPath)) {
    if (realBase) await git(realBase, ['worktree', 'prune']).catch(() => null);
    return false;
  }
  const realWt = fs.realpathSync(wtPath);
  if (realWt === realBase) throw Error('Refusing to remove the base repository');
  // The writer's checkout can be a worktree that is gone by now: the snapshot still knows its repository.
  const from = realBase ?? await git(realWt, [...QUIET, 'rev-parse', '--path-format=absolute', '--git-common-dir']).then((r) => r.stdout.trim(), () => null);
  if (!from) return false;
  const listed = (await git(from, ['worktree', 'list', '--porcelain'])).stdout.split('\n').includes(`worktree ${realWt}`);
  if (!listed) return false;
  const branch = (await git(realWt, [...QUIET, 'branch', '--show-current'])).stdout.trim();
  if (branch) throw Error('Refusing to remove a non-detached worktree');
  await git(from, ['worktree', 'remove', '--force', realWt]);
  return true;
}

const branchRef = (wt) => (isTaskBranch(wt) ? `refs/heads/${wt.branch}` : null);

const countAhead = async (runGit, baseCommit, ref) => {
  if (!ref || !SHA.test(baseCommit ?? '')) return null;
  return runGit(['rev-list', '--count', `${baseCommit}..${ref}`])
    .then((r) => (/^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : null), () => null);
};

// Always counts the run branch itself so moving or detaching HEAD never reports 0 ahead.
const ahead = async (wt) => countAhead((args) => wtGit(wt, args), wt?.baseCommit, branchRef(wt) ?? 'HEAD');

async function assertOnRunBranch(wt) {
  const ref = branchRef(wt);
  if (!ref) throw Error(wt?.adopted ? 'Only a safe non-default branch can be used' : 'Only a run branch can be used');
  const head = await wtGit(wt, ['symbolic-ref', '-q', 'HEAD']).then((r) => r.stdout.trim(), () => '');
  if (head !== ref) throw Error(`The worktree is not on the ${wt?.adopted ? 'adopted' : 'run'} branch (${wt.branch})`);
  return ref;
}

export async function worktreeStatus(wt) {
  if (!wt?.path || !fs.existsSync(wt.path)) return { exists: false };
  const dirty = Boolean((await wtGit(wt, ['status', '--porcelain', '--ignore-submodules=all'])).stdout.trim());
  const origin = await wtGit(wt, ['remote', 'get-url', 'origin']).then(() => true, () => false);
  return { exists: true, dirty, ahead: await ahead(wt), origin };
}

// The accepted result becomes one commit on the run branch; ignored files (.env) stay out.
// `git add` looks inside a nested repository whatever the config says, so those (submodules, or one an agent made)
// stay as HEAD has them. `env` names an index that starts at HEAD: in the agents' own, a repository they staged is not new.
async function nestedRepos(dir, env) {
  const linked = (await git(dir, [...QUIET, 'ls-tree', '-r', '-z', 'HEAD'], env)).stdout.split('\0')
    .filter((line) => line.startsWith('160000 ')).map((line) => line.slice(line.indexOf('\t') + 1));
  // Without --directory git names each untracked repository at any depth as `path/`, and goes no further into it.
  const made = (await git(dir, [...QUIET, 'ls-files', '-z', '--others', '--exclude-standard'], env)).stdout.split('\0')
    .filter((name) => name.endsWith('/') && fs.existsSync(path.join(dir, name, '.git'))).map((name) => name.slice(0, -1));
  return [...new Set([...linked, ...made])];
}

export async function snapshotTree(dir, env, indexDir = null) {
  const own = indexDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-index-'));
  const index = path.join(own ?? indexDir, `relevo-index-${randomUUID()}`), at = { ...env, GIT_INDEX_FILE: index };
  try {
    await git(dir, [...QUIET, 'read-tree', 'HEAD'], at);
    const skip = (await nestedRepos(dir, at)).map((name) => `:(top,literal,exclude)${name}`);
    await git(dir, [...QUIET, 'add', '-A', '--', '.', ...skip], at);
    return (await git(dir, [...QUIET, 'write-tree'], at)).stdout.trim();
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(`${index}.lock`, { force: true });
    if (own) fs.rmSync(own, { recursive: true, force: true });
  }
}

// An implementer attempt's tree, kept as a commit on a ref of its own in the base repository. The run branch, HEAD
// and the agents' index stay as they are, no hook runs, and nothing pushes it. 0 is an adopted tree before its run.
export const ATTEMPT_REF = /^refs\/relevo\/attempts\/[A-Za-z0-9-]{1,100}\/(?:0|[1-9][0-9]{0,3})$/;
const SNAPSHOT_AUTHOR = { GIT_AUTHOR_NAME: 'Relevo', GIT_AUTHOR_EMAIL: 'relevo@localhost', GIT_COMMITTER_NAME: 'Relevo', GIT_COMMITTER_EMAIL: 'relevo@localhost' };

export async function snapshotAttempt(wt, { taskId, number, tree, at = Date.now() }) {
  const ref = `refs/relevo/attempts/${taskId}/${number}`;
  if (!ATTEMPT_REF.test(ref) || !SHA.test(tree ?? '')) throw Error('This attempt cannot be named as a snapshot');
  const when = new Date(at).toISOString(), head = (await wtGit(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  const commit = await commitTree(wt, tree, head, [`Relevo attempt ${number}`], { ...SNAPSHOT_AUTHOR, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when });
  await wtGit(wt, [...NO_HOOKS, 'update-ref', '--no-deref', ref, commit]);
  return { ref, commit, at: when };
}

// One snapshot ref, only while it still points at that commit.
export async function dropAttemptRef(base, { ref, commit }) {
  if (!ATTEMPT_REF.test(ref ?? '') || !SHA.test(commit ?? '')) return;
  await git(base, [...NO_HOOKS, 'update-ref', '--no-deref', '-d', ref, commit]);
}

// Every snapshot ref of a task goes; the commits go with git's next gc.
export async function dropAttemptRefs(base, taskId) {
  if (!TASK_ID.test(taskId ?? '') || !fs.existsSync(base ?? '')) return 0;
  const refs = (await git(base, ['for-each-ref', '--format=%(refname)', `refs/relevo/attempts/${taskId}/`])).stdout.split('\n').filter((ref) => ATTEMPT_REF.test(ref));
  for (const ref of refs) await git(base, [...NO_HOOKS, 'update-ref', '--no-deref', '-d', ref]);
  return refs.length;
}

const MAX_DIFF_FILES = 500;
// Reads objects only: no checkout, no diff program.
const commitDiff = async (base, from, to, format) => {
  if (!SHA.test(from ?? '') || !SHA.test(to ?? '')) throw Error('Two commits are needed to compare');
  return (await git(base, ['--no-optional-locks', ...QUIET, 'diff', ...format, '--no-renames', '--no-ext-diff', '--no-textconv', from, to, '--'])).stdout;
};

// How many files changed and lines were added and removed between two commits.
export async function diffCounts(base, from, to) {
  const text = await commitDiff(base, from, to, ['--shortstat']), count = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(text)?.[1] ?? 0);
  return { files: count('file'), added: count('insertion'), removed: count('deletion') };
}

// The same, with each file.
export async function diffStat(base, from, to) {
  const list = (await commitDiff(base, from, to, ['--numstat', '-z'])).split('\0').filter(Boolean).map((line) => {
    const [added, removed, ...name] = line.split('\t'), binary = added === '-';
    return { path: name.join('\t'), added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), ...(binary ? { binary: true } : {}) };
  });
  return { files: list.length, added: list.reduce((n, f) => n + f.added, 0), removed: list.reduce((n, f) => n + f.removed, 0),
    list: list.slice(0, MAX_DIFF_FILES), truncated: list.length > MAX_DIFF_FILES };
}

// One attempt against an earlier one, or against where the run started when `from` is missing.
// A snapshot counts only while its ref still points at the recorded commit.
export async function attemptDiff(wt, from, to) {
  const kept = async (snapshot) => {
    const at = ATTEMPT_REF.test(snapshot?.ref ?? '') ? await git(wt.base, ['rev-parse', '--verify', '--quiet', `${snapshot.ref}^{commit}`]).then((r) => r.stdout.trim(), () => '') : '';
    if (!at || at !== snapshot.commit) throw Error('The snapshot of this attempt is no longer kept');
    return at;
  };
  const target = await kept(to);
  const start = from ? await kept(from) : SHA.test(wt.baseCommit ?? '') ? wt.baseCommit : (await git(wt.base, ['rev-parse', '--verify', '--quiet', `${target}^`])).stdout.trim();
  return { fromCommit: start, toCommit: target, ...(await diffStat(wt.base, start, target)) };
}

// What a run changed: from where it started to the accepted commit, else to the tree the reviewer saw, else to the
// last attempt's snapshot.
export async function taskDiff(wt, attempts = []) {
  const snapshot = [...attempts].reverse().find((attempt) => attempt.snapshot?.commit)?.snapshot;
  const to = [wt.commit, wt.reviewedTree, snapshot?.commit].find((sha) => SHA.test(sha ?? ''));
  if (!to || !SHA.test(wt.baseCommit ?? '')) throw Error('No change of this task is kept');
  return { fromCommit: wt.baseCommit, toCommit: to, ...(await diffStat(wt.base, wt.baseCommit, to)) };
}

// A commit of a tree made without `git commit`, so no commit hook runs and the worktree's index is not read.
const commitTree = async (wt, tree, parent, messages, env) =>
  (await wtGit(wt, ['commit-tree', tree, '-p', parent, ...messages.flatMap((message) => ['-m', message])], env)).stdout.trim();

// The branch moves without the index, which still says what was there before: committing from it undoes the new commit.
export async function refreshIndex(wt, sha) {
  const ref = await assertOnRunBranch(wt);
  await assertNothingInProgress(wt);
  if ((await wtGit(wt, ['rev-parse', ref])).stdout.trim() !== sha) throw Error(`${wt.branch} has moved since; look at git status in the worktree before committing there`);
  try { await wtGit(wt, ['reset', '-q']); } catch (e) { throw Error(String(e.stderr || e.message).trim().split('\n')[0]); }
}

// Commits the reviewed tree itself: later edits stay uncommitted and no hook runs. `reviewedHead` is the commit it was
// reviewed on: over a later one, the old tree would undo what came in between. An error with `sha` came after the commit.
export async function commitReviewedTree(wt, tree, title, body, reviewedHead = null) {
  if (!isTaskBranch(wt) || !SHA.test(tree ?? '')) throw Error('This run has no reviewed tree to commit');
  const ref = await assertOnRunBranch(wt);
  await assertNothingInProgress(wt);
  const head = (await wtGit(wt, ['rev-parse', ref])).stdout.trim();
  if ((await wtGit(wt, ['rev-parse', `${ref}^{tree}`])).stdout.trim() === tree) return null;
  if (reviewedHead && head !== reviewedHead) throw Object.assign(Error(`${wt.branch} has commits made after the review, so what you accepted was not committed. Commit what is left in the worktree yourself, or start a new run to review it`), { final: true });
  const sha = await commitTree(wt, tree, head, body ? [title, body] : [title]);
  await wtGit(wt, ['update-ref', ref, sha, head]);
  try { await refreshIndex(wt, sha); } catch (e) { throw Object.assign(e, { sha }); }
  return sha;
}

// Without a reviewed tree, the worktree as it stands, by the same path: no `git commit`, so no hook and no status run.
export async function commitWorktree(wt, title, body) {
  if (!(await worktreeStatus(wt)).dirty) return null;
  return commitReviewedTree(wt, await snapshotTree(wt.path, await trustedEnv(wt)), title, body);
}

// Where git pushes an adopted branch is the person's own setup: anywhere but origin under the same name is refused.
// Tracking origin's default branch is how git leaves a branch cut from it, and it is kept.
async function upstreamOf(wt, ref) {
  const [upstream, remote] = (await wtGit(wt, ['for-each-ref', '--format=%(upstream)%00%(push:remotename)', ref])).stdout.trim().split('\0');
  const own = [wt.branch, wt.baseBranch].map((name) => `refs/remotes/origin/${name}`);
  if ((upstream && !own.includes(upstream)) || (remote && remote !== 'origin')) throw Error(`${wt.branch} is set to push somewhere other than origin/${wt.branch}; open its pull request yourself`);
  return upstream;
}

// The pull request already open for an adopted branch, or null. Nothing is pushed.
export async function adoptedPullRequest(wt, run = execFile) {
  await upstreamOf(wt, await assertOnRunBranch(wt));
  const origin = await wtGit(wt, ['remote', 'get-url', 'origin']).then((r) => r.stdout, () => { throw Error('This repository has no origin remote to push the branch to'); });
  const { stdout } = await run('gh', ['pr', 'list', '--head', wt.branch, '--state', 'open', '--json', 'url,headRepositoryOwner'], { cwd: wt.path, encoding: 'utf8', timeout: 60000 });
  // A fork can have a branch of the same name.
  const owner = githubRepo(withoutLogin(origin))?.split('/')[0].toLowerCase();
  return JSON.parse(stdout || '[]').find((pr) => !owner || pr.headRepositoryOwner?.login?.toLowerCase() === owner)?.url ?? null;
}

export async function openPullRequest(wt, title, body, run = execFile) {
  const status = await worktreeStatus(wt);
  if (!status.exists || status.dirty) throw Error('Commit the worktree before opening a PR');
  if (!isTaskBranch(wt)) throw Error(wt?.adopted ? 'Only a safe non-default branch can be proposed' : 'Only a run branch can be proposed');
  const ref = await assertOnRunBranch(wt);
  if (status.ahead === 0 || (wt.baseCommit && status.ahead == null)) throw Error('The run branch has no commits to propose');
  try { await wtGit(wt, ['remote', 'get-url', 'origin']); } catch { throw Error('This repository has no origin remote to push the run branch to'); }
  const tracked = wt.adopted && await upstreamOf(wt, ref);
  await wtGit(wt, ['push', ...(tracked ? [] : ['-u']), 'origin', `${ref}:${ref}`]);
  const { stdout } = await run('gh', ['pr', 'create', '--draft', '--head', wt.branch, ...(BASE_BRANCH.test(wt.baseBranch ?? '') ? ['--base', wt.baseBranch] : []), '--title', title, '--body', body || title],
    { cwd: wt.path, encoding: 'utf8', timeout: 60000 });
  return stdout.trim().split('\n').at(-1);
}

// The accepted commits go onto the pull request's branch. Never forced: a branch that moved on GitHub refuses it.
export async function pushToPullRequest(wt) {
  const status = await worktreeStatus(wt);
  if (!status.exists || status.dirty) throw Error('Commit the worktree before pushing');
  if (!isTaskBranch(wt)) throw Error(wt?.adopted ? 'Only a safe non-default branch can be pushed' : 'Only a run branch can be pushed');
  const ref = await assertOnRunBranch(wt);
  if (status.ahead === 0 || (wt.baseCommit && status.ahead == null)) throw Error('The run branch has nothing to push');
  if (!BASE_BRANCH.test(wt.prHead ?? '') || wt.prHead.includes('..')) throw Error('This run fixes no pull request');
  try { await wtGit(wt, ['push', 'origin', `${ref}:refs/heads/${wt.prHead}`]); }
  catch (e) { throw Error(/rejected|non-fast-forward|fetch first/.test(String(e.stderr ?? e.message)) ? `${wt.prHead} moved on GitHub since the run started; nothing was pushed` : String(e.stderr || e.message).trim().slice(0, 300)); }
  return (await wtGit(wt, ['rev-parse', ref])).stdout.trim();
}

// Commits made on a detached HEAD go with the worktree unless a branch or a tag reaches them.
async function assertHeadKept(wt) {
  const refs = await wtGit(wt, ['for-each-ref', '--count=1', '--contains', 'HEAD', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']);
  if (!refs.stdout.trim()) throw Error('The worktree has commits that are on no branch; create a branch for them first');
}

// Uncommitted work is never removed; a branch with no commits of its own goes with its worktree.
// An adopted worktree and its branch were there before the run, so they stay.
export async function removeRunWorktree(wt, { discard = false } = {}) {
  if (wt?.adopted === true) throw Error('An adopted worktree was not made by this run, so it stays');
  const status = await worktreeStatus(wt);
  if (!status.exists) {
    let branchDeleted = false;
    if (wt?.base && fs.existsSync(wt.base)) {
      await git(wt.base, ['worktree', 'prune']).catch(() => null);
      const ref = branchRef(wt);
      if (ref && wt.branch !== wt.baseBranch) {
        const count = await countAhead((args) => git(wt.base, [...QUIET, ...args]), wt.baseCommit, ref);
        if (count === 0) branchDeleted = await git(wt.base, ['branch', '-D', wt.branch]).then(() => true, () => false);
      }
    }
    return { removed: false, branchDeleted };
  }
  if (status.dirty && !discard) throw Error('The worktree has uncommitted changes');
  const listed = (await git(wt.base, ['worktree', 'list', '--porcelain'])).stdout.split('\n').includes(`worktree ${wt.path}`);
  if (!isRunBranch(wt.branch) || !listed) throw Error('This is not a run worktree of its repository');
  await assertHeadKept(wt);
  await git(wt.base, ['worktree', 'remove', ...(discard ? ['--force'] : []), wt.path]);
  const drop = status.ahead === 0 && wt.branch !== wt.baseBranch;
  if (drop) await git(wt.base, ['branch', '-D', wt.branch]);
  return { removed: true, branchDeleted: drop };
}
