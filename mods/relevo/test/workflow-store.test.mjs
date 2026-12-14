import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { acquireOwned, emptyState, privateDir, readState, releaseOwned, stateDir, transaction } from '../runtime/store.mjs';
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
