import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as nodeExecFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WORKTREES } from '../lib/run-folder.js';
import { githubRepo, originDefault, withoutLogin } from '../lib/git.js';
import { formatRunBranch, isSafeAdoptedBranch, isSafeRunBranch } from '../lib/repo-runs.js';
import { filtersOff, importObjects, outsideGit, sandboxGit, toolPath } from './run-git.mjs';
import { privateDir, stateDir } from './store.mjs';

const execFile = promisify(nodeExecFile);
// A run's agents can edit the hooks a relative core.hooksPath (husky) names, and a commit can carry its own: that folder is off.
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
// A missing object is never fetched on demand: a promisor remote would start its transport.
const NO_LAZY = { GIT_NO_LAZY_FETCH: '1' };
const git = async (cwd, args, env) => execFile('git', ['-C', cwd, ...NO_HOOKS, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env, PATH: await toolPath(), ...NO_LAZY } });
// A checkout an agent writes to must not make git start a program of its own.
// Nested repositories keep their own config, and git starts itself inside them to look: submodules are left alone.
export const QUIET = [...NO_HOOKS, '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'diff.ignoreSubmodules=all',
  '-c', 'submodule.recurse=false', '-c', 'status.submoduleSummary=false'];

// A run's agents can rewrite its worktree, the `.git` file in it too, and point it at a config of theirs. Git reads the
// worktree's own folder, found from the base repository, which the agents can't write. The env carries `common`, that
// repository's git folder, unlisted so that it stays out of git's environment.
export const withCommon = (env, common) => Object.defineProperty(env, 'common', { value: common });
export async function trustedEnv(wt) {
  const common = wt.common ?? await commonOf(wt.base);
  const want = fs.realpathSync(wt.path), admin = path.join(common, 'worktrees');
  if (fs.realpathSync(path.dirname(common)) === want && path.basename(common) === '.git') return withCommon({ GIT_DIR: common, GIT_WORK_TREE: want }, common);
  for (const name of fs.existsSync(admin) ? fs.readdirSync(admin) : []) {
    try {
      // A record can be relative to its own folder (worktree.useRelativePaths), and must belong to this repository.
      const record = path.join(admin, name), read = (file) => path.resolve(record, fs.readFileSync(path.join(record, file), 'utf8').trim());
      if (fs.realpathSync(read('commondir')) !== common) continue;
      if (fs.realpathSync(path.dirname(read('gitdir'))) === want) return withCommon({ GIT_DIR: record, GIT_WORK_TREE: want }, common);
    } catch { /* another worktree, gone */ }
  }
  throw Error("This run's worktree is not registered in its repository; inspect it before continuing");
}
// Objects and refs only, from the base repository: no file of the worktree is read, and no hook runs.
const wtGit = async (wt, args, extra) => outsideGit(wt.base, [...QUIET, ...args], { env: { ...(await trustedEnv(wt)), ...extra } });
// Remotes are read and pushed from the repository's own git folder: a worktree's adds its config.worktree, which agents
// can write, and a pushurl or receivepack there would choose where a push goes or start a program.
// Its errors never carry a URL's login, and a timeout says so.
const commonGit = (common, args, { env, timeout = 120000 } = {}) => outsideGit(path.basename(common) === '.git' ? path.dirname(common) : common, [...QUIET, ...args], { env: { ...env, GIT_DIR: common }, timeout })
  .catch((e) => { throw Object.assign(Error(e?.code === 124 ? `origin didn't answer within ${Math.round(timeout / 1000)} s` : withoutLogin(e?.message ?? e)), { code: e?.code, stderr: withoutLogin(e?.stderr) }); });
const remoteGit = async (wt, args) => commonGit((await trustedEnv(wt)).common, args);
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
const IGNORED = new Set(['url', 'pushurl', 'fetch', 'push', 'mirror']);
// What origin holds at `ref` where it pushes. When a pushurl or pushInsteadOf sends pushes elsewhere, each push URL is
// asked as a remote of its own with origin's other settings (proxy, uploadpack), set in the environment: never a
// command line, which a timeout's message would show with the URL's login in it.
export async function originHeads(common, ref, { timeout = 30000 } = {}) {
  const run = (args, env) => commonGit(common, args, { env, timeout });
  const urls = async (...flags) => (await run(['remote', 'get-url', ...flags, '--all', 'origin'])).stdout.split('\n').filter(Boolean);
  const first = (r) => r.stdout.split(/\s/)[0], pushes = await urls('--push'), fetches = await urls();
  if (pushes.length === 1 && fetches.length === 1 && pushes[0] === fetches[0]) return [first(await run(['ls-remote', 'origin', ref]))];
  const listed = await run(['config', '-z', '--get-regexp', '^remote\\.origin\\.']).then((r) => r.stdout, () => '');
  const settings = listed.split('\0').filter(Boolean).map((entry) => /^remote\.origin\.([^\n]+)(?:\n([\s\S]*))?$/.exec(entry)).filter((m) => m && !IGNORED.has(m[1]));
  const name = `relevo-${randomUUID()}`;
  return Promise.all(pushes.map(async (url) => {
    // The remote's URL is a name only an insteadOf of its own turns into the push URL: git rewrites a URL once, by the
    // longest match, so one a pushInsteadOf already rewrote isn't rewritten again. A key with no value is true.
    const env = { GIT_CONFIG_PARAMETERS: [[`remote.${name}.url`, `${name}:`], [`url.${url}.insteadOf`, `${name}:`], ...settings.map(([, key, value]) => [`remote.${name}.${key}`, value])]
      .map(([k, v]) => (v === undefined ? quote(k) : `${quote(k)}=${quote(v)}`)).join(' ') };
    if ((await run(['ls-remote', '--get-url', name], env)).stdout.trim() !== url) throw Error("Relevo couldn't ask origin's push URL what it holds; check the push yourself");
    return first(await run(['ls-remote', name, ref], env));
  }));
}

// A path by its real path, which the sandbox matches; one not made yet by its folder's.
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } };
// A base repository is the person's, whose git folder no agent moves: it is asked once, and again only once it's gone.
const commons = new Map();
export async function commonOf(base) {
  const known = commons.get(base);
  if (known && fs.existsSync(path.join(known, 'HEAD'))) return known;
  const common = fs.realpathSync(path.resolve(base, (await git(base, ['rev-parse', '--git-common-dir'])).stdout.trim()));
  if (commons.size > 100) commons.clear();
  commons.set(base, common);
  return common;
}
// What a change to a repository's objects and refs may write, with `more` (a worktree, a scratch index). The git
// folder's own entries keep their names, so the sandbox refuses one that is a link.
const grants = (common, ...more) => [...['objects', 'refs', 'logs', 'packed-refs', 'packed-refs.lock', 'reftable', 'lfs'].map((p) => path.join(common, p)),
  ...more.map((p) => (p.startsWith(`${common}${path.sep}`) ? p : real(p)))];
// Adding or removing a worktree changes its record too, and relative paths are a setting of the repository.
const records = (common) => ['worktrees', 'config', 'config.lock'].map((p) => path.join(common, p));
// `repo`: the repository to add it to, when the checkout git runs in isn't trusted to say.
const addTree = async (top, args, dest, { repo = null, ...options } = {}) => {
  const common = repo?.common ?? await commonOf(top);
  return sandboxGit(top, [...QUIET, 'worktree', 'add', ...args], { env: repo?.env, writes: grants(common, ...records(common), dest), ...options });
};
// Git removes a worktree and its record, never the main checkout.
const removeTree = async (base, wtPath, flags = [], repo = null) => {
  const common = repo?.common ?? await commonOf(base), admin = (await trustedEnv({ base, common, path: wtPath })).GIT_DIR;
  return sandboxGit(base, [...QUIET, 'worktree', 'remove', ...flags, wtPath], { env: repo?.env, writes: [real(wtPath), ...(admin === common ? [] : [admin]), path.join(common, 'lfs')], timeout: 600000, lfs: true });
};
// Folders an agent can write: the checkout itself and every run's worktree.
// `top` or a folder in it, by the folder itself: another name for it (letter case, /System/Volumes/Data) is no way out.
const within = (p, top) => {
  const t = fs.statSync(top);
  for (let d = p; ; d = path.dirname(d)) {
    const s = fs.statSync(d, { throwIfNoEntry: false });
    if (s && s.dev === t.dev && s.ino === t.ino) return true;
    if (d === path.dirname(d)) return false;
  }
};
const RUNS = `/${WORKTREES.join('/')}/`, agentWritten = (p, top) => within(p, top) || p.includes(RUNS);
const UNLISTED = "This checkout's git folder is not one its repository lists; inspect it before continuing";
const LAYOUT = "Relevo doesn't support this checkout's git layout (a separate git folder, a .git link or a nested submodule): only a .git folder, a worktree or a submodule its superproject lists";
// The repository a checkout's git belongs to, found where the checkout can't change it: the base repository Relevo
// recorded for a run, else a `.git` folder in it, else a repository outside the agents' folders that lists it in a
// record, or a submodule's that its superproject lists.
export async function checkoutRepo(dir, base = null) {
  if (base) { const common = await commonOf(base); return { common, env: await trustedEnv({ base, common, path: dir }) }; }
  // Each path as the disk spells it, so a name in other letter case is still the same folder.
  const top = fs.realpathSync.native(dir), dotGit = path.join(top, '.git'), stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) throw Error('Choose the repository root');
  if (stat.isSymbolicLink()) throw Error(LAYOUT);
  if (stat.isDirectory()) {
    // A `commondir` there would make git use another repository's objects, refs and config. A run's worktree has a
    // `.git` file: a folder there is one an agent made.
    if (fs.lstatSync(path.join(dotGit, 'commondir'), { throwIfNoEntry: false })) throw Error("This checkout's git folder borrows another repository's; inspect it before continuing");
    if (top.includes(RUNS)) throw Error(UNLISTED);
    const common = fs.realpathSync(dotGit);
    return { common, env: withCommon({ GIT_DIR: common, GIT_WORK_TREE: top }, common) };
  }
  const [own, common] = await sandboxGit(top, [...QUIET, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'])
    .then((r) => r.stdout.trim().split('\n').map((p) => fs.realpathSync.native(p)), () => []);
  if (!common || agentWritten(common, top)) throw Error(UNLISTED);
  let env = await trustedEnv({ common, path: top }).catch(() => null);
  // A submodule: its git folder is in its superproject's, under the name whose path is this folder, and names it too.
  const module = /^(.+?)\/\.git\/modules\/(.+)$/.exec(common), superGit = module && fs.lstatSync(path.join(module[1], '.git'), { throwIfNoEntry: false });
  if (!env && own === common && superGit?.isDirectory() && !fs.existsSync(path.join(common, 'commondir'))) {
    const read = (file, key) => sandboxGit(module[1], [...QUIET, 'config', '--file', file, key]).then((r) => r.stdout.trim(), () => '');
    const [named, listed] = [await read(path.join(common, 'config'), 'core.worktree'), await read(path.join(module[1], '.gitmodules'), `submodule.${module[2]}.path`)];
    // Inside the superproject's work tree, by a relative path that doesn't climb out of it.
    const inside = listed && !path.isAbsolute(listed) && !listed.split('/').includes('..') && top !== module[1] && within(top, module[1]);
    if (named && inside && real(path.resolve(common, named)) === top && real(path.resolve(module[1], listed)) === top) env = withCommon({ GIT_DIR: common, GIT_WORK_TREE: top }, common);
  }
  if (!env) throw Error(own === common ? LAYOUT : UNLISTED);
  return { common, env };
}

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
async function copyIncluded(root, dest, env) {
  const list = path.join(root, '.worktreeinclude');
  if (!fs.existsSync(list)) return 0;
  const { stdout } = await sandboxGit(root, [...QUIET, 'ls-files', '-z', '--others', '--ignored', `--exclude-from=${list}`], { env });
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
  if (pr) await outsideGit(top, [...QUIET, 'fetch', '--no-tags', 'origin', `refs/heads/${pr.headRef}`]);
  const baseCommit = (await git(top, ['rev-parse', pr ? 'FETCH_HEAD' : 'HEAD'])).stdout.trim();
  const current = (await git(top, ['branch', '--show-current'])).stdout.trim(), baseBranch = pr ? pr.headRef : BASE_BRANCH.test(current) ? current : '';
  await addTree(top, ['-b', branch, dest, baseCommit], dest, { lfs: true });
  const realDest = fs.realpathSync(dest);
  const copied = await copyIncluded(top, dest);
  if (repoConfig?.setupCommand) {
    const res = await execShellGroup(repoConfig.setupCommand, {
      cwd: realDest, timeoutMs: 180000,
      env: { ...process.env, RELEVO_WORKTREE: realDest, RELEVO_BASE_REPO: top, RELEVO_BRANCH: branch, RELEVO_TASK_TITLE: String(title ?? '') },
    });
    if (res.code !== 0) {
      await removeTree(top, realDest, ['--force']).catch(() => null);
      await outsideGit(top, ['branch', '-D', branch]).catch(() => null);
      const detail = (res.timedOut ? 'timed out after 180s' : String(res.stderr || res.stdout || `exit ${res.code}`).trim().split('\n').pop())?.slice(0, 240);
      throw Error(`Worktree setupCommand failed${detail ? `: ${detail}` : ''}`);
    }
  }
  return { path: realDest, branch, base: top, baseCommit, baseBranch, copied, ...(pr ? { prHead: pr.headRef } : {}) };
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

// Reads the worktree's files and .gitignore, so it runs sandboxed; `lfs` hashes a file again as Git LFS stores it.
const listed = async (wt, args, lfs = false) => {
  const env = await trustedEnv(wt);
  return (await sandboxGit(wt.path, [...QUIET, ...args], { env, ...(lfs ? { writes: [path.join(env.common, 'lfs')], lfs } : {}) })).stdout.split('\0').filter(Boolean);
};
const some = (names) => names.slice(0, 3).map((name) => `“${name}”`).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');

// What accepting would do to the person's own index and files, said before a run starts: it resets the index, and commits
// what is on disk whatever git was told to skip.
export async function assertAdoptable(wt, indexDir = null) {
  await assertNothingInProgress(wt, () => 'Finish or abort it first');
  const staged = ['diff', '--cached', '--name-only', '--no-renames', '-z'], edited = new Set(await listed(wt, ['diff', '--name-only', '--no-renames', '-z'], true));
  const lost = [...(await listed(wt, staged)).filter((name) => edited.has(name)),
    ...(await listed(wt, [...staged, '--diff-filter=D'])).filter((name) => fs.existsSync(path.join(wt.path, name)))];
  if (lost.length) throw Error(`What is staged for ${some(lost)} differs from the file on disk, and a run would lose it. Commit or unstage it first`);
  const modules = (await listed(wt, ['diff', '--cached', '--raw', '--no-renames', '--ignore-submodules=dirty', '-z'])).reduce((names, field, i, all) => (/^:(160000 |\d+ 160000 )/.test(field) ? [...names, all[i + 1]] : names), []);
  if (modules.length) throw Error(`A run never commits a submodule change, and would unstage the one for ${some(modules)}. Commit or unstage it first`);
  const added = new Set(await listed(wt, [...staged, '--diff-filter=A'])), forced = (await listed(wt, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z'])).filter((name) => added.has(name));
  if (forced.length) throw Error(`${some(forced)} is ignored by git and was added by force; a run would unstage it and leave it out. Commit or unstage it first`);
  // A run could never take a changed file whose filter the sandbox leaves off: said now rather than on accept.
  const env = await trustedEnv(wt);
  await withIndex(wt.path, 'HEAD', env, indexDir, async (at) => refuseFiltered(await changedFiltered(wt.path, at), 'adopt'));
  // S is skip-worktree and a lower case letter is assume-unchanged. A sparse checkout has S on files that aren't there.
  const flagged = (await listed(wt, ['ls-files', '-v', '-z'])).filter((line) => /^[Sa-z] /.test(line)).map((line) => line.slice(2));
  if (!flagged.length) return;
  const changed = new Set(await listed(wt, ['diff-tree', '-r', '--name-only', '--no-renames', '-z', 'HEAD', await snapshotTree(wt.path, env, indexDir)]));
  const hidden = flagged.filter((name) => changed.has(name));
  if (hidden.length) throw Error(`${some(hidden)} has changes you told git to skip, and a run would commit them. Undo them, or clear it with git update-index --no-skip-worktree or --no-assume-unchanged`);
}

// Adopts an existing linked worktree created outside Relevo. Never modifies the checkout or deletes it later. Its
// repository is the one checkoutRepo trusts, and its base is the folder that holds that repository's `.git` folder.
export async function adoptWorktree({ path: wtPath, base = null }) {
  if (typeof wtPath !== 'string' || !path.isAbsolute(wtPath)) throw Error('Choose an existing worktree directory');
  if (!fs.existsSync(wtPath) || !fs.statSync(wtPath).isDirectory()) throw Error('This worktree folder does not exist');
  const realWt = fs.realpathSync(wtPath);
  if (!fs.lstatSync(path.join(realWt, '.git'), { throwIfNoEntry: false })) {
    const bare = await sandboxGit(realWt, [...QUIET, 'rev-parse', '--is-bare-repository']).then((r) => r.stdout.trim(), () => null);
    throw Error(bare === 'true' ? 'Bare repositories cannot be adopted as a run' : bare ? 'Choose the worktree root folder' : 'This folder is not a git worktree');
  }
  const repo = await checkoutRepo(realWt), common = fs.realpathSync(repo.common);
  if (repo.env.GIT_DIR === repo.common) throw Error('Choose a linked worktree rather than the main repository checkout');
  const mainRoot = path.dirname(common);
  const own = fs.lstatSync(path.join(mainRoot, '.git'), { throwIfNoEntry: false })?.isDirectory() ? fs.realpathSync(path.join(mainRoot, '.git')) : null;
  // core.worktree puts the main checkout elsewhere. A git folder named .git with no checkout of its own (a bare clone
  // into proj/.git, or --separate-git-dir) is one git itself takes the folder around it for, and so does Relevo.
  const worktreeKey = await sandboxGit(mainRoot, [...QUIET, 'config', '--file', path.join(common, 'config'), 'core.worktree']).then((r) => r.stdout.trim(), () => '');
  if (path.basename(common) !== '.git' || own !== common || worktreeKey || await commonOf(mainRoot) !== common) {
    throw Error("Relevo adopts a worktree only when its repository's git folder is named .git and its main checkout is the folder holding it (no core.worktree)");
  }
  if (base != null) {
    if (typeof base !== 'string' || !path.isAbsolute(base) || !fs.existsSync(base) || !fs.statSync(base).isDirectory()) throw Error('The repository folder does not exist');
    if (fs.realpathSync(base) !== mainRoot) throw Error('This worktree does not belong to the chosen repository');
  }
  if (realWt === mainRoot) throw Error('Choose a linked worktree rather than the main repository checkout');
  const wt = { path: realWt, base: mainRoot, common };
  const head = await wtGit(wt, ['symbolic-ref', '-q', 'HEAD']).then((r) => r.stdout.trim(), () => '');
  if (!head.startsWith('refs/heads/')) throw Error('Detached HEAD worktrees cannot be adopted; check out a branch first');
  const branch = head.slice('refs/heads/'.length);

  const baseBranch = await detectBaseBranch(mainRoot);
  if (!isSafeAdoptedBranch(branch, baseBranch)) throw Error(`“${branch}” is a default branch or has a name a run can't use; check out a feature branch first`);

  const sha = await wtGit(wt, ['rev-parse', '--verify', 'HEAD']).then((r) => r.stdout.trim(), () => '');
  if (!SHA.test(sha)) throw Error('This worktree has no commits yet');
  // Against both at once: a local default branch behind origin would put other people's commits in the run's diff.
  const refs = (await wtGit(wt, ['for-each-ref', '--format=%(refname)', `refs/heads/${baseBranch}`, `refs/remotes/origin/${baseBranch}`])).stdout.split('\n').filter(Boolean);
  const baseCommit = refs.length ? await wtGit(wt, ['merge-base', 'HEAD', ...refs]).then((r) => r.stdout.trim(), () => '') : '';
  if (!SHA.test(baseCommit)) throw Error(`“${branch}” shares no commit with ${baseBranch}, so there is nothing to review it against`);
  return { path: realWt, branch, base: mainRoot, baseBranch, baseCommit, adopted: true };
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
  await outsideGit(top, [...QUIET, 'fetch', '--no-tags', 'origin', `+refs/pull/${pr.number}/head:${ref}`, `+refs/heads/${pr.base}:${baseRef}`]);
  if ((await git(top, ['rev-parse', ref])).stdout.trim() !== pr.head) throw Error('The pull request has new commits; refresh and review again');
  const base = (await git(top, ['merge-base', baseRef, pr.head])).stdout.trim();
  const dest = worktreePath(top, `review-${pr.number}-${pr.head.slice(0, 7)}-${who}`, home);
  let created = false;
  if (fs.existsSync(dest)) {
    if ((await sandboxGit(dest, [...QUIET, 'rev-parse', 'HEAD'])).stdout.trim() !== pr.head) throw Error(`${dest} holds other work; remove it first`);
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    await addTree(top, ['--detach', dest, pr.head], dest, { lfs: !pr.untrusted });
    if (!pr.untrusted) await copyIncluded(top, dest);
    created = true;
  }
  return { path: fs.realpathSync(dest), head: pr.head, base, created };
}

// Relevo's own folder for a snapshot's index and objects, which no agent writes; the system's temporary one without a home.
const scratchOf = (home) => (home ? privateDir(path.join(stateDir(home), 'tmp')) : null);
// `repo` from checkoutRepo: every git here reads its git folder, not the one the checkout's `.git` names.
async function createSnapshotCommit(top, repo, scratch) {
  const read = (args, options = {}) => sandboxGit(top, [...QUIET, ...args], { env: repo.env, ...options });
  let head;
  try { head = (await read(['rev-parse', '--verify', 'HEAD'])).stdout.trim(); }
  catch { throw Error('This repository has no commits yet'); }
  const headTree = (await read(['rev-parse', 'HEAD^{tree}'])).stdout.trim();
  const tree = await snapshotTree(top, repo.env, scratch, { opinion: true });
  let commit = head;
  if (tree !== headTree) {
    const when = new Date().toISOString();
    commit = (await sandboxGit(top, [...QUIET, '-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', head, '-m', 'relevo: second-opinion snapshot'],
      { env: { ...repo.env, ...SNAPSHOT_AUTHOR, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }, writes: [path.join(repo.common, 'objects')] })).stdout.trim();
  }
  return { head, commit, dirty: tree !== headTree };
}

// A detached worktree at a commit capturing the checkout's current working tree (tracked, staged and untracked)
// without touching its real index or working tree. `base`: the repository Relevo recorded for a run's checkout.
export async function prepareSnapshotReview({ root, home, base = null }) {
  if (!path.isAbsolute(root ?? '')) throw Error('Choose a repository');
  const top = fs.realpathSync(root), repo = await checkoutRepo(top, base);
  const { head, commit, dirty } = await createSnapshotCommit(top, repo, scratchOf(home));
  const dest = worktreePath(top, `opinion-${commit.slice(0, 7)}-${randomUUID().slice(0, 6)}`, home);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  await addTree(top, ['--detach', dest, commit], dest, { lfs: true, repo });
  try {
    await copyIncluded(top, dest, repo.env);
    return { path: fs.realpathSync(dest), head: commit, base: head, source: fs.realpathSync(top), dirty };
  } catch (err) {
    await removeTree(top, real(dest), ['--force'], repo).catch(() => null);
    throw err;
  }
}

const DEPENDENCIES = new Set(['node_modules', '.venv', 'venv', 'vendor']);
const PYTHON_VENVS = new Set(['.venv', 'venv']);
const JS_LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);
const JS_INSTALL_INPUTS = new Set([...JS_LOCKFILES, 'package.json', 'pnpm-workspace.yaml', '.npmrc', '.yarnrc', '.yarnrc.yml', '.gitignore']);
const JS_INSTALL_MARKERS = ['.package-lock.json', '.modules.yaml', '.yarn-integrity', '.yarn-state.yml'];
const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const MAX_VENV_TEXT_BYTES = 512 * 1024;
const MAX_MARKER_BYTES = 32 * 1024 * 1024;
const stagingDirFor = (wtPath) => path.join(path.dirname(wtPath), `.${path.basename(wtPath)}.relevo-staging`);
const nmMetaFor = (wtPath) => path.join(path.dirname(wtPath), `.${path.basename(wtPath)}.relevo-nm.json`);

const stripTrailingSep = (p) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p);
const realNative = (p) => {
  try { return fs.realpathSync.native(p); } catch { return fs.realpathSync(p); }
};
function normalizedRoots(sourceDir) {
  const fsRoots = new Set();
  for (const fn of [() => path.resolve(sourceDir), () => fs.realpathSync(sourceDir), () => fs.realpathSync.native(sourceDir)]) {
    try { const r = stripTrailingSep(fn()); if (r) fsRoots.add(r); } catch { /* source may not exist */ }
  }
  const all = new Set(fsRoots);
  for (const r of fsRoots) {
    try { all.add(pathToFileURL(r).href.replace(/\/+$/, '')); } catch { /* ignore */ }
  }
  return { fsRoots: [...fsRoots], all: [...all] };
}

function isPathInsideRoots(candidate, fsRoots) {
  if (!candidate || !fsRoots.length) return false;
  const variants = new Set([stripTrailingSep(path.resolve(candidate))]);
  try { variants.add(stripTrailingSep(realNative(candidate))); } catch { /* target may not exist */ }
  for (const v of variants) {
    const vl = CASE_INSENSITIVE ? v.toLowerCase() : v;
    for (const r of fsRoots) {
      const rl = CASE_INSENSITIVE ? r.toLowerCase() : r;
      if (vl === rl || vl.startsWith(`${rl}${path.sep}`)) return true;
    }
  }
  return false;
}

function isRealSubdirOf(rootDir, targetDir) {
  let realRoot;
  try { realRoot = stripTrailingSep(realNative(rootDir)); } catch { return false; }
  const resolved = stripTrailingSep(path.resolve(targetDir));
  const rel = path.relative(realRoot, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let cur = realRoot;
  for (const seg of rel ? rel.split(path.sep) : []) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return false;
  }
  try { return isPathInsideRoots(realNative(resolved), [realRoot]); } catch { return false; }
}

const AFTER_BOUNDARY = new Set(['/', '\\', "'", '"', ' ', '\t', '\r', '\n', ':', ';', ')', ']', '}', ',', '#', '\0', '?']);
function referencesRoot(text, roots) {
  if (!text || !roots.length) return false;
  const hay = CASE_INSENSITIVE ? text.toLowerCase() : text;
  for (const root of roots) {
    const needle = CASE_INSENSITIVE ? root.toLowerCase() : root;
    let idx = 0;
    while ((idx = hay.indexOf(needle, idx)) !== -1) {
      const prevOk = idx === 0 || !/[A-Za-z0-9._-]/.test(text[idx - 1]);
      const end = idx + needle.length;
      const nextOk = end === text.length || AFTER_BOUNDARY.has(text[end]);
      if (prevOk && nextOk) return true;
      idx += 1;
    }
  }
  return false;
}

// Non-blocking, symlink-safe bounded file reader (never hangs on FIFOs or unbounded files).
function readRegularFileSafe(filePath, { maxBytes, allowBinary = false } = {}) {
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-file' };
    if (allowBinary) {
      const probe = Buffer.allocUnsafe(Math.min(512, Math.max(1, st.size)));
      const pn = fs.readSync(fd, probe, 0, probe.length, 0);
      if (probe.subarray(0, pn).includes(0)) return { ok: true, binary: true, buf: null };
    }
    if (st.size > maxBytes) return { ok: false, reason: 'too-large' };
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fs.readSync(fd, chunkBuf, 0, Math.min(chunkBuf.length, maxBytes + 1 - total), total);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too-large' };
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    return { ok: true, binary: false, buf: Buffer.concat(chunks, total) };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

// Inspects a Python venv for absolute paths pointing back into the writer's checkout (bin wrappers, activation scripts,
// editable .pth/.egg-link/PEP 660 loaders, direct_url.json, or symlinks), failing closed on unreadable or oversized metadata.
export function venvReferencesSource(venvDir, sourceDir) {
  const { fsRoots, all: roots } = normalizedRoots(sourceDir);
  if (!roots.length) return { unsafe: false };
  const rootStat = fs.lstatSync(venvDir, { throwIfNoEntry: false });
  if (!rootStat) return { unsafe: true, match: path.basename(venvDir) };
  if (rootStat.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(venvDir);
      const resolved = path.resolve(path.dirname(venvDir), target);
      if ((path.isAbsolute(target) && referencesRoot(target, roots)) || isPathInsideRoots(resolved, fsRoots)) {
        return { unsafe: true, match: path.basename(venvDir) };
      }
    } catch { return { unsafe: true, match: path.basename(venvDir) }; }
  }
  let realVenv;
  try {
    realVenv = stripTrailingSep(realNative(venvDir));
    fs.readdirSync(venvDir);
  } catch { return { unsafe: true, match: path.basename(venvDir) }; }

  const dirStaysInVenv = (dirPath) => {
    const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (!st) return { exists: false };
    if (st.isSymbolicLink()) {
      try {
        const real = stripTrailingSep(realNative(dirPath));
        if (!isPathInsideRoots(real, [realVenv]) || !fs.statSync(real).isDirectory()) return { exists: true, unsafe: true };
        return { exists: true, unsafe: false, real };
      } catch { return { exists: true, unsafe: true }; }
    }
    if (!st.isDirectory()) return { exists: true, unsafe: true };
    try { return { exists: true, unsafe: false, real: stripTrailingSep(realNative(dirPath)) }; } catch { return { exists: true, unsafe: true }; }
  };

  const inspectSymlinkTarget = (full, rel, { mustStayInVenv = false } = {}) => {
    let target;
    try { target = fs.readlinkSync(full); } catch { return { unsafe: true, match: rel }; }
    const isAbs = path.isAbsolute(target);
    if (isAbs && (referencesRoot(target, roots) || isPathInsideRoots(target, fsRoots))) {
      return { unsafe: true, match: rel };
    }
    let realTarget;
    try { realTarget = stripTrailingSep(realNative(full)); } catch { return { unsafe: true, match: rel }; }
    const staysInVenv = !isAbs && isPathInsideRoots(realTarget, [realVenv]);
    if (!staysInVenv && (isPathInsideRoots(realTarget, fsRoots) || referencesRoot(realTarget, roots))) {
      return { unsafe: true, match: rel };
    }
    if (mustStayInVenv && !isPathInsideRoots(realTarget, [realVenv])) return { unsafe: true, match: rel };
    return { unsafe: false, realTarget };
  };

  for (const binName of ['bin', 'Scripts']) {
    const binDir = path.join(venvDir, binName);
    const info = dirStaysInVenv(binDir);
    if (!info.exists) continue;
    if (info.unsafe) return { unsafe: true, match: binName };
    let entries;
    try { entries = fs.readdirSync(binDir, { withFileTypes: true }); } catch { return { unsafe: true, match: binName }; }
    for (const ent of entries) {
      const full = path.join(binDir, ent.name), rel = `${binName}/${ent.name}`;
      if (ent.isSymbolicLink()) {
        const sym = inspectSymlinkTarget(full, rel);
        if (sym.unsafe) return sym;
        const res = readRegularFileSafe(sym.realTarget, { maxBytes: MAX_VENV_TEXT_BYTES, allowBinary: true });
        if (!res.ok) return { unsafe: true, match: rel };
        if (!res.binary && referencesRoot(res.buf.toString('utf8'), roots)) return { unsafe: true, match: rel };
      } else if (ent.isFile()) {
        const res = readRegularFileSafe(full, { maxBytes: MAX_VENV_TEXT_BYTES, allowBinary: true });
        if (!res.ok) return { unsafe: true, match: rel };
        if (!res.binary && referencesRoot(res.buf.toString('utf8'), roots)) return { unsafe: true, match: rel };
      } else if (!ent.isDirectory()) {
        return { unsafe: true, match: rel };
      }
    }
  }

  const spCandidates = [path.join(venvDir, 'site-packages')];
  const winLib = path.join(venvDir, 'Lib');
  const winLibInfo = dirStaysInVenv(winLib);
  if (winLibInfo.exists) {
    if (winLibInfo.unsafe) return { unsafe: true, match: 'Lib' };
    spCandidates.push(path.join(winLib, 'site-packages'));
  }
  for (const libName of ['lib', 'lib64']) {
    const libDir = path.join(venvDir, libName);
    const info = dirStaysInVenv(libDir);
    if (!info.exists) continue;
    if (info.unsafe) return { unsafe: true, match: libName };
    let children;
    try { children = fs.readdirSync(libDir, { withFileTypes: true }); } catch { return { unsafe: true, match: libName }; }
    for (const child of children) {
      if ((child.isDirectory() || child.isSymbolicLink()) && /^(?:python|pypy)/i.test(child.name)) {
        const pyDir = path.join(libDir, child.name);
        const pyInfo = dirStaysInVenv(pyDir);
        if (pyInfo.unsafe) return { unsafe: true, match: `${libName}/${child.name}` };
        spCandidates.push(path.join(pyDir, 'site-packages'));
      }
    }
  }

  const seenSp = new Set();
  for (const spDir of spCandidates) {
    const info = dirStaysInVenv(spDir);
    if (!info.exists) continue;
    if (info.unsafe) return { unsafe: true, match: path.relative(venvDir, spDir) };
    if (seenSp.has(info.real)) continue;
    seenSp.add(info.real);
    let entries;
    try { entries = fs.readdirSync(spDir, { withFileTypes: true }); } catch { return { unsafe: true, match: path.relative(venvDir, spDir) }; }
    for (const ent of entries) {
      const full = path.join(spDir, ent.name), rel = path.relative(venvDir, full);
      if (ent.isSymbolicLink()) {
        const sym = inspectSymlinkTarget(full, rel, { mustStayInVenv: true });
        if (sym.unsafe) return sym;
        if (/\.(?:pth|egg-link|py)$/i.test(ent.name)) {
          const res = readRegularFileSafe(sym.realTarget, { maxBytes: MAX_VENV_TEXT_BYTES, allowBinary: false });
          if (!res.ok || referencesRoot(res.buf.toString('utf8'), roots)) return { unsafe: true, match: rel };
        } else if (ent.name.endsWith('.dist-info')) {
          return { unsafe: true, match: rel };
        }
      } else if (ent.isFile() && /\.(?:pth|egg-link|py)$/i.test(ent.name)) {
        const res = readRegularFileSafe(full, { maxBytes: MAX_VENV_TEXT_BYTES, allowBinary: false });
        if (!res.ok || referencesRoot(res.buf.toString('utf8'), roots)) return { unsafe: true, match: rel };
      } else if (ent.isDirectory() && ent.name.endsWith('.dist-info')) {
        const directUrl = path.join(full, 'direct_url.json'), duRel = path.relative(venvDir, directUrl);
        const duStat = fs.lstatSync(directUrl, { throwIfNoEntry: false });
        if (!duStat) continue;
        if (!duStat.isFile()) return { unsafe: true, match: duRel };
        const res = readRegularFileSafe(directUrl, { maxBytes: MAX_VENV_TEXT_BYTES, allowBinary: false });
        if (!res.ok) return { unsafe: true, match: duRel };
        const text = res.buf.toString('utf8');
        if (referencesRoot(text, roots)) return { unsafe: true, match: duRel };
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed?.url === 'string' && parsed.url.startsWith('file:')) {
            const urlPath = fileURLToPath(parsed.url);
            if (isPathInsideRoots(urlPath, fsRoots)) return { unsafe: true, match: duRel };
          }
        } catch { return { unsafe: true, match: duRel }; }
      } else if (!ent.isDirectory() && !ent.isFile()) {
        return { unsafe: true, match: rel };
      }
    }
  }
  return { unsafe: false };
}

function sameNodeModulesMarker(sourceDir, wtDir) {
  const srcNm = path.join(sourceDir, 'node_modules'), wtNm = path.join(wtDir, 'node_modules');
  const srcStat = fs.lstatSync(srcNm, { throwIfNoEntry: false });
  const wtStat = fs.lstatSync(wtNm, { throwIfNoEntry: false });
  if (!srcStat?.isDirectory() || !wtStat?.isDirectory()) return false;
  let matched = false;
  for (const marker of JS_INSTALL_MARKERS) {
    const a = path.join(srcNm, marker), b = path.join(wtNm, marker);
    const sa = fs.lstatSync(a, { throwIfNoEntry: false }), sb = fs.lstatSync(b, { throwIfNoEntry: false });
    if (!sa && !sb) continue;
    if (!sa?.isFile() || !sb?.isFile() || sa.size !== sb.size) return false;
    const ra = readRegularFileSafe(a, { maxBytes: MAX_MARKER_BYTES });
    const rb = readRegularFileSafe(b, { maxBytes: MAX_MARKER_BYTES });
    if (!ra.ok || !rb.ok || !ra.buf.equals(rb.buf)) return false;
    matched = true;
  }
  return matched;
}

async function jsInstallInputsHash(wtDir, commit, env) {
  const { stdout } = await sandboxGit(wtDir, [...QUIET, 'ls-tree', '-r', '-z', commit], env ? { env } : {});
  const items = [];
  let hasLockfile = false;
  for (const line of stdout.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const relPath = line.slice(tab + 1), base = path.basename(relPath);
    if (!JS_INSTALL_INPUTS.has(base)) continue;
    if (JS_LOCKFILES.has(base)) hasLockfile = true;
    const oid = line.slice(0, tab).split(' ')[2] ?? '';
    items.push(`${relPath}\0${oid}\n`);
  }
  items.sort();
  return { hasLockfile, hash: createHash('sha256').update(items.join('')).digest('hex') };
}

function readNmMeta(wtPath) {
  const res = readRegularFileSafe(nmMetaFor(wtPath), { maxBytes: 4096 });
  if (!res.ok) return null;
  try {
    const parsed = JSON.parse(res.buf.toString('utf8'));
    return typeof parsed?.inputsHash === 'string' ? parsed : null;
  } catch { return null; }
}

function writeNmMeta(wtPath, inputsHash) {
  try {
    fs.writeFileSync(nmMetaFor(wtPath), JSON.stringify({ inputsHash }), { mode: 0o600 });
  } catch { /* non-fatal: next refresh simply recopies */ }
}

// Refreshes a detached snapshot review worktree from the writer's checkout for a follow-up review round.
// The diff keeps starting at `reviewBase`, or where it meets the writer's HEAD after an amend or a rebase.
export async function refreshSnapshotReview({ source, path: wtPath, reviewBase = null, base: recorded = null, home }) {
  if (!path.isAbsolute(source ?? '') || !path.isAbsolute(wtPath ?? '')) throw Error('Choose a repository and snapshot worktree');
  const realSource = fs.realpathSync(source), realWt = fs.realpathSync(wtPath);
  if (realSource === realWt) throw Error('Snapshot worktree must differ from source repository');
  const repo = await checkoutRepo(realSource, recorded), env = await trustedEnv({ common: repo.common, path: realWt });
  const branch = (await sandboxGit(realWt, [...QUIET, 'branch', '--show-current'], { env })).stdout.trim();
  if (branch) throw Error('Refusing to refresh a non-detached worktree');
  const { head, commit, dirty } = await createSnapshotCommit(realSource, repo, scratchOf(home));
  const base = !SHA.test(reviewBase ?? '') ? head
    : await sandboxGit(realSource, [...QUIET, 'merge-base', reviewBase, head], { env: repo.env }).then((r) => r.stdout.trim() || head, () => head);
  const prevMeta = readNmMeta(realWt);
  // Clear recorded install-input hash before mutating HEAD so an interrupted refresh never retains stale node_modules on retry.
  fs.rmSync(nmMetaFor(realWt), { force: true });
  const writes = grants(repo.common, env.GIT_DIR, realWt);
  await sandboxGit(realWt, [...QUIET, 'checkout', '--detach', '--force', commit], { env, writes, lfs: true });
  let keepNodeModules = false;
  let nextHash = null;
  if (prevMeta?.inputsHash && sameNodeModulesMarker(realSource, realWt)) {
    try {
      const next = await jsInstallInputsHash(realWt, commit, env);
      keepNodeModules = Boolean(next.hasLockfile && next.hash === prevMeta.inputsHash);
      if (keepNodeModules) nextHash = next.hash;
    } catch { keepNodeModules = false; }
  }
  await sandboxGit(realWt, [...QUIET, 'clean', '-fdx', ...(keepNodeModules ? ['-e', '/node_modules/'] : [])], { env, writes });
  if (keepNodeModules && nextHash) writeNmMeta(realWt, nextHash);
  await copyIncluded(realSource, realWt, repo.env);
  return { path: realWt, head: commit, base, source: realSource, dirty };
}

// What the writer installed and git ignores, so the checks run in the snapshot. Copied, not linked: a link inside
// node_modules to a package of the same repository must reach the snapshot's. Cloned where the disk can.
export async function copyDependencies({ source, path: wtPath, signal } = {}) {
  const copied = [], skippedVenvs = [];
  if (signal?.aborted) return { copied, skippedVenvs };
  const realWt = realNative(wtPath);
  const stagingDir = stagingDirFor(realWt);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  const { stdout } = await sandboxGit(source, [...QUIET, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  if (signal?.aborted) return { copied, skippedVenvs };
  const clone = process.platform === 'darwin' ? ['-cR'] : ['-R', '--reflink=auto'];
  const { fsRoots } = normalizedRoots(source);
  const isBrokenLink = (stat, p) => stat.isSymbolicLink() && !fs.existsSync(p);
  const isUnsafeTarget = (stat, p) => {
    if (isBrokenLink(stat, p)) return true;
    if (stat.isSymbolicLink()) {
      try {
        const target = fs.readlinkSync(p);
        const resolved = path.resolve(path.dirname(p), target);
        if (isPathInsideRoots(resolved, fsRoots)) return true;
      } catch { return true; }
    }
    return venvReferencesSource(p, source).unsafe;
  };
  try {
    for (const name of stdout.split('\0').filter((item) => item.endsWith('/')).map((item) => item.slice(0, -1))) {
      if (signal?.aborted) break;
      const base = path.basename(name);
      if (!DEPENDENCIES.has(base)) continue;
      const from = path.join(source, name), to = path.join(realWt, name);
      if (!isRealSubdirOf(realWt, path.dirname(to))) continue;
      const toStat = fs.lstatSync(to, { throwIfNoEntry: false });
      if (PYTHON_VENVS.has(base)) {
        const check = venvReferencesSource(from, source);
        if (check.unsafe) {
          skippedVenvs.push({ path: name, match: check.match });
          if (toStat && isUnsafeTarget(toStat, to)) fs.rmSync(to, { recursive: true, force: true });
          continue;
        }
        if (toStat) {
          if (isUnsafeTarget(toStat, to)) fs.rmSync(to, { recursive: true, force: true });
          else continue;
        }
      } else if (toStat) {
        if (isBrokenLink(toStat, to)) fs.rmSync(to, { recursive: true, force: true });
        else continue;
      }
      fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      const tmp = path.join(stagingDir, `${base}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        await execFile('cp', [...clone, from, tmp], { timeout: 300000, signal });
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') break;
        throw err;
      }
      if (signal?.aborted) break;
      // Re-inspect staged Python venvs inside our private staging folder to close the copy TOCTOU window.
      if (PYTHON_VENVS.has(base)) {
        const stagedCheck = venvReferencesSource(tmp, source);
        if (stagedCheck.unsafe) {
          skippedVenvs.push({ path: name, match: stagedCheck.match });
          fs.rmSync(tmp, { recursive: true, force: true });
          continue;
        }
      }
      fs.renameSync(tmp, to);
      copied.push(name);
      if (name === 'node_modules') {
        try {
          const repo = await checkoutRepo(realNative(source));
          const wtEnv = await trustedEnv({ common: repo.common, path: realWt });
          const { hasLockfile, hash } = await jsInstallInputsHash(realWt, 'HEAD', wtEnv);
          if (hasLockfile) writeNmMeta(realWt, hash);
        } catch { /* non-fatal */ }
      }
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  return { copied, skippedVenvs };
}

// Removes a disposable detached snapshot worktree; never touches the base repository or a branch checkout.
// `base`: the checkout it was made from. `repoBase`: the repository Relevo recorded for it, when that was a run's, so a
// run's worktree that is gone by now still names it.
export async function removeSnapshotReview({ base, path: wtPath, repoBase = null }) {
  if (!base || !wtPath) return false;
  const top = [repoBase, base].find((p) => p && fs.existsSync(p)), realTop = top ? fs.realpathSync(top) : null;
  if (!fs.existsSync(wtPath)) { if (realTop) await outsideGit(realTop, ['worktree', 'prune']).catch(() => null); return false; }
  const realWt = fs.realpathSync(wtPath);
  if (realWt === realTop || (fs.existsSync(base) && realWt === fs.realpathSync(base))) throw Error('Refusing to remove the base repository');
  // A checkout that is gone leaves the snapshot's own record, checked like any other.
  const repo = !top ? await checkoutRepo(realWt) : top === repoBase ? { common: await commonOf(realTop) } : await checkoutRepo(realTop);
  const env = await trustedEnv({ common: repo.common, path: realWt }).catch(() => null);
  if (!env || env.GIT_DIR === repo.common) return false;
  const branch = (await sandboxGit(realWt, [...QUIET, 'branch', '--show-current'], { env })).stdout.trim();
  if (branch) throw Error('Refusing to remove a non-detached worktree');
  await removeTree(realTop ?? repo.common, realWt, ['--force'], repo);
  fs.rmSync(stagingDirFor(realWt), { recursive: true, force: true });
  fs.rmSync(nmMetaFor(realWt), { force: true });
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
  // A file git must hash again reads as Git LFS stores it, or every one would look changed.
  const env = await trustedEnv(wt), dirty = Boolean((await sandboxGit(wt.path, [...QUIET, 'status', '--porcelain', '--ignore-submodules=all'],
    { env, writes: [path.join(env.common, 'lfs')], lfs: true })).stdout.trim());
  const origin = await remoteGit(wt, ['remote', 'get-url', 'origin']).then(() => true, () => false);
  return { exists: true, dirty, ahead: await ahead(wt), origin };
}

// The accepted result becomes one commit on the run branch; ignored files (.env) stay out.
// `git add` looks inside a nested repository whatever the config says, so those (submodules, or one an agent made)
// stay as HEAD has them. `env` names an index that starts at HEAD: in the agents' own, a repository they staged is not new.
const linkedRepos = async (dir, env) => (await sandboxGit(dir, [...QUIET, 'ls-tree', '-r', '-z', 'HEAD'], { env })).stdout.split('\0')
  .filter((line) => line.startsWith('160000 ')).map((line) => line.slice(line.indexOf('\t') + 1));
const untracked = async (dir, env) => (await sandboxGit(dir, [...QUIET, 'ls-files', '-z', '--others', '--exclude-standard'], { env })).stdout.split('\0').filter(Boolean);
// Without --directory git names each untracked repository at any depth as `path/`, and goes no further into it.
const reposIn = (dir, names) => names.filter((name) => name.endsWith('/') && fs.existsSync(path.join(dir, name, '.git'))).map((name) => name.slice(0, -1));

// The repositories in a checkout that its snapshot leaves out, and so what accepting commits does too.
export const leftOutRepos = (dir, tree, env) => withIndex(dir, tree, env, null, async (at) => reposIn(dir, await untracked(dir, at)));

// Stores a crashed snapshot left behind: only Relevo's own names, only real folders, only once an hour old.
const STORE = /^objects-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function sweepStores(indexDir) {
  for (const name of fs.readdirSync(indexDir).filter((n) => STORE.test(n))) {
    const stat = fs.lstatSync(path.join(indexDir, name), { throwIfNoEntry: false });
    if (stat?.isDirectory() && Date.now() - stat.mtimeMs > 3600000) fs.rmSync(path.join(indexDir, name), { recursive: true, force: true });
  }
}
// `opinion`: a second opinion's, which says so when it refuses.
export const snapshotTree = (dir, env, indexDir = null, { opinion = false } = {}) => withIndex(dir, 'HEAD', env, indexDir, async (real) => {
  if (indexDir) sweepStores(indexDir);
  refuseFiltered(await changedFiltered(dir, real), opinion);
  // The add reads every file anew, an unchanged one whose filter is off too, as it is on disk: what it writes goes to a
  // store of the snapshot's own, and only what the final tree needs moves to the repository's, once the checks passed.
  const store = path.join(path.dirname(real.GIT_INDEX_FILE), `objects-${randomUUID()}`);
  const at = { ...real, GIT_OBJECT_DIRECTORY: store };
  Object.defineProperties(at, { writes: { value: real.writes }, common: { value: real.common } });
  fs.mkdirSync(path.join(store, 'info'), { recursive: true }); fs.writeFileSync(path.join(store, 'info', 'alternates'), `${path.join(real.common, 'objects')}\n`);
  try {
    const others = await untracked(dir, at), repos = [...new Set([...await linkedRepos(dir, at), ...reposIn(dir, others)])];
    // The store is thrown away: its objects are compressed once, as they reach the repository.
    await pathspecs(at, ['.', ...repos.map((name) => `:(top,literal,exclude)${name}`)], (specs) => sandboxGit(dir, [...QUIET, '-c', 'core.looseCompression=0', '-c', 'pack.compression=0', 'add', '-A', ...specs], { env: at, writes: at.writes, lfs: true }));
    await assertFiltered(dir, at, opinion);
    const tree = (await sandboxGit(dir, [...QUIET, 'write-tree'], { env: at, writes: at.writes })).stdout.trim();
    await moveObjects(dir, at, real, tree);
    return tree;
  } finally { fs.rmSync(store, { recursive: true, force: true }); }
});
// The objects `tree` needs that HEAD and its tree don't, from the snapshot's store to the repository's, which must
// then have each.
export async function moveObjects(dir, at, real, tree) {
  const wanted = (await sandboxGit(dir, [...QUIET, 'rev-list', '--objects', tree, '--not', 'HEAD', 'HEAD^{tree}'], { env: at })).stdout.split('\n').map((line) => line.split(' ')[0]).filter(Boolean);
  if (!wanted.length) return;
  const input = `${wanted.join('\n')}\n`;
  await importObjects(dir, at.GIT_OBJECT_DIRECTORY, input, { env: real, writes: [path.join(real.common, 'objects')], timeout: 300000 });
  const missing = (await sandboxGit(dir, [...QUIET, 'cat-file', '--batch-check=%(objectname)'], { env: real, input })).stdout.split('\n').filter((line) => / missing$/.test(line));
  if (missing.length) throw Error(`The snapshot's objects didn't reach the repository (${missing[0].split(' ')[0]}); take it again`);
}
// [name, filter] for each file changed or new since the checkout's own index or HEAD whose filter Relevo leaves
// off, read before anything is hashed. Its attributes as git reads them, HEAD's and the work tree's alone each count,
// so that one deleted or turned into a link doesn't hide them.
export async function changedFiltered(dir, at) {
  const off = await filtersOff(dir, at);
  if (!off.size) return [];
  const own = path.join(path.dirname(at.GIT_INDEX_FILE), `own-${randomUUID()}`), from = path.join(at.GIT_DIR, 'index');
  const stat = fs.lstatSync(from, { throwIfNoEntry: false }), names = new Set();
  const read = async (args, env) => (await sandboxGit(dir, [...QUIET, ...args], { env })).stdout.split('\0').filter(Boolean);
  const by = { ...at, GIT_INDEX_FILE: own }, found = new Map();
  try {
    // Its time stays, so that an edit made in the second it was written still counts. Hiding bits don't.
    if (stat?.isFile()) { fs.copyFileSync(from, own); fs.utimesSync(own, stat.atime, stat.mtime); }
    const marked = (await read(['ls-files', '-v', '-z'], by)).filter((line) => /^([a-z]|S) /.test(line)).map((line) => line.slice(2));
    for (const group of groups(marked)) await sandboxGit(dir, [...QUIET, 'update-index', '-q', '--no-skip-worktree', '--no-assume-unchanged', '--', ...group], { env: by, writes: grants(at.common, path.dirname(own)) });
    // A deletion needs no filter.
    for (const args of [['diff-files', '--name-only', '--diff-filter=d', '-z'], ['diff-index', '--cached', '--name-only', '--diff-filter=d', '-z', 'HEAD'], ['ls-files', '-z', '--others', '--exclude-standard']]) {
      for (const name of await read(args, by)) if (!name.endsWith('/')) names.add(name);
    }
    const input = `${[...names].join('\0')}\0`;
    for (const [args, env] of names.size ? [[[], by], [['--source=HEAD'], at], [[], { ...at, GIT_INDEX_FILE: `${own}-none` }]] : []) {
      const out = (await sandboxGit(dir, [...QUIET, 'check-attr', '-z', ...args, '--stdin', 'filter'], { env, lfs: true, input })).stdout.split('\0');
      for (let j = 0; j + 2 < out.length; j += 3) if (off.has(out[j + 2]) && !found.has(out[j])) found.set(out[j], out[j + 2]);
    }
  } finally { fs.rmSync(own, { force: true }); }
  return [...found];
}
// The same words before the add and after it. `opinion`: true for a second opinion, 'adopt' for a worktree to adopt.
function refuseFiltered(moved, opinion) {
  if (!moved.length) return;
  const filter = moved[0][1], files = moved.filter(([, f]) => f === filter).map(([name]) => name);
  const named = `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`;
  const [looks, it] = files.length > 1 ? ['look', 'them'] : ['looks', 'it'];
  const why = filter === 'lfs' ? `as Git LFS would: it can't find git-lfs on your login PATH` : `as the "${filter}" filter would: it runs no filter but Git LFS's`;
  const then = opinion === 'adopt' ? `${filter === 'lfs' ? 'install it, or ' : ''}commit or undo ${it} yourself before adopting this worktree`
    : opinion ? `this second opinion can't run while ${files.length > 1 ? 'they look' : 'it looks'} changed` : `${filter === 'lfs' ? 'install it or ' : ''}commit this run yourself`;
  throw Error(`${named} ${looks} changed, and Relevo can't check or take ${it} ${why}; ${then}`);
}
// Pathspecs from a file of the index's own folder, so that any number of them fits.
async function pathspecs(at, specs, work) {
  const file = path.join(path.dirname(at.GIT_INDEX_FILE), `paths-${randomUUID()}`);
  fs.writeFileSync(file, specs.join('\0'));
  try { return await work([`--pathspec-from-file=${file}`, '--pathspec-file-nul']); } finally { fs.rmSync(file, { force: true }); }
}
// Names in groups whose arguments stay well under the system's limit.
function groups(names) {
  const out = [];
  for (let i = 0, size = 0; i < names.length; i++) {
    if (!out.length || out.at(-1).length >= 4000 || size + names[i].length > 200000) { out.push([]); size = 0; }
    out.at(-1).push(names[i]); size += names[i].length + 1;
  }
  return out;
}
// [name, filter] for each of the names whose filter the sandbox leaves off (`off`, else read).
async function filteredOf(dir, at, names, off = null, source = []) {
  off ??= await filtersOff(dir, at);
  const filtered = [];
  if (!off.size) return filtered;
  if (!names.length) return filtered;
  const out = (await sandboxGit(dir, [...QUIET, 'check-attr', '-z', ...source, '--stdin', 'filter'], { env: at, lfs: true, input: `${names.join('\0')}\0` })).stdout.split('\0');
  for (let j = 0; j + 2 < out.length; j += 3) if (off.has(out[j + 2])) filtered.push([out[j], out[j + 2]]);
  return filtered;
}
// Those of `filtered` that changed since the checkout's own index, which the filter wrote; hiding bits don't count.
// All of them when it can't be read.
async function changedOf(dir, at, filtered) {
  if (!filtered.length) return [];
  const own = path.join(path.dirname(at.GIT_INDEX_FILE), `own-${randomUUID()}`), from = path.join(at.GIT_DIR, 'index');
  const stat = fs.lstatSync(from, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 1 << 30) return filtered;
  try {
    // Its time stays, so that an edit made in the second it was written still counts.
    fs.copyFileSync(from, own); fs.utimesSync(own, stat.atime, stat.mtime);
    const by = { ...at, GIT_INDEX_FILE: own }, writes = grants(at.common, path.dirname(own)), differ = new Set(), wanted = new Set(filtered.map(([name]) => name));
    // Whole-index reads, so that the number of files costs no more calls.
    const lines = (await sandboxGit(dir, [...QUIET, 'ls-files', '-v', '-z'], { env: by })).stdout.split('\0').filter(Boolean);
    const marked = lines.filter((line) => /^([a-z]|S) /.test(line) && wanted.has(line.slice(2)));
    // One the checkout's own index doesn't have is new.
    const known = new Set(lines.map((line) => line.slice(2)));
    for (const name of wanted) if (!known.has(name)) differ.add(name);
    for (const group of groups(marked.map((line) => line.slice(2)))) await sandboxGit(dir, [...QUIET, 'update-index', '-q', '--no-skip-worktree', '--no-assume-unchanged', '--', ...group], { env: by, writes });
    for (const args of [['diff-files'], ['diff-index', '--cached', 'HEAD']]) {
      for (const name of (await sandboxGit(dir, [...QUIET, ...args, '--name-only', '-z'], { env: by })).stdout.split('\0')) differ.add(name);
    }
    return filtered.filter(([name]) => differ.has(name));
  } catch { return filtered; } finally { fs.rmSync(own, { force: true }); }
}
// A file whose filter is off would be taken as it is on disk, not as the filter makes it (git-crypt would commit it in
// the clear). Checked again after the add, for one changed since the check before it, while what the add wrote is
// still in the snapshot's own store. One that didn't change is the one in HEAD again, as git took it anew.
async function assertFiltered(dir, at, opinion = false) {
  const changed = (await sandboxGit(dir, [...QUIET, 'diff-index', '--cached', '--name-only', '--diff-filter=d', '-z', 'HEAD'], { env: at })).stdout.split('\0').filter(Boolean);
  // HEAD's attributes too: one edited to drop a filter would have git take the file as it is on disk.
  const off = await filtersOff(dir, at), byName = new Map([...await filteredOf(dir, at, changed, off, ['--source=HEAD']), ...await filteredOf(dir, at, changed, off)]);
  const filtered = [...byName];
  refuseFiltered(await changedOf(dir, at, filtered), opinion);
  if (filtered.length) {
    await pathspecs(at, filtered.map(([name]) => `:(top,literal)${name}`), (specs) => sandboxGit(dir, [...QUIET, 'reset', '-q', '--no-refresh', 'HEAD', ...specs], { env: at, writes: at.writes }));
  }
}
// An index of its own that starts at `from`, so the checkout's stays as it is. `at`: its env, and `at.writes` what
// adding files may change, in the repository the trusted git folder names (`env`), or the checkout's own.
async function withIndex(dir, from, env, indexDir, work) {
  const own = indexDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-index-'));
  const index = path.join(own ?? indexDir, `relevo-index-${randomUUID()}`), repo = env?.GIT_DIR ? { env, common: env.common } : await checkoutRepo(dir);
  // Grants come from the repository trust was found in, never from git, which follows the folder's own pointers.
  const common = repo.common;
  if (!common) throw Error("Relevo can't tell which repository this checkout's git belongs to; inspect it before continuing");
  const at = { ...repo.env, GIT_INDEX_FILE: index };
  Object.defineProperties(at, { writes: { value: grants(common, path.dirname(index)) }, common: { value: common } });
  try {
    await sandboxGit(dir, [...QUIET, 'read-tree', from], { env: at, writes: at.writes });
    return await work(at);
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
  await wtGit(wt, ['update-ref', '--no-deref', ref, commit]);
  return { ref, commit, at: when };
}

// One snapshot ref, only while it still points at that commit.
export async function dropAttemptRef(base, { ref, commit }) {
  if (!ATTEMPT_REF.test(ref ?? '') || !SHA.test(commit ?? '')) return;
  await outsideGit(base, ['update-ref', '--no-deref', '-d', ref, commit]);
}

// Every snapshot ref of a task goes; the commits go with git's next gc.
export async function dropAttemptRefs(base, taskId) {
  if (!TASK_ID.test(taskId ?? '') || !fs.existsSync(base ?? '')) return 0;
  const refs = (await git(base, ['for-each-ref', '--format=%(refname)', `refs/relevo/attempts/${taskId}/`])).stdout.split('\n').filter((ref) => ATTEMPT_REF.test(ref));
  for (const ref of refs) await outsideGit(base, ['update-ref', '--no-deref', '-d', ref]);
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
  const env = await trustedEnv(wt);
  try { await sandboxGit(wt.path, [...QUIET, 'reset', '-q'], { env, writes: grants(await commonOf(wt.base), env.GIT_DIR), lfs: true }); }
  catch (e) { throw Error(String(e.stderr || e.message).trim().split('\n')[0]); }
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
export async function commitWorktree(wt, title, body, scratch = null) {
  if (!(await worktreeStatus(wt)).dirty) return null;
  return commitReviewedTree(wt, await snapshotTree(wt.path, await trustedEnv(wt), scratch), title, body);
}

// Git LFS still reads git-media's pointers.
const LFS_POINTER = /^[0-9a-f]{40,64} blob \d+\nversion (?:https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1|http:\/\/git-media\.io\/v\/2)\n(?:ext-.*\n)*oid sha256:[0-9a-f]{64}$/m;
// Git LFS uploads from the pre-push hook, which is off here: GitHub would get pointers to files nobody uploaded. Read from
// the new commits themselves, as an agent can edit .gitattributes. A pointer is always under 1 KiB.
async function assertNoLfs(wt, ref, target, command, common = null) {
  common ??= (await trustedEnv(wt)).common;
  const options = { encoding: 'utf8', timeout: 120000, maxBuffer: 512 * 1024 * 1024, env: { ...process.env, ...NO_LAZY } }, known = wt.prHead && SHA.test(wt.baseCommit ?? '') ? [wt.baseCommit] : [];
  // A single-branch clone has no tracking ref for what the person pushed by hand: origin says what it has.
  const at = await originHeads(common, `refs/heads/${target}`).catch(() => []), there = at.every((sha) => sha === at[0]) ? at[0] ?? '' : '';
  if (SHA.test(there) && await commonGit(common, ['cat-file', '-e', `${there}^{commit}`]).then(() => true, () => false)) known.push(there);
  const { stdout: small } = await execFile('git', ['-C', wt.base, ...QUIET, 'rev-list', '--objects', '--no-object-names', '--filter=blob:limit=1024', ref, '--not', '--remotes=origin', ...known], options);
  const reading = execFile('git', ['-C', wt.base, ...QUIET, 'cat-file', '--batch'], options);
  reading.child.stdin.on('error', () => { /* the exit code says why */ });
  reading.child.stdin.end(small);
  if (LFS_POINTER.test((await reading).stdout)) throw Error(`New Git LFS files need the pre-push hook, which Relevo leaves off, so nothing was pushed. Push it yourself from ${wt.base}: ${command}`);
}

// Where git pushes an adopted branch is the person's own setup: anywhere but origin under the same name is refused.
// Tracking origin's default branch is how git leaves a branch cut from it, and it is kept. Read as the push reads it.
async function upstreamOf(wt, ref) {
  const [upstream, remote] = (await remoteGit(wt, ['for-each-ref', '--format=%(upstream)%00%(push:remotename)', ref])).stdout.trim().split('\0');
  const own = [wt.branch, wt.baseBranch].map((name) => `refs/remotes/origin/${name}`);
  if ((upstream && !own.includes(upstream)) || (remote && remote !== 'origin')) throw Error(`${wt.branch} is set to push somewhere other than origin/${wt.branch}; open its pull request yourself`);
  return upstream;
}

// The pull request already open for an adopted branch, or null. Nothing is pushed.
export async function adoptedPullRequest(wt, run = execFile) {
  await upstreamOf(wt, await assertOnRunBranch(wt));
  const origin = await remoteGit(wt, ['remote', 'get-url', 'origin']).then((r) => r.stdout, () => { throw Error('This repository has no origin remote to push the branch to'); });
  // gh runs git of its own: from the base repository, which the agents can't write.
  const { stdout } = await run('gh', ['pr', 'list', '--head', wt.branch, '--state', 'open', '--json', 'url,headRepositoryOwner'], { cwd: wt.base, encoding: 'utf8', timeout: 60000 });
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
  try { await remoteGit(wt, ['remote', 'get-url', 'origin']); } catch { throw Error('This repository has no origin remote to push the run branch to'); }
  const tracked = wt.adopted && await upstreamOf(wt, ref);
  await assertNoLfs(wt, ref, wt.branch, `git push ${tracked ? '' : '-u '}origin ${wt.branch}`);
  await remoteGit(wt, ['push', ...(tracked ? [] : ['-u']), 'origin', `${ref}:${ref}`]);
  // gh runs git of its own, without the flags above: from the base repository, which the agents can't write.
  const { stdout } = await run('gh', ['pr', 'create', '--draft', '--head', wt.branch, ...(BASE_BRANCH.test(wt.baseBranch ?? '') ? ['--base', wt.baseBranch] : []), '--title', title, '--body', body || title],
    { cwd: wt.base, encoding: 'utf8', timeout: 60000 });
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
  await assertNoLfs(wt, ref, wt.prHead, `git push origin ${wt.branch}:${wt.prHead}`);
  try { await remoteGit(wt, ['push', 'origin', `${ref}:refs/heads/${wt.prHead}`]); }
  catch (e) { throw Error(/rejected|non-fast-forward|fetch first/.test(String(e.stderr ?? e.message)) ? `${wt.prHead} moved on GitHub since the run started; nothing was pushed` : String(e.stderr || e.message).trim().slice(0, 300)); }
  return (await wtGit(wt, ['rev-parse', ref])).stdout.trim();
}

// Maintenance's backup of any worktree of `base`, read and pushed from base's git folder: the worktree's `.git`, hooks
// and config.worktree are an agent's to write, so none of them is read.
async function backupRepo(base, wtPath) {
  if (typeof base !== 'string' || typeof wtPath !== 'string' || !path.isAbsolute(base) || !path.isAbsolute(wtPath)) throw Error('Choose an existing worktree');
  const { common } = await checkoutRepo(base);
  await trustedEnv({ common, path: wtPath });
  return { common, top: path.basename(common) === '.git' ? path.dirname(common) : common, run: (args) => commonGit(common, args) };
}
export async function backupRemote({ base, path: wtPath }) {
  const { run } = await backupRepo(base, wtPath);
  return run(['remote', 'get-url', '--push', '--all', 'origin']).then((r) => r.stdout.split('\n').filter(Boolean), () => []);
}
// Never forced: a backup branch that already holds other commits stops it.
export async function pushBackup({ base, path: wtPath, head, name }) {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head ?? '')) throw Error('could not read its commit');
  if (!/^[\w.-]{1,200}$/.test(name ?? '')) throw Error('this worktree has no name a branch can take');
  const { common, top, run } = await backupRepo(base, wtPath), ref = `refs/heads/backup/${name}`;
  await assertNoLfs({ base: top }, head, `backup/${name}`, `git push origin ${head}:${ref}`, common);
  await run(['push', 'origin', `${head}:${ref}`]);
  const at = await originHeads(common, ref);
  if (!at.length || at.some((sha) => sha !== head)) throw Error("GitHub doesn't show the commit");
  return { ref: `backup/${name}` };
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
      await outsideGit(wt.base, ['worktree', 'prune']).catch(() => null);
      const ref = branchRef(wt);
      if (ref && wt.branch !== wt.baseBranch) {
        const count = await countAhead((args) => git(wt.base, [...QUIET, ...args]), wt.baseCommit, ref);
        if (count === 0) branchDeleted = await outsideGit(wt.base, ['branch', '-D', wt.branch]).then(() => true, () => false);
      }
    }
    return { removed: false, branchDeleted };
  }
  if (status.dirty && !discard) throw Error('The worktree has uncommitted changes');
  const listed = (await git(wt.base, ['worktree', 'list', '--porcelain'])).stdout.split('\n').includes(`worktree ${wt.path}`);
  if (!isRunBranch(wt.branch) || !listed) throw Error('This is not a run worktree of its repository');
  await assertHeadKept(wt);
  await removeTree(wt.base, wt.path, discard ? ['--force'] : []);
  const drop = status.ahead === 0 && wt.branch !== wt.baseBranch;
  if (drop) await outsideGit(wt.base, ['branch', '-D', wt.branch]);
  return { removed: true, branchDeleted: drop };
}
