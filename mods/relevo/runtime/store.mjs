import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout } from 'node:timers';

export const MAX_TASKS = 200;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export const emptyState = () => ({ version: 1, revision: 0, tasks: [], events: [], preferences: [], engine: { enabled: false, maxConcurrent: 2 } });
export const uid = () => crypto.randomUUID();
export function stateDir(home) {
  if (!path.isAbsolute(home) || path.resolve(home) === path.parse(home).root) throw Error('An explicit application home is required');
  return path.join(home, 'relevo-workflow');
}
export function privateDir(dir) {
  const absolute = path.resolve(dir);
  for (let current = absolute; current !== path.dirname(current); current = path.dirname(current)) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw Error('Workflow paths cannot traverse symlinks');
  }
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  return absolute;
}
export function ensurePrivateDir(dir, boundary = null, { enforceMode = false } = {}) {
  const target = path.resolve(dir);
  const stop = boundary ? path.resolve(boundary) : null;
  if (stop) {
    const prefix = stop.endsWith(path.sep) ? stop : `${stop}${path.sep}`;
    if (target !== stop && !target.startsWith(prefix)) {
      const err = Error(`Refusing state path outside boundary: ${target}`);
      err.code = 'UNSAFE_FILE';
      throw err;
    }
  }
  let existed = false;
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      const err = Error(`Refusing non-directory state path: ${target}`);
      err.code = 'UNSAFE_FILE';
      throw err;
    }
    existed = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  let cur = target;
  while (cur) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        const err = Error(`Refusing non-directory state path: ${cur}`);
        err.code = 'UNSAFE_FILE';
        throw err;
      }
      if (!stop || cur === stop) break;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (stop && cur === stop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(target);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    const err = Error(`Refusing non-directory state path: ${target}`);
    err.code = 'UNSAFE_FILE';
    throw err;
  }
  if (!existed || enforceMode) fs.chmodSync(target, 0o700);
  return target;
}
function assertRegularOrMissing(target) {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      const err = Error(`Refusing unsafe state file: ${target}`);
      err.code = 'UNSAFE_FILE';
      throw err;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}
export function readRegularJson(file, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const target = path.resolve(file);
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      const err = Error(`Refusing non-file state path: ${target}`);
      err.code = 'UNSAFE_FILE';
      throw err;
    }
    if (st.size > maxBytes) {
      const err = Error(`State file exceeds size limit: ${target}`);
      err.code = 'TOO_LARGE';
      throw err;
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.subarray(0, offset).toString('utf8');
    if (!text.trim()) return { status: 'empty' };
    try {
      return { status: 'ok', data: JSON.parse(text) };
    } catch {
      const err = Error(`Corrupt JSON state file: ${target}`);
      err.code = 'CORRUPT_JSON';
      throw err;
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing' };
    if (err?.code === 'ELOOP' || err?.code === 'EISDIR' || err?.code === 'EOPNOTSUPP' || err?.code === 'ENXIO') {
      const unsafe = Error(`Refusing unsafe state file: ${target}`);
      unsafe.code = 'UNSAFE_FILE';
      throw unsafe;
    }
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
export function atomicText(file, text, { boundary = null } = {}) {
  const target = path.resolve(file);
  const dir = ensurePrivateDir(path.dirname(target), boundary);
  assertRegularOrMissing(target);
  const temp = path.join(dir, `.${path.basename(target)}.${uid()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    assertRegularOrMissing(target);
    fs.renameSync(temp, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* ignore */ }
  }
}
export function atomic(file, value) {
  atomicText(file, JSON.stringify(value, null, 2));
}
export function validateState(doc) {
  if (doc?.version !== 1 || !Number.isSafeInteger(doc.revision) || !Array.isArray(doc.tasks) || doc.tasks.length > MAX_TASKS ||
      !Array.isArray(doc.events) || !Array.isArray(doc.preferences) || !doc.engine || typeof doc.engine.enabled !== 'boolean' ||
      !Number.isInteger(doc.engine.maxConcurrent) || doc.engine.maxConcurrent < 1 || doc.engine.maxConcurrent > 2 ||
      (doc.plans !== undefined && (!Array.isArray(doc.plans) || doc.plans.length > 200))) throw Error('Invalid workflow state; original file preserved');
  const planIds = new Set();
  for (const plan of doc.plans ?? []) {
    if (!plan?.id || planIds.has(plan.id) || !plan.goalId || !Number.isSafeInteger(plan.goalVersion) ||
        !Array.isArray(plan.taskIds) || !Array.isArray(plan.stepIds) || plan.taskIds.length !== plan.stepIds.length ||
        !['planned', 'started', 'cancelled'].includes(plan.state) || typeof plan.createdAt !== 'string') throw Error('Invalid workflow plan');
    planIds.add(plan.id);
  }
  const ids = new Set();
  for (const task of doc.tasks) {
    if (!task.id || ids.has(task.id) || !Array.isArray(task.attempts) || !Array.isArray(task.decisions) || !Array.isArray(task.messages) || !Array.isArray(task.evidence) ||
        !Array.isArray(task.dependsOn) || !Array.isArray(task.checks) || !Array.isArray(task.checksResult) || !path.isAbsolute(task.root ?? '') ||
        (task.waitingReason !== undefined && task.waitingReason !== null && (typeof task.waitingReason !== 'string' || task.waitingReason.length > 1000)) ||
        (task.waitsFor != null && (typeof task.waitsFor !== 'string' || task.waitsFor.length > 500)) ||
        !['planned', 'ready', 'running', 'blocked', 'needs_review', 'needs_you', 'accepted', 'failed', 'cancelled'].includes(task.state)) throw Error('Invalid workflow task');
    ids.add(task.id);
  }
  return doc;
}
export function readState(home) {
  const dir = stateDir(home), file = path.join(dir, 'state.json');
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw Error('Workflow state directory is unsafe');
  if (!fs.existsSync(file)) return emptyState();
  if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 8 * 1024 * 1024) throw Error('Workflow state is unsafe or full');
  return validateState(JSON.parse(fs.readFileSync(file, 'utf8')));
}
export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
const BUSY = 'Workflow is busy; retry shortly';
// A crash can leave a guard or an ownerless lock behind; stays comfortably above `ps` liveness timeouts.
const ABANDONED_MS = 15000;
const abandoned = (dir) => { try { return Date.now() - fs.lstatSync(dir).mtimeMs > ABANDONED_MS; } catch { return false; } };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let holding = false;

// A lock directory owned by one live pid. The guard serializes reclamation, so a second
// process never removes a new owner's lock. `errors` names each refusal for the caller.
// `owns(pid)`: whether a live pid is still the lock's owner and not another process that got its number.
export function acquireOwned(dir, name, { pid = process.pid, reclaimAbandoned = false, errors, owns = () => true }) {
  const lock = path.join(dir, `${name}.lock`), guard = path.join(dir, `${name}.acquire`);
  try { fs.mkdirSync(guard, { mode: 0o700 }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (reclaimAbandoned && abandoned(guard)) try { fs.rmdirSync(guard); } catch { /* another process reclaimed it */ }
    throw Error(errors.guard);
  }
  const guardIno = fs.lstatSync(guard).ino;
  const token = uid();
  try {
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stat;
      try { stat = fs.lstatSync(lock); }
      catch (statErr) {
        if (statErr.code === 'ENOENT') throw Error(errors.guard);
        throw statErr;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error(errors.unsafe);
      const ownerFile = path.join(lock, 'owner.json');
      let owner = null;
      try { if (!fs.lstatSync(ownerFile).isFile()) throw Error(); owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); }
      catch { if (!reclaimAbandoned || fs.existsSync(ownerFile) || !abandoned(lock)) throw Error(errors.incomplete); }
      if (owner && alive(owner.pid) && owns(owner.pid)) throw Error(errors.held);
      if (owner) fs.unlinkSync(ownerFile);
      fs.rmdirSync(lock); fs.mkdirSync(lock, { mode: 0o700 });
    }
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid, token }), { flag: 'wx', mode: 0o600 });
  } finally {
    // Only remove our own guard directory so a slow holder never deletes a successor's reclaimed guard.
    try { if (fs.lstatSync(guard).ino === guardIno) fs.rmdirSync(guard); } catch { /* already reclaimed */ }
  }
  return { lock, token };
}

export function releaseOwned({ lock, token }) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
    if (owner.token === token) { fs.unlinkSync(path.join(lock, 'owner.json')); fs.rmdirSync(lock); }
  } catch { /* A replaced or incomplete lock must remain untouched. */ }
}

export const LOCK_BUSY = 'State lock is busy; retry shortly';
const LOCK_ERRORS = { guard: LOCK_BUSY, unsafe: 'Unsafe state lock', incomplete: LOCK_BUSY, held: LOCK_BUSY };
const heldLocks = new Set();

function nextDelay(delay, remaining) {
  const jitter = Math.floor(Math.random() * Math.min(delay, 25));
  return Math.min(Math.max(5, delay + jitter), remaining);
}

export function withFileLock(dir, name, fn, { waitMs = 5000, boundary = null } = {}) {
  const safeDir = ensurePrivateDir(dir, boundary);
  const key = `${safeDir}\0${name}`;
  if (heldLocks.has(key)) {
    const err = Error(LOCK_BUSY);
    err.code = 'LOCK_BUSY';
    throw err;
  }
  const deadline = Date.now() + waitMs;
  let acquired, delay = 10;
  for (;;) {
    try { acquired = acquireOwned(safeDir, name, { reclaimAbandoned: true, errors: LOCK_ERRORS }); break; }
    catch (e) {
      if (e.message === LOCK_ERRORS.unsafe) e.code = 'UNSAFE_FILE';
      if (e.message !== LOCK_BUSY) throw e;
      const remaining = deadline - Date.now();
      if (remaining <= 0) { e.code = 'LOCK_BUSY'; throw e; }
      pause(nextDelay(delay, remaining));
      delay = Math.min(delay * 2, 50);
    }
  }
  heldLocks.add(key);
  try {
    const result = fn(safeDir);
    if (result && typeof result.then === 'function') throw Error('Synchronous file lock callback must not return a Promise');
    return result;
  } finally {
    heldLocks.delete(key);
    releaseOwned(acquired);
  }
}

export async function withFileLockAsync(dir, name, fn, { waitMs = 5000, boundary = null } = {}) {
  const safeDir = ensurePrivateDir(dir, boundary);
  const key = `${safeDir}\0${name}`;
  const deadline = Date.now() + waitMs;
  let acquired, delay = 10;
  for (;;) {
    try { acquired = acquireOwned(safeDir, name, { reclaimAbandoned: true, errors: LOCK_ERRORS }); break; }
    catch (e) {
      if (e.message === LOCK_ERRORS.unsafe) e.code = 'UNSAFE_FILE';
      if (e.message !== LOCK_BUSY) throw e;
      const remaining = deadline - Date.now();
      if (remaining <= 0) { e.code = 'LOCK_BUSY'; throw e; }
      const sleepMs = nextDelay(delay, remaining);
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
      delay = Math.min(delay * 2, 50);
    }
  }
  heldLocks.add(key);
  try {
    return await fn(safeDir);
  } finally {
    heldLocks.delete(key);
    releaseOwned(acquired);
  }
}

export function updateLocked(file, mutate, {
  waitMs = 5000,
  boundary = null,
  maxBytes = 8 * 1024 * 1024,
  defaultValue = () => ({}),
  trailingNewline = false,
} = {}) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  const lockName = `.${path.basename(target)}`;
  return withFileLock(dir, lockName, () => {
    const read = readRegularJson(target, { maxBytes });
    const current = read.status === 'ok' ? read.data : defaultValue();
    const out = mutate(current);
    if (out && typeof out.then === 'function') throw Error('updateLocked callback must be synchronous');
    const next = out === undefined ? current : out;
    const serialized = `${JSON.stringify(next, null, 2)}${trailingNewline ? '\n' : ''}`;
    atomicText(target, serialized, { boundary });
    return next;
  }, { waitMs, boundary });
}

export async function updateLockedAsync(file, mutate, {
  waitMs = 5000,
  boundary = null,
  maxBytes = 8 * 1024 * 1024,
  defaultValue = () => ({}),
  trailingNewline = false,
} = {}) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  const lockName = `.${path.basename(target)}`;
  return withFileLockAsync(dir, lockName, async () => {
    const read = readRegularJson(target, { maxBytes });
    const current = read.status === 'ok' ? read.data : defaultValue();
    const out = await mutate(current);
    const next = out === undefined ? current : out;
    const serialized = `${JSON.stringify(next, null, 2)}${trailingNewline ? '\n' : ''}`;
    atomicText(target, serialized, { boundary });
    return next;
  }, { waitMs, boundary });
}

const WRITE_ERRORS = { guard: BUSY, unsafe: 'Unsafe workflow lock', incomplete: BUSY, held: BUSY };
const acquireWrite = (dir) => acquireOwned(dir, 'write', { reclaimAbandoned: true, errors: WRITE_ERRORS });

export function transaction(home, mutate, { waitMs = 2000 } = {}) {
  const dir = privateDir(stateDir(home));
  if (holding) throw Error(BUSY);
  const deadline = Date.now() + waitMs;
  let acquired, delay = 10;
  for (;;) {
    try { acquired = acquireWrite(dir); break; }
    catch (e) {
      if (e.message !== BUSY || Date.now() + delay > deadline) throw e;
      pause(delay); delay = Math.min(delay * 2, 200);
    }
  }
  holding = true;
  try {
    const doc = readState(home), result = mutate(doc);
    if (result && typeof result.then === 'function') throw Error('Transactions must not perform asynchronous effects');
    doc.revision++;
    validateState(doc);
    if (JSON.stringify(doc).length > 8 * 1024 * 1024) throw Error('Workflow history is full; archive tasks before continuing');
    atomic(path.join(dir, 'state.json'), doc);
    try { fs.writeFileSync(path.join(dir, 'state.rev'), String(doc.revision), { mode: 0o600 }); } catch { /* views fall back to the full file */ }
    return { doc, result };
  } finally {
    holding = false;
    releaseOwned(acquired);
  }
}
export function event(doc, task, type, detail, actor = 'Coordinator', now = Date.now()) {
  doc.events.push({ id: uid(), taskId: task?.id ?? null, goalId: task?.goalId ?? null, type, actor, detail, at: new Date(now).toISOString() });
  if (doc.events.length > 2000) { doc.archivedEventCount = (doc.archivedEventCount ?? 0) + doc.events.length - 2000; doc.events = doc.events.slice(-2000); }
}
export function taskById(doc, id) {
  const task = doc.tasks.find((task) => task.id === id);
  if (!task) throw Error('Task is no longer available');
  return task;
}
