import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';
import { shellArgv } from '../lib/session-env.js';
export function run(argv, { cwd, timeout = 60000, limit = 65536, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    // A character split between two chunks stays whole.
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '', stopped = false;
    const timer = setTimeout(() => { stopped = true; child.kill('SIGTERM'); }, timeout);
    const kill = setTimeout(() => { if (stopped) child.kill('SIGKILL'); }, timeout + 1000);
    const collect = (stream, text) => {
      if (stream === 'out') stdout += text; else stderr += text;
      if (stdout.length + stderr.length > limit) { stopped = true; child.kill('SIGTERM'); stdout = stdout.slice(0, limit); stderr = stderr.slice(0, limit); }
    };
    child.stdout.on('data', (chunk) => collect('out', chunk.toString()));
    child.stderr.on('data', (chunk) => collect('err', chunk.toString()));
    child.on('error', (error) => { clearTimeout(timer); clearTimeout(kill); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); clearTimeout(kill); resolve({ code: stopped ? 124 : code ?? 1, stdout, stderr, truncated: stopped }); });
  });
}

// Checks find their commands as the person's terminal does: the coordinator itself runs under the Herdr core's
// PATH, which lacks what a login shell adds (fnm, nvm, Homebrew). If the login shell fails, the node running this still counts.
export const readLoginEnv = (runImpl = run) => runImpl(shellArgv('printf "\\n__relevo_path__%s" "$PATH"'), { timeout: 15000 })
  .then((r) => (r.code === 0 ? r.stdout.split('__relevo_path__').at(-1).trim() : ''), () => '')
  .then((login) => ({ ...process.env, PATH: [login || process.env.PATH, path.dirname(process.execPath)].filter(Boolean).join(path.delimiter) }));
let found;
export const loginEnv = () => (found ??= readLoginEnv());

// Checks keep the tail of their output (where failures print) and run in their own
// process group so a timeout or cancel also stops the processes they started.
// A stopped check answers within two seconds, even if a process that left the group holds its output open.
// `started` gets its pid at once, and can return what to do when that process ends.
export function runCheck(argv, { cwd, timeout = 60000, maxOutput = 16384, signal, env, started } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const ended = child.pid && started?.(child.pid);
    if (ended) child.once('exit', ended);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '', stopped = null, hard;
    const group = (sig) => { try { process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const stop = (reason) => {
      if (stopped) return;
      stopped = reason; group('SIGTERM');
      hard = setTimeout(() => { group('SIGKILL'); hard = setTimeout(abandon, 1000); }, 1000);
    };
    const timer = setTimeout(() => stop('timeout'), timeout);
    const onAbort = () => stop('cancelled');
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const tail = (text, chunk) => (text + chunk).slice(-maxOutput);
    child.stdout.on('data', (chunk) => { stdout = tail(stdout, chunk.toString()); });
    child.stderr.on('data', (chunk) => { stderr = tail(stderr, chunk.toString()); });
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const abandon = () => { done(); child.stdout.destroy(); child.stderr.destroy(); child.unref(); resolve({ code: stopped, stdout, stderr }); };
    child.on('error', (error) => { done(); clearTimeout(hard); reject(error); });
    child.on('close', (code) => {
      done();
      if (stopped) group('SIGKILL');
      clearTimeout(hard);
      resolve({ code: stopped ?? code ?? 1, stdout, stderr });
    });
  });
}

// English dates in UTC, whatever the caller's settings. Plain C would escape the accents in a path.
const psEnv = () => ({ ...process.env, LC_ALL: 'C.UTF-8', TZ: 'UTC' });
const PS_IDENTITY = /^(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/s;

export function processCommand(pid, { spawnImpl = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const ps = spawnImpl('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, env: psEnv() });
  if (ps.error || ps.signal != null || (ps.status != null && ps.status !== 0)) return null;
  const command = String(ps.stdout ?? '').trim();
  return command || null;
}

// Reads state, UTC start time and command line in one ps call; returns null if gone/zombie, undefined if ps errored.
export function processIdentity(pid, { spawnImpl = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const ps = spawnImpl('ps', ['-ww', '-o', 'stat=', '-o', 'lstart=', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8', timeout: 3000, env: psEnv(),
  });
  if (ps.error || ps.signal != null) return undefined;
  if (ps.status != null && ps.status !== 0) {
    return String(ps.stderr ?? '').trim() ? undefined : null;
  }
  const line = String(ps.stdout ?? '').trim();
  if (!line) return null;
  if (/^Z\S*(?:\s|$)/.test(line)) return null;
  const match = PS_IDENTITY.exec(line);
  if (!match) return undefined;
  return { started: match[2].replace(/\s+/g, ' '), command: (match[3] ?? '').trim() };
}

let cachedSelf = null;
export function selfProcessIdentity() {
  if (!cachedSelf) {
    const id = processIdentity(process.pid);
    if (id) cachedSelf = id;
  }
  return cachedSelf;
}

export function sameProcessOwner(owner, { identity = processIdentity } = {}) {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return false;
  const hasStarted = Object.hasOwn(owner, 'started');
  const hasCommand = Object.hasOwn(owner, 'command');
  if ((hasStarted && (typeof owner.started !== 'string' || !owner.started)) ||
      (hasCommand && (typeof owner.command !== 'string' || !owner.command))) return false;
  const current = identity(owner.pid);
  if (current === undefined) return true;
  if (!current) return false;
  if (hasStarted && current.started !== owner.started) return false;
  if (hasCommand && current.command !== owner.command) return false;
  return true;
}
