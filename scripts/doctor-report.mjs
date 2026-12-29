// What `relevo doctor` adds for --json and --redact: the report's facts, and the names it may show.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseIntegrations } from '../mods/relevo/lib/clis.js';
import { ghLogin } from '../mods/relevo/lib/diagnostics.js';
import { PROVIDERS } from '../mods/relevo/lib/providers.js';
import { QUOTA_POLLING_MODES } from '../mods/relevo/lib/settings.js';
import { RELEVO_MODS } from '../mods/relevo/lib/smoke.js';

export const onPath = (name, env = process.env) => (env.PATH ?? '').split(path.delimiter).some((dir) => { try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; } });
const ask = (name, args, env, timeout) => {
  const r = spawnSync(name, args, { env, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
export const versionOut = (name, env) => onPath(name, env) ? /\d+\.\d+\.\d+\S*/.exec(ask(name, ['--version'], env, 5000).stdout)?.[0] ?? null : null;
// Only yes, no or null: gh's answer also names the account and can show part of its token. It has no time limit,
// because gh can lose the login when it is stopped while it renews it.
export function ghSignedIn(env) {
  const auth = onPath('gh', env) ? ask('gh', ['auth', 'status', '--hostname', 'github.com'], env) : { code: null };
  return auth.code === null ? null : ghLogin(auth).ok;
}

// What --redact may show. Everything else becomes a placeholder.
const VERSION = /^v?\d+(?:\.\d+){0,2}(?:-(?:alpha|beta|rc|nightly)[\d.]*)?$/;
const V = 'v?\\d+(?:\\.\\d+){0,2}(?:_\\d+)?';
const NODE = new RegExp(`^(?:/usr/bin|(?:/usr/local|/opt/homebrew)(?:/(?:Cellar/node(?:@\\d+)?/${V}|opt/node(?:@\\d+)?))?/bin|~/(?:\\.nvm/versions/node/${V}|(?:\\.fnm|\\.local/share/fnm|Library/Application Support/fnm)/node-versions/${V}/installation|\\.volta/tools/image/node/${V}|\\.asdf/installs/nodejs/${V}|\\.local/share/mise/installs/node/${V})/bin)/node$`);
const SMOKE_FAILURE = new RegExp(`^(?:herdr-app does not answer --version|hc does not answer --version|no Relevo mod is installed|mod (?:${RELEVO_MODS.join('|')}) does not load|herdr-app status no longer lists errors|the window reports \\d+ errors?|hc ls --json no longer lists terminals|hc ls --json: a terminal lacks address or state|hc get --json lacks (?:(?:, )?(?:state|status_ms|labels))+|hc get|hc read)(?![\\w-])`);
const HOOK_STATES = new Set(['installed', 'outdated', 'not installed', 'no such folder, skipped', 'settings.json is not valid JSON, left as it is']);
const PUBLIC_ACCOUNTS = new Set([...Object.keys(PROVIDERS), 'best']);

// How doctor writes each thing that can name a person, a client or a repository.
export function names({ root, source, home, redact, env }) {
  const same = (text) => text;
  if (!redact) return { root, source, version: same, node: same, account: same, folder: same, state: same, smoke: same, file: same, keys: same };
  const real = (file) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
  const homes = [path.resolve(home), real(home)];
  const inHome = (file) => { const at = homes.find((dir) => file.startsWith(`${dir}/`)); return at ? `~${file.slice(at.length)}` : file; };
  // Install also copies files the person added to the source, so only the ones git tracks, or a release lists, are Relevo's.
  let listed = '';
  try { listed = fs.readFileSync(path.join(source ?? '', 'FILES'), 'utf8'); } catch { /* a checkout */ }
  const tracked = source ? ask('git', ['-c', 'core.fsmonitor=false', '-C', source, 'ls-files', '-z', 'mods', 'layouts'], env, 5000) : { stdout: '' };
  const files = new Set([...RELEVO_MODS.map((mod) => `mods/${mod}`), ...tracked.stdout.split('\0'), ...listed.split('\n')]);
  const accounts = new Map();
  const account = (key) => {
    if (PUBLIC_ACCOUNTS.has(key)) return key;
    if (!accounts.has(key)) accounts.set(key, `<account-${accounts.size + 1}>`);
    return accounts.get(key);
  };
  const command = (text) => text.startsWith('relevo.launch-') ? `relevo.launch-${account(text.slice(14))}` : /^relevo\.[a-z-]+$/.test(text) ? text : '<command>';
  return {
    root: inHome(path.resolve(root)) === '~/.config/herdr-app' ? '~/.config/herdr-app' : '<herdr-app>',
    source: '<repo>',
    version: (text) => !text || VERSION.test(text) ? text : '<version>',
    node: (file) => NODE.test(inHome(path.resolve(file))) ? inHome(path.resolve(file)) : '<node>',
    account,
    folder: (dir) => dir === '.claude' ? dir : '<folder>',
    state: (text) => HOOK_STATES.has(text) ? text : 'unknown',
    smoke: (text) => SMOKE_FAILURE.exec(text)?.[0] ?? 'another failure',
    file: (rel) => files.has(rel) ? rel : '<file>',
    // A command, or "<keys>: <old command> → <new command>".
    keys: (text) => text.replace(/^(\S+: )?(.+?)(?: → (.+))?$/, (_, combo = '', from, to) => `${combo}${command(from)}${to ? ` → ${command(to)}` : ''}`),
  };
}

// One { account, folder, state } per line of the hook's --check, or null when it can't run.
export function hookCheck(root, env, show) {
  const hook = path.join(root, 'mods/relevo/hooks/relevo-labels.sh');
  if (!fs.existsSync(hook) || !onPath('jq', env)) return null;
  const { code, stdout } = ask('bash', [hook, '--check'], env);
  const accounts = stdout.split('\n').map((line) => /^(.+?) \((.+)\): (.+)$/.exec(line.trim())).filter(Boolean)
    .map(([, account, folder, state]) => ({ account: show.account(account), folder: show.folder(folder), state: show.state(state) }));
  return { ok: code === 0, accounts };
}

// Links in Relevo's mods that lead nowhere, relative to `base`.
export function brokenLinks(base) {
  return RELEVO_MODS.flatMap((mod) => {
    const dir = path.join(base, 'mods', mod);
    let inside = [];
    try { inside = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => path.join(entry.parentPath, entry.name)); } catch { /* missing, or itself a broken link */ }
    return [dir, ...inside].filter((file) => !fs.existsSync(file) && fs.lstatSync(file, { throwIfNoEntry: false })).map((file) => path.relative(base, file));
  });
}

// config.js is the person's code, so it is read and never run. "default" is what this version does without the setting.
export function quotaPolling(text) {
  if (text == null) return null;
  const line = text.split('\n').find((l) => !/^\s*\/\//.test(l) && /\bQUOTA_POLLING\b/.test(l));
  if (!line) return 'default';
  const value = /^\s*export const QUOTA_POLLING\s*=\s*(["'])([^"']*)\1\s*;?\s*(?:\/\/.*)?$/.exec(line)?.[2];
  return value === undefined ? 'unknown' : QUOTA_POLLING_MODES.includes(value) ? value : 'default';
}

// The programs a bug report needs beyond the ones doctor checks.
export function programs(env, show, signedIn) {
  const hooks = onPath('herdr', env) ? parseIntegrations(ask('herdr', ['integration', 'status'], env, 5000).stdout) : {};
  const version = (name) => show.version(versionOut(name, env));
  return {
    git: version('git'),
    gitLfs: version('git-lfs'),
    gh: { version: version('gh'), signedIn },
    agents: Object.fromEntries(Object.values(PROVIDERS).map((p) => [p.key, onPath(p.bin, env) ? { version: version(p.bin), herdrHook: hooks[p.integration]?.state ?? null } : null])),
  };
}
