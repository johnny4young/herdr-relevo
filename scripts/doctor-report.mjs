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
const ask = (name, args, env) => {
  const r = spawnSync(name, args, { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
export const versionOut = (name, env) => onPath(name, env) ? /\d+\.\d+\.\d+\S*/.exec(ask(name, ['--version'], env).stdout)?.[0] ?? null : null;
// Only yes or no: gh's answer also names the account and can show part of its token.
export const ghSignedIn = (env) => onPath('gh', env) ? ghLogin(ask('gh', ['auth', 'status'], env)).ok : null;

// Where a version manager or the system keeps node: nothing in these paths is the person's own name.
const KNOWN_NODE = /^(?:~\/(?:\.nvm|\.volta|\.asdf|\.mise|\.fnm|\.local\/share\/(?:fnm|mise)|Library\/Application Support\/fnm)|\/opt\/homebrew|\/usr)\//;
// The start of each failure smoke.js writes; what follows can hold a path, a machine's name or a program's output.
const SMOKE_FAILURE = new RegExp(`^(?:herdr-app does not answer --version|hc does not answer --version|no Relevo mod is installed|mod (?:${RELEVO_MODS.join('|')}) does not load|herdr-app status no longer lists errors|the window reports \\d+ errors?|hc ls --json|hc get|hc read)(?![\\w-])`);
const PUBLIC_ACCOUNTS = new Set([...Object.keys(PROVIDERS), 'best']);

// How doctor writes each thing that can name a person, a client or a repository. Redacted, it shows only what it
// recognizes, so a name it never saw before is hidden too.
export function names({ root, source, home, redact }) {
  if (!redact) return { root, source, node: (file) => file, account: (key) => key, folder: (dir) => dir, smoke: (text) => text, link: (rel) => rel };
  const real = (file) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
  const homes = [path.resolve(home), real(home)];
  const inHome = (file) => { const at = homes.find((dir) => file.startsWith(`${dir}/`)); return at ? `~${file.slice(at.length)}` : file; };
  const accounts = new Map();
  return {
    root: inHome(path.resolve(root)) === '~/.config/herdr-app' ? '~/.config/herdr-app' : '<herdr-app>',
    source: '<repo>',
    node: (file) => KNOWN_NODE.test(inHome(path.resolve(file))) ? inHome(path.resolve(file)) : '<node>',
    account: (key) => {
      if (PUBLIC_ACCOUNTS.has(key)) return key;
      if (!accounts.has(key)) accounts.set(key, `<account-${accounts.size + 1}>`);
      return accounts.get(key);
    },
    folder: (dir) => dir === '.claude' ? dir : '<folder>',
    smoke: (text) => SMOKE_FAILURE.exec(text)?.[0] ?? 'another failure',
    link: (rel, shipped) => shipped ? rel : '<file>',
  };
}

// One { account, folder, state } per line of the hook's --check, or null when it can't run.
export function hookCheck(root, env, show) {
  const hook = path.join(root, 'mods/relevo/hooks/relevo-labels.sh');
  if (!fs.existsSync(hook) || !onPath('jq', env)) return null;
  const { code, stdout } = ask('bash', [hook, '--check'], env);
  const accounts = stdout.split('\n').map((line) => /^(.+?) \((.+)\): (.+)$/.exec(line.trim())).filter(Boolean)
    .map(([, account, folder, state]) => ({ account: show.account(account), folder: show.folder(folder), state }));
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
export function programs(env) {
  const hooks = onPath('herdr', env) ? parseIntegrations(ask('herdr', ['integration', 'status'], env).stdout) : {};
  return {
    git: versionOut('git', env),
    gitLfs: versionOut('git-lfs', env),
    gh: { version: versionOut('gh', env), signedIn: ghSignedIn(env) },
    agents: Object.fromEntries(Object.values(PROVIDERS).map((p) => [p.key, onPath(p.bin, env) ? { version: versionOut(p.bin, env), herdrHook: hooks[p.integration]?.state ?? null } : null])),
  };
}
