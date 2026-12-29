// The coordinator's git. What reads or writes a run's files runs in the panels' sandbox (lib/trusted-git.js): the
// worktree, its `.git` and the attributes in it are the agents'. Fetch and push need the network, so they run outside,
// from the base repository, with no hook and only the transports Relevo's remotes use.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { TextDecoder } from 'node:util';
import { HOOKS, SANDBOX, hooksOff, sandbox } from '../lib/trusted-git.js';
import { loginEnv } from './process.mjs';
import { WORKTREES } from '../lib/run-folder.js';

// git and git-lfs as the person's terminal finds them: the app's own PATH may have Apple's old git and no Homebrew.
// Only its absolute folders outside the runs' count: a relative one would be looked up in the agent's checkout.
export const toolPath = async () => (await loginEnv()).PATH.split(':').filter((d) => d.startsWith('/') && !`${d}/`.includes(`/${WORKTREES.join('/')}/`)).join(':');
// `group`: a process group of its own, which a timeout stops whole, not just the shell that started a pipeline.
const grouped = (file, args, { cwd, env, timeout, encoding, input }) => new Promise((resolve) => {
  const child = spawn(file, args, { cwd, env, detached: true }), out = [], err = [];
  let late = false;
  const timer = globalThis.setTimeout(() => { late = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }, timeout);
  const text = (parts) => (encoding === 'buffer' ? Buffer.concat(parts) : Buffer.concat(parts).toString(encoding));
  child.stdout.on('data', (d) => out.push(d)); child.stderr.on('data', (d) => err.push(d)); child.stdin.on('error', () => {});
  child.on('error', (e) => { globalThis.clearTimeout(timer); resolve({ code: 1, stdout: text(out), stderr: e.message }); });
  child.on('close', (code) => { globalThis.clearTimeout(timer); resolve({ code: late || code === null ? 124 : code, stdout: text(out), stderr: text(err) }); });
  if (input !== undefined) child.stdin.end(input);
});
// A missing object is fetched on demand only by a fetch or a push: a promisor remote would start its transport.
export const exec = async (cmd, args, { cwd, env, timeout = 30000, encoding = 'utf8', lazy = false, input, group = false } = {}) => {
  const tools = await toolPath(), file = cmd === 'sh' ? '/bin/sh' : cmd, runEnv = { ...process.env, ...env, PATH: env?.PATH ?? tools, ...(lazy ? {} : { GIT_NO_LAZY_FETCH: '1' }) };
  if (group) return grouped(file, args, { cwd, env: runEnv, timeout, encoding, input });
  return new Promise((resolve) => {
    const child = execFile(file, args, { cwd, env: runEnv, encoding, timeout, maxBuffer: 512 * 1024 * 1024 },
      // Killed or out of time reads as 124, never as git's own "nothing found".
      (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : e.killed || e.signal ? 124 : 1) : 0, stdout, stderr: String(stderr || (e && typeof e.code !== 'number' ? e.message : '')) }));
    // What a command reads on --stdin; one that exits first just doesn't read it.
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
};
const inSandbox = sandbox(exec);
// Only node --test on a machine with no sandbox at all (CI's Linux) runs git as it is; elsewhere runs refuse.
const bare = process.env.RELEVO_TEST_NO_SANDBOX === '1' && Boolean(process.env.NODE_TEST_CONTEXT) && !fs.existsSync(SANDBOX);
const failed = (r, args) => Object.assign(Error(String(r.stderr).trim() || `git ${args[0]} failed`), { code: r.code, stdout: r.stdout, stderr: String(r.stderr) });
// Config names as bytes: a regular expression in a UTF-8 locale skips a name that isn't UTF-8 text.
const BYTES = { LC_ALL: 'C' };
const NAMES = new TextDecoder('utf-8', { fatal: true });
// A config listing, or nothing when git found no key; anything else fails, and so does a name that isn't UTF-8 text.
function listed(r, what) {
  if (r.code === 1 && !r.stdout.length && !String(r.stderr).trim()) return '';
  if (r.code !== 0) throw failed(r, [what]);
  try { return NAMES.decode(r.stdout); } catch { throw Error("A name in this repository's config isn't UTF-8 text, so Relevo changed nothing"); }
}
const commandOf = (args) => args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c');

// git-lfs and the git it starts, by real path, looked up again once the one found is gone (an upgrade moves it).
let lfsFound = null;
async function lfsPrograms() {
  if (lfsFound && lfsFound.every((p) => fs.existsSync(p))) return lfsFound;
  const r = await exec('sh', ['-c', 'command -v git-lfs && command -v git']);
  const [lfs, git] = r.code === 0 ? r.stdout.trim().split('\n') : [];
  try { lfsFound = lfs && git ? [fs.realpathSync(lfs), fs.realpathSync(git), '/bin/sh', fs.realpathSync('/private/var/select/sh')] : null; } catch { lfsFound = null; }
  return lfsFound;
}

// Keys that name a program. With the worktree's attributes on, git may start a filter through the shell: each of them
// is blanked but Git LFS's, which gets Relevo's own commands.
const COMMANDS = ['^(filter|lfs\\.(extension|customtransfer)|pager)\\.', '^lfs\\.standalonetransferagent$', '^core\\.(sshcommand|askpass|editor|pager|fsmonitor|alternaterefscommand|gitproxy)$',
  '^(sequence\\.editor|uploadpack\\.packobjectshook|gpg\\.program|gpg\\.ssh\\.defaultkeycommand|gc\\.recentobjectshook|credential\\.helper|diff\\.external|interactive\\.difffilter)$',
  '^((difftool|mergetool|man|browser)\\..*\\.(cmd|path)|trailer\\..*\\.(cmd|command))$',
  '^(diff\\..*\\.(textconv|command)|merge\\..*\\.driver|gpg\\..*\\.program|credential\\..*\\.helper|remote\\..*\\.(uploadpack|receivepack|vcs))$'].join('|');
const HOOK_KEYS = HOOKS.at(-1);
const LFS = "'filter.lfs.process'='git-lfs filter-process' 'filter.lfs.clean'='git-lfs clean -- %f' 'filter.lfs.smudge'='git-lfs smudge -- %f' 'filter.lfs.required'='true' 'lfs.skipdownloaderrors'='true'";
// Read and blanked in the same run as the command, so a key added in between can't be missed.
const QUIETED = `LC_ALL=C _re=$1 _lfs=$2; shift 2; _p=
_esc() { printf %s "$1" | LC_ALL=C sed "s/'/'\\\\\\\\''/g"; }
_keys=$(LC_ALL=C; export LC_ALL; git config --name-only --get-regexp "$_re") || { _rc=$?; [ "$_rc" -eq 1 ] || exit "$_rc"; }
while IFS= read -r _k; do
  case $_k in
    "") ;;
    hook.*) _n=\${_k#hook.}; _p="$_p 'hook.$(_esc "\${_n%.*}").enabled'='false'";;
    filter.lfs.*) [ "$_lfs" = 1 ] || _p="$_p '$(_esc "$_k")'=''";;
    *) _p="$_p '$(_esc "$_k")'=''";;
  esac
done <<EOF
$_keys
EOF
[ "$_lfs" = 1 ] && case $_keys in *filter.lfs.*) _p="$_p ${LFS}";; esac
[ -z "$_p" ] || export GIT_CONFIG_PARAMETERS="\${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }\${_p# }"
git "$@"`;
// Commands that change nothing a hook watches.
const UNHOOKED = new Set(['write-tree', 'commit-tree', 'bundle', 'clean', 'status', 'diff', 'diff-index', 'diff-files', 'ls-files', 'ls-tree', 'rev-parse', 'cat-file', 'check-attr', 'config', 'merge-base']);

// `writes`: what it may change, by real paths. `lfs`: the worktree's attributes and Git LFS, to add or check out files.
export async function sandboxGit(cwd, args, { env, writes = [], encoding, timeout, lfs = false, input } = {}) {
  if (bare) { const r = await exec('git', args, { cwd, env, encoding, timeout, input }); if (r.code !== 0) throw failed(r, args); return r; }
  const hooked = writes.length > 0 && !UNHOOKED.has(commandOf(args));
  const programs = lfs ? await lfsPrograms() : null;
  // The git git-lfs starts is found on PATH: the one the sandbox allows comes first.
  const runEnv = programs ? { ...env, PATH: `${path.dirname(programs[1])}:${await toolPath()}` } : env;
  const options = { cwd, writes, encoding, timeout, input, env: runEnv, ownHooks: true, ...(lfs ? { attributes: true, programs: programs ?? [] } : {}) };
  const r = lfs || hooked
    ? await inSandbox(['sh', '-c', QUIETED, 'sh', lfs ? `${HOOK_KEYS}|${COMMANDS}` : HOOK_KEYS, programs ? '1' : '0', ...args], options)
    : await inSandbox(['git', ...args], options);
  if (r.code !== 0) throw failed(r, args);
  return r;
}
// Objects `input` names, from the object store `from` into the repository's, by a pack git streams from one sandboxed
// git to another: none passes through Relevo, and the one that takes them works out each id again. They land loose, so
// a repack running meanwhile can't drop them before a ref holds them; the pack is only a pipe, so it isn't compressed.
// No pipefail, which some /bin/sh abort on: pack-objects' status comes out on fd 3, unpack-objects' is the pipeline's.
export const IMPORT = `f=$1; exec 4>&1; packed=$({ { GIT_OBJECT_DIRECTORY=$f git -c pack.compression=0 pack-objects -q --stdout --window=0 3>&-; echo $? >&3; } | git unpack-objects -q >&4 3>&-; } 3>&1) && [ "$packed" = 0 ]`;
export async function importObjects(cwd, from, input, { env, writes, timeout } = {}) {
  const r = bare ? await exec('sh', ['-c', IMPORT, 'sh', from], { cwd, env, timeout, input, group: true })
    : await inSandbox(['sh', '-c', IMPORT, 'sh', from], { cwd, env, writes, timeout, input, group: true });
  if (r.code !== 0) throw failed(r, ['unpack-objects']);
}
// The filters, Git LFS's aside, that the config gives a command: the sandbox leaves them off.
// Git LFS's too while git-lfs can't be found. Plain git (CI's Linux) runs every filter. A read that fails fails the step.
export async function filtersOff(cwd, env) {
  if (bare) return new Set();
  const lfs = Boolean(await lfsPrograms());
  const read = await inSandbox(['git', 'config', '--name-only', '-z', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'], { cwd, env: { ...env, ...BYTES }, encoding: 'buffer' });
  return new Set(listed(read, 'config').split('\0').map((k) => /^filter\.(.+)\.(clean|smudge|process)$/.exec(k)?.[1]).filter((name) => name && !(lfs && name === 'lfs')));
}

// Transports Relevo's remotes use. A setting for one protocol beats protocol.allow, so each other one is named: ext::
// and fd:: can start a program. Submodules aren't fetched or pushed: their config isn't the base repository's.
const PROTOCOLS = [['allow', 'never'], ['https.allow', 'always'], ['ssh.allow', 'always'], ['file.allow', 'always'],
  ['ext.allow', 'never'], ['fd.allow', 'never'], ['git.allow', 'never'], ['http.allow', 'never']].flatMap(([k, v]) => ['-c', `protocol.${k}=${v}`])
  .concat(['-c', 'push.recurseSubmodules=no', '-c', 'fetch.recurseSubmodules=no']);
// Commands that change refs, check out files or talk to a remote, and so can start a hook.
const HOOKED = new Set(['fetch', 'push', 'update-ref', 'branch', 'worktree', 'commit-tree', 'reset', 'rebase', 'checkout', 'merge', 'commit', 'cherry-pick']);
// Outside the sandbox: no hook, neither the hooks folder nor the config's, and no alternate refs command.
export async function outsideGit(cwd, args, { env, timeout = 120000 } = {}) {
  const command = commandOf(args);
  const off = HOOKED.has(command) ? hooksOff(listed(await exec('git', ['-C', cwd, ...HOOKS], { cwd, env: { ...env, ...BYTES }, encoding: 'buffer' }), 'config')) : '';
  const r = await exec('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.alternateRefsCommand=', ...PROTOCOLS, ...args],
    { cwd, timeout, lazy: command === 'fetch' || command === 'push', env: { ...env, ...(off ? { GIT_CONFIG_PARAMETERS: [env?.GIT_CONFIG_PARAMETERS, off].filter(Boolean).join(' ') } : {}) } });
  if (r.code !== 0) throw failed(r, args);
  return r;
}
// The repository's own settings that name a program, set back to the person's global or system ones: for git run
// outside the sandbox in a checkout of the agents' files, where signing still needs gpg or ssh and their agent. Quoted
// for GIT_CONFIG_PARAMETERS, so a name with `=` in it stays whole.
// `signs`: the command signs commits when commit.gpgSign says so; a signer only the repository names stops it.
export async function personsPrograms(cwd, { signs = false } = {}) {
  const args = ['config', '--show-scope', '-z', '--get-regexp', `${COMMANDS}|^commit\\.gpgsign$`], options = { cwd, env: BYTES, encoding: 'buffer' };
  const all = listed(bare ? await exec('git', args, options) : await inSandbox(['git', ...args], options), 'config').split('\0').filter(Boolean).reduce((found, field, i, list) => (i % 2 ? found : [...found, [field, ...list[i + 1].split(/\n(.*)/s)]]), []);
  const entries = all.filter(([, k]) => k !== 'commit.gpgsign');
  const kept = (key) => entries.filter(([scope, k]) => k === key && (scope === 'global' || scope === 'system')).map(([, , v]) => v ?? '');
  // The repository's own: the command line's are Relevo's (fsmonitor off).
  const own = [...new Set(entries.filter(([scope]) => scope === 'local' || scope === 'worktree').map(([, k]) => k))];
  const signing = signs && /^(true|yes|on|1)$/i.test(all.filter(([, k]) => k === 'commit.gpgsign').at(-1)?.[2] ?? '');
  const signer = signing && own.find((k) => /^gpg\.([^.]+\.)?program$/.test(k) && !kept(k).length);
  if (signer) throw Error(`Only this repository's config names ${signer}, and Relevo signs only with the programs your global config names; set it there or restack yourself`);
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  return own.flatMap((k) => ['', ...kept(k)].map((v) => `${quote(k)}=${quote(v)}`)).join(' ');
}
// A read for the reviewer's diff, sandboxed, cut at `limit` like the runtime's run().
export async function sandboxRead(cwd, args, { env, timeout, limit = Infinity } = {}) {
  const r = bare ? await exec('git', args, { cwd, env, timeout }) : await inSandbox(['git', ...args], { cwd, env, timeout });
  const truncated = String(r.stdout).length > limit;
  return { ...r, stdout: truncated ? String(r.stdout).slice(0, limit) : r.stdout, truncated, ...(truncated ? { code: 124 } : {}) };
}
