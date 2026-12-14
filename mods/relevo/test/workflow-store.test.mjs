import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { acquireOwned, emptyState, ensurePrivateDir, privateDir, readRegularJson, readState, releaseOwned, stateDir, transaction, updateLocked, updateLockedAsync, withFileLock, withFileLockAsync } from '../runtime/store.mjs';
import { updateSnoozedFile } from '../runtime/snooze-store.mjs';
import { processIdentity, sameProcessOwner } from '../runtime/process.mjs';

async function fixture(fn) {
  const home = await fs.promises.realpath(await mkdtemp(join(tmpdir(), 'relevo-store-')));
  try { await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}

test('nested mutations fail busy and preserve the last committed bytes', async () => fixture(async (home) => {
  transaction(home, (doc) => { doc.engine.enabled = true; });
  const file = join(stateDir(home), 'state.json'), before = await readFile(file, 'utf8');
  assert.throws(() => transaction(home, (doc) => {
    doc.engine.enabled = false;
    transaction(home, (nested) => { nested.revision = 999; });
  }), /Workflow is busy/);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(readState(home).engine.enabled, true);
}));

test('a live write owner blocks mutation without changing state or owner data', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home)), lock = join(dir, 'write.lock');
  const initial = emptyState(); initial.engine.enabled = true;
  await writeFile(join(dir, 'state.json'), JSON.stringify(initial, null, 2));
  await mkdir(lock); const ownerPath = join(lock, 'owner.json');
  const owner = JSON.stringify({ pid: process.pid, token: 'live-writer' }); await writeFile(ownerPath, owner);
  const before = await readFile(join(dir, 'state.json'), 'utf8');
  assert.throws(() => transaction(home, (doc) => { doc.engine.enabled = false; }), /Workflow is busy/);
  assert.equal(await readFile(join(dir, 'state.json'), 'utf8'), before);
  assert.equal(await readFile(ownerPath, 'utf8'), owner);
}));

test('a stale write owner is reclaimed and the new mutation commits', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home)), lock = join(dir, 'write.lock'); await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 0, token: 'stale' }));
  const result = transaction(home, (doc) => { doc.engine.enabled = true; });
  assert.equal(result.doc.revision, 1); assert.equal(readState(home).engine.enabled, true);
  assert.equal(fs.existsSync(lock), false); assert.equal(fs.existsSync(join(dir, 'write.acquire')), false);
}));

test('a symlink lock is rejected without touching its target', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home)), target = join(home, 'outside-lock'); await mkdir(target);
  const ownerPath = join(target, 'owner.json'), owner = JSON.stringify({ pid: 0, token: 'outside' }); await writeFile(ownerPath, owner);
  await symlink(target, join(dir, 'write.lock'));
  assert.throws(() => transaction(home, (doc) => { doc.engine.enabled = true; }), /Unsafe workflow lock/);
  assert.equal(await readFile(ownerPath, 'utf8'), owner);
  assert.equal(fs.lstatSync(join(dir, 'write.lock')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(join(dir, 'write.acquire')), false);
}));

test('failed mutations leave the prior state intact and release both locks', async () => fixture(async (home) => {
  transaction(home, (doc) => { doc.engine.enabled = true; });
  const dir = stateDir(home), file = join(dir, 'state.json'), before = await readFile(file, 'utf8');
  assert.throws(() => transaction(home, (doc) => { doc.engine.enabled = false; throw Error('abort'); }), /abort/);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(fs.existsSync(join(dir, 'write.lock')), false); assert.equal(fs.existsSync(join(dir, 'write.acquire')), false);
}));

test('a writer that exits shortly is waited for instead of failing busy', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home)), lock = join(dir, 'write.lock'); await mkdir(lock);
  const pid = Number(execFileSync('sh', ['-c', 'sleep 0.3 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }));
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid, token: 'short-writer' }));
  const result = transaction(home, (doc) => { doc.engine.enabled = true; });
  assert.equal(result.doc.engine.enabled, true);
}));

test('a guard or ownerless lock left by a crash is reclaimed', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home)), guard = join(dir, 'write.acquire'), lock = join(dir, 'write.lock');
  await mkdir(guard); await mkdir(lock);
  const old = new Date(Date.now() - 60000); fs.utimesSync(guard, old, old); fs.utimesSync(lock, old, old);
  transaction(home, (doc) => { doc.engine.enabled = true; });
  assert.equal(readState(home).engine.enabled, true);
  assert.equal(fs.existsSync(guard), false); assert.equal(fs.existsSync(lock), false);
}));

test('write lock records process identity and respects a live matching owner', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home));
  const self = processIdentity(process.pid);
  assert.ok(self && self.started && self.command, 'current process identity is readable');

  const held = acquireOwned(dir, 'write', { errors: { guard: 'g', unsafe: 'u', incomplete: 'i', held: 'h' } });
  try {
    const owner = JSON.parse(await readFile(join(held.lock, 'owner.json'), 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.started, self.started);
    assert.equal(owner.command, self.command);
    assert.throws(() => transaction(home, (doc) => { doc.engine.enabled = true; }, { waitMs: 50 }), /Workflow is busy/);
  } finally {
    releaseOwned(held);
  }
  assert.equal(readState(home).engine.enabled, false);
}));

test('a write lock with a live pid but mismatched process identity is reclaimed as stale', async () => fixture(async (home) => {
  const dir = privateDir(stateDir(home)), lock = join(dir, 'write.lock');
  const self = processIdentity(process.pid);
  assert.ok(self, 'current process identity is readable');

  // Mismatched start time (PID reused by a newer process).
  await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({
    pid: process.pid, token: 'reused-start', started: 'Mon Jan 1 00:00:00 2020', command: self.command,
  }));
  const first = transaction(home, (doc) => { doc.engine.enabled = true; }, { waitMs: 50 });
  assert.equal(first.doc.revision, 1);
  assert.equal(readState(home).engine.enabled, true);

  // Mismatched command line (PID reused within the same second by another program).
  await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({
    pid: process.pid, token: 'reused-cmd', started: self.started, command: '/usr/bin/unrelated-program',
  }));
  const second = transaction(home, (doc) => { doc.engine.enabled = false; }, { waitMs: 50 });
  assert.equal(second.doc.revision, 2);
  assert.equal(readState(home).engine.enabled, false);
}));

test('processIdentity and sameProcessOwner handle zombie processes and ps errors safely', () => {
  const spawnZombie = () => ({ status: 0, stdout: 'Z+   Sun Dec 13 22:10:00 2026     (node)\n' });
  assert.equal(processIdentity(1234, { spawnImpl: spawnZombie }), null);

  const spawnError = () => ({ error: Error('ETIMEDOUT'), status: null, stdout: '' });
  assert.equal(processIdentity(1234, { spawnImpl: spawnError }), undefined);
  assert.equal(processIdentity(1234, { spawnImpl: () => ({ status: null, signal: 'SIGTERM', stdout: '' }) }), undefined);
  assert.equal(processIdentity(1234, { spawnImpl: () => ({ status: 1, stdout: '', stderr: 'ps: illegal option -- w\n' }) }), undefined);
  assert.equal(processIdentity(1234, { spawnImpl: () => ({ status: 0, stdout: 'unexpected ps output format\n' }) }), undefined);
  assert.deepEqual(
    processIdentity(1234, { spawnImpl: () => ({ status: 0, stdout: 'S+   Mon Dec 14 03:52:33 2026 node -e "a\nb"\n' }) }),
    { started: 'Mon Dec 14 03:52:33 2026', command: 'node -e "a\nb"' },
  );

  // Pins TZ=UTC so start times match regardless of the caller's timezone.
  const prevTz = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    const ny = processIdentity(process.pid);
    process.env.TZ = 'Asia/Tokyo';
    const tokyo = processIdentity(process.pid);
    assert.ok(ny && tokyo);
    assert.equal(ny.started, tokyo.started);
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }

  assert.equal(sameProcessOwner({ pid: 1234, started: 'Sun Dec 13 22:10:00 2026', command: 'node' }, { identity: () => undefined }), true);
  assert.equal(sameProcessOwner({ pid: 1234, started: 'Sun Dec 13 22:10:00 2026', command: 'node' }, { identity: () => null }), false);
  assert.equal(sameProcessOwner({ pid: 1234, token: 'legacy' }, { identity: () => null }), false, 'legacy lock still rejects zombie pid');
  assert.equal(sameProcessOwner({ pid: 1234, token: 'legacy' }, { identity: () => ({ started: 'x', command: 'node' }) }), true);
  assert.equal(sameProcessOwner({ pid: 1234, started: '', command: 'node' }, { identity: () => ({ started: 'x', command: 'node' }) }), false);
});

test('updateLockedAsync serializes concurrent updates, keeps 0600, and preserves corrupt or symlinked files', async () => fixture(async (home) => {
  const dir = join(home, 'state');
  const file = join(dir, 'items.json');
  await Promise.all(Array.from({ length: 15 }, (_, i) =>
    updateLockedAsync(file, (doc) => ({ ...doc, [`k${i}`]: i }), { boundary: home })));

  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(Object.keys(saved).length, 15);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.readdirSync(dir).some((n) => n.endsWith('.lock') || n.endsWith('.acquire')), false);

  // Separate files in the same directory use distinct lock names and do not block each other.
  const other = join(dir, 'other.json');
  withFileLock(dir, '.items.json', () => {
    updateLocked(other, (doc) => ({ ...doc, ok: true }), { boundary: home });
  }, { boundary: home });
  assert.deepEqual(JSON.parse(await readFile(other, 'utf8')), { ok: true });

  // Re-entrant sync lock on the same name fails immediately with LOCK_BUSY.
  assert.throws(() => withFileLock(dir, '.items.json', () => {
    withFileLock(dir, '.items.json', () => {}, { boundary: home });
  }, { boundary: home }), /State lock is busy/);

  // Corrupt JSON is never wiped.
  await writeFile(file, '{broken', { mode: 0o600 });
  assert.throws(() => updateLocked(file, (d) => ({ ...d, a: 1 }), { boundary: home }), /Corrupt JSON/);
  assert.equal(await readFile(file, 'utf8'), '{broken');

  // Symlink target is rejected without touching target.
  const outside = join(home, 'outside.json');
  await writeFile(outside, '{"keep":true}');
  const link = join(dir, 'linked.json');
  await symlink(outside, link);
  assert.throws(() => updateLocked(link, (d) => ({ ...d, x: 1 }), { boundary: home }), /Refusing unsafe/);
  assert.equal(await readFile(outside, 'utf8'), '{"keep":true}');
}));

test('ensurePrivateDir preserves existing directory mode and enforces boundary', async () => fixture(async (home) => {
  const existing = join(home, 'shared-parent');
  await mkdir(existing, { mode: 0o755 });
  fs.chmodSync(existing, 0o755);
  ensurePrivateDir(existing, home);
  assert.equal(fs.statSync(existing).mode & 0o777, 0o755, 'existing parent directory mode must not be rewritten');

  const outside = join(home, 'other');
  await mkdir(outside);
  assert.throws(() => ensurePrivateDir(outside, existing), (e) => e?.code === 'UNSAFE_FILE');
}));

test('readRegularJson rejects FIFO without blocking and withFileLockAsync blocks re-entrant sync lock', async () => fixture(async (home) => {
  const fifo = join(home, 'pipe.json');
  execFileSync('mkfifo', [fifo]);
  assert.throws(() => readRegularJson(fifo), (e) => e?.code === 'UNSAFE_FILE');

  await withFileLockAsync(home, '.async.json', async () => {
    assert.throws(() => withFileLock(home, '.async.json', () => {}, { boundary: home }), (e) => e?.code === 'LOCK_BUSY');
  }, { boundary: home });
}));

test('a lock its owner releases during reclamation is busy, not an error', async () => fixture(async (home) => {
  const errors = { guard: 'busy', unsafe: 'unsafe', incomplete: 'incomplete', held: 'held' };
  const held = acquireOwned(home, 'x', { errors });
  assert.throws(() => acquireOwned(home, 'x', { errors, owns: () => { releaseOwned(held); return false; } }), /^Error: busy$/);
  releaseOwned(acquireOwned(home, 'x', { errors }));
}));

test('a locked update refuses to write more than it could read back', async () => fixture(async (home) => {
  const file = join(home, 'small.json');
  updateLocked(file, () => ({ a: 1 }), { maxBytes: 64 });
  assert.throws(() => updateLocked(file, (d) => ({ ...d, b: 'x'.repeat(64) }), { maxBytes: 64 }), (e) => e?.code === 'TOO_LARGE');
  assert.deepEqual(updateLocked(file, () => {}, { maxBytes: 64 }), { a: 1 });
}));

test('snoozes save when ~/.local is a symlink, but not when Relevo\'s own folder is', async () => fixture(async (home) => {
  const entry = { until: Math.round(Date.now() / 1000) + 3600, label: 'x' };
  await mkdir(join(home, 'elsewhere')); await symlink(join(home, 'elsewhere'), join(home, '.local'));
  assert.ok((await updateSnoozedFile(home, { set: { id: 'a', entry } })).a);
  const own = join(home, 'elsewhere', 'state', 'relevo');
  fs.renameSync(own, join(home, 'moved')); await symlink(join(home, 'moved'), own);
  await assert.rejects(updateSnoozedFile(home, { set: { id: 'b', entry } }), /unreadable/);
}));

test('updateSnoozedFile rejects prototype-polluting ids', async () => fixture(async (home) => {
  const future = Math.round(Date.now() / 1000) + 3600;
  for (const badId of ['__proto__', 'constructor', 'prototype']) {
    await assert.rejects(
      () => updateSnoozedFile(home, { set: { id: badId, entry: { until: future, kind: '30m' } } }),
      (e) => e?.statusCode === 400,
    );
  }
}));
