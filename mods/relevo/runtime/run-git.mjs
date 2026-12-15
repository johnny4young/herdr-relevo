// The coordinator's git. What reads or writes a run's files runs in the panels' sandbox (lib/trusted-git.js): the
// worktree, its `.git` and the attributes in it are the agents'. Fetch and push need the network, so they run outside,
// from the base repository, with no hook and only the transports Relevo's remotes use.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { HOOKS, SANDBOX, hooksOff, sandbox } from '../lib/trusted-git.js';

// A missing object is fetched on demand only by a fetch or a push: a promisor remote would start its transport.
const exec = (cmd, args, { cwd, env, timeout = 30000, encoding = 'utf8', lazy = false } = {}) => new Promise((resolve) => {
  execFile(cmd, args, { cwd, env: { ...process.env, ...env, ...(lazy ? {} : { GIT_NO_LAZY_FETCH: '1' }) }, encoding, timeout, maxBuffer: 512 * 1024 * 1024 },
    (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr: String(stderr || (e && typeof e.code !== 'number' ? e.message : '')) }));
});
const inSandbox = sandbox(exec);
// Only node --test on a machine with no sandbox at all (CI's Linux) runs git as it is; elsewhere runs refuse.
const bare = process.env.RELEVO_TEST_NO_SANDBOX === '1' && Boolean(process.env.NODE_TEST_CONTEXT) && !fs.existsSync(SANDBOX);
const failed = (r, args) => Object.assign(Error(String(r.stderr).trim() || `git ${args[0]} failed`), { code: r.code, stdout: r.stdout, stderr: String(r.stderr) });

// The worktree's attributes still convert line endings, but pick no program: every filter is off but Git LFS's, which
// stores a file as a pointer. Git starts it with the shell, so git-lfs and the shell may run, with these commands only.
const lfsProgram = (() => {
  let found;
  return () => (found ??= exec('sh', ['-c', 'command -v git-lfs']).then((r) => {
    try { return r.code === 0 ? [fs.realpathSync(r.stdout.trim()), '/bin/sh', fs.realpathSync('/private/var/select/sh')] : null; } catch { return null; }
  }));
})();
const LFS = [['filter.lfs.process', 'git-lfs filter-process'], ['filter.lfs.clean', 'git-lfs clean -- %f'], ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
  ['filter.lfs.required', 'true'], ['lfs.skipdownloaderrors', 'true']];
const quote = ([k, v]) => `'${k.replaceAll("'", "'\\''")}'='${v.replaceAll("'", "'\\''")}'`;
// Keys that name a program. With the shell allowed for Git LFS, each one but Relevo's filter.lfs.* is blanked.
const COMMANDS = ['^(filter|lfs\\.(extension|customtransfer))\\.', '^lfs\\.standalonetransferagent$', '^core\\.(sshcommand|askpass|editor|pager|fsmonitor|alternaterefscommand)$',
  '^(sequence\\.editor|uploadpack\\.packobjectshook|gpg\\.program|credential\\.helper)$',
  '^(diff\\..*\\.(textconv|command)|merge\\..*\\.driver|gpg\\..*\\.program|credential\\..*\\.helper|remote\\..*\\.(uploadpack|receivepack|vcs))$'].join('|');
// One accept asks a few times in a row: the answer is kept for 2 s.
const asked = new Map();
const programKeys = (cwd, env) => {
  const key = JSON.stringify([cwd, env?.GIT_DIR, env?.GIT_CONFIG_PARAMETERS]), seen = asked.get(key);
  if (seen && Date.now() - seen.at < 2000) return seen.keys;
  if (asked.size > 100) asked.clear();
  const keys = inSandbox(['git', 'config', '--name-only', '-z', '--get-regexp', COMMANDS], { cwd, env })
    .then((r) => String(r.stdout ?? '').split('\0').filter(Boolean));
  asked.set(key, { at: Date.now(), keys });
  return keys;
};
// The filters, Git LFS's aside, that the config gives a command: the sandbox leaves them off.
export const filtersOff = async (cwd, env) => new Set((await programKeys(cwd, env))
  .map((k) => /^filter\.(.+)\.(clean|smudge|process)$/.exec(k)?.[1]).filter((name) => name && name !== 'lfs'));
async function lfsMode(cwd, env) {
  const programs = await lfsProgram(), keys = await programKeys(cwd, env);
  const lfs = Boolean(programs) && keys.some((k) => k.startsWith('filter.lfs.'));
  const off = [...new Set(keys.filter((k) => !lfs || !k.startsWith('filter.lfs.')))].map((k) => [k, '']);
  const params = [...off, ...(lfs ? LFS : [])].map(quote).join(' ');
  return { programs: lfs ? programs : [], env: params ? { GIT_CONFIG_PARAMETERS: [env?.GIT_CONFIG_PARAMETERS, params].filter(Boolean).join(' ') } : {} };
}

// `writes`: what it may change, by real paths. `lfs`: the worktree's attributes and Git LFS, to add or check out files.
export async function sandboxGit(cwd, args, { env, writes = [], encoding, timeout, lfs = false } = {}) {
  if (bare) { const r = await exec('git', args, { cwd, env, encoding, timeout }); if (r.code !== 0) throw failed(r, args); return r; }
  const mode = lfs ? await lfsMode(cwd, env) : null;
  const options = { cwd, writes, encoding, timeout, env: { ...env, ...mode?.env }, ...(mode ? { attributes: true, programs: mode.programs } : {}) };
  const r = await inSandbox(['git', ...args], options);
  if (r.code !== 0) throw failed(r, args);
  return r;
}

// Transports Relevo's remotes use. A setting for one protocol beats protocol.allow, so each other one is named: ext::
// and fd:: can start a program.
const PROTOCOLS = [['allow', 'never'], ['https.allow', 'always'], ['ssh.allow', 'always'], ['file.allow', 'always'],
  ['ext.allow', 'never'], ['fd.allow', 'never'], ['git.allow', 'never'], ['http.allow', 'never']].flatMap(([k, v]) => ['-c', `protocol.${k}=${v}`]);
// Commands that change refs or talk to a remote, and so can start a hook.
const HOOKED = new Set(['fetch', 'push', 'update-ref', 'branch', 'worktree', 'commit-tree']);
// Outside the sandbox: no hook, neither the hooks folder nor the config's, and no alternate refs command.
export async function outsideGit(cwd, args, { env, timeout = 120000 } = {}) {
  const command = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c');
  const off = HOOKED.has(command) ? hooksOff((await exec('git', ['-C', cwd, ...HOOKS], { cwd, env })).stdout) : '';
  const r = await exec('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.alternateRefsCommand=', ...PROTOCOLS, ...args],
    { cwd, timeout, lazy: command === 'fetch' || command === 'push', env: { ...env, ...(off ? { GIT_CONFIG_PARAMETERS: [env?.GIT_CONFIG_PARAMETERS, off].filter(Boolean).join(' ') } : {}) } });
  if (r.code !== 0) throw failed(r, args);
  return r;
}
