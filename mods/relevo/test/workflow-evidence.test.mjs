import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { attachArtifact, externalEnvReferencesSource, fingerprint, removeArtifact, runChecks, sanitizeCheckEnv, unwrapEnv, verifyArtifact } from '../runtime/evidence.mjs';

async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'relevo-evidence-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
function git(dir, ...args) { return execFileSync('git', args, { cwd: dir, stdio: 'ignore' }); }
async function repo(dir) {
  await mkdir(join(dir, 'repo')); const root = join(dir, 'repo');
  git(root, 'init', '-q'); git(root, 'config', 'user.email', 'fixture@example.test'); git(root, 'config', 'user.name', 'Fixture');
  await writeFile(join(root, '.gitignore'), 'ignored.txt\n'); await writeFile(join(root, 'tracked.txt'), 'one');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'fixture'); return root;
}

test('fingerprints track HEAD, tracked edits, and sorted untracked bytes while ignoring ignored files', async () => fixture(async (dir) => {
  const root = await repo(dir), first = await fingerprint(root);
  assert.equal(await fingerprint(root), first);
  await writeFile(join(root, 'ignored.txt'), 'ignored'); assert.equal(await fingerprint(root), first);
  await writeFile(join(root, 'new.txt'), 'new'); const untracked = await fingerprint(root); assert.notEqual(untracked, first);
  await writeFile(join(root, 'tracked.txt'), 'two'); assert.notEqual(await fingerprint(root), untracked);
}));

test('fingerprint rejects symlink untracked files and oversized untracked content', async () => fixture(async (dir) => {
  const root = await repo(dir); await writeFile(join(dir, 'outside'), 'x'); await symlink(join(dir, 'outside'), join(root, 'link'));
  await assert.rejects(fingerprint(root), /regular file/);
  await rm(join(root, 'link')); await writeFile(join(root, 'large'), Buffer.alloc(32 * 1024 * 1024 + 1));
  await assert.rejects(fingerprint(root), /32 MiB/);
}));

test('fingerprint requires the checkout root even when called from a subdirectory', async () => fixture(async (dir) => {
  const root = await repo(dir); await mkdir(join(root, 'nested'));
  await assert.rejects(fingerprint(join(root, 'nested')), /checkout root/);
}));

test('runChecks handles no checks, bounds output, keeps sequential results and records timeouts', async () => {
  assert.deepEqual(await runChecks('.', []), []);
  const results = await runChecks('.', [['first'], ['slow']], { maxOutput: 4, run: async ([name]) => {
    if (name === 'slow') throw Object.assign(new Error('timed out'), { killed: true });
    return { code: 0, stdout: '123456', stderr: '' };
  } });
  assert.equal(results[0].stdout, '3456'); assert.equal(results[1].code, 'timeout');
  assert.ok(results.every((r) => Number.isFinite(Date.parse(r.at))));
});

test('artifacts are copied, hashed, quota bounded, verified, and confined on removal', async () => fixture(async (dir) => {
  const stateDir = join(dir, 'state'), source = join(dir, 'report.md'); await mkdir(stateDir);
  await writeFile(source, '# local report\n');
  const a = await attachArtifact({ stateDir, taskId: 'task_1', source, kind: 'report', revision: 'abc', label: 'Report' });
  assert.equal(a.bytes, 15); assert.equal(await verifyArtifact(a), true);
  await writeFile(a.path, 'changed'); assert.equal(await verifyArtifact(a), false);
  await assert.rejects(attachArtifact({ stateDir, taskId: 'task_1', source, kind: 'report', maxTotalBytes: 1 }), /quota/);
  await assert.rejects(removeArtifact(stateDir, { path: source }), /outside/);
  await removeArtifact(stateDir, a); await assert.rejects(readFile(a.path));
}));

test('artifact rejects credential sources, invalid media, and symlink sources', async () => fixture(async (dir) => {
  const stateDir = join(dir, 'state'); await mkdir(stateDir); const key = join(dir, 'credentials.json'); await writeFile(key, '{}');
  await assert.rejects(attachArtifact({ stateDir, taskId: 't', source: key, kind: 'report' }), /not allowed/);
  const bad = join(dir, 'bad.png'); await writeFile(bad, 'not png'); await assert.rejects(attachArtifact({ stateDir, taskId: 't', source: bad, kind: 'screenshot' }), /content/);
  const link = join(dir, 'link.md'); await writeFile(join(dir, 'ok.md'), 'ok'); await symlink(join(dir, 'ok.md'), link);
  await assert.rejects(attachArtifact({ stateDir, taskId: 't', source: link, kind: 'report' }), /symlink/);
  await mkdir(join(dir, 'real-parent')); await writeFile(join(dir, 'real-parent', 'inside.md'), 'ok');
  await symlink(join(dir, 'real-parent'), join(dir, 'linked-parent'));
  await assert.rejects(attachArtifact({ stateDir, taskId: 't', source: join(dir, 'linked-parent', 'inside.md'), kind: 'report' }), /symlink/);
  await rm(join(stateDir, 'artifacts'), { recursive: true, force: true });
  await symlink(join(dir, 'real-parent'), join(stateDir, 'artifacts'));
  await assert.rejects(attachArtifact({ stateDir, taskId: 't', source: join(dir, 'real-parent', 'inside.md'), kind: 'report' }), /symlink/);
}));

test('a passing check with long output passes and keeps the tail', async () => {
  const [result] = await runChecks('.', [[process.execPath, '-e', 'process.stdout.write("a".repeat(40000) + "END")']]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.length, 16384);
  assert.ok(result.stdout.endsWith('END'));
});

test('a timed-out check also stops the processes it started', async () => fixture(async (dir) => {
  const pidFile = join(dir, 'child.pid');
  const [result] = await runChecks(dir, [['sh', '-c', `sleep 30 & echo $! > ${pidFile}; sleep 30`]], { timeoutMs: 300 });
  assert.equal(result.code, 'timeout');
  const pid = Number(await readFile(pidFile, 'utf8'));
  await wait(100);
  assert.throws(() => process.kill(pid, 0));
}));

test('a stopped check answers even when a process that left its group holds its output open', { timeout: 20_000 }, async () => fixture(async (dir) => {
  const pidFile = join(dir, 'escaped.pid');
  const script = `const c = require('node:child_process').spawn('sleep', ['8'], { detached: true, stdio: 'inherit' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`;
  const started = Date.now();
  const [result] = await runChecks(dir, [[process.execPath, '-e', script]], { timeoutMs: 1500, env: process.env });
  const took = Date.now() - started;
  try { process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL'); } catch { /* it ended by itself */ }
  assert.equal(result.code, 'timeout');
  assert.ok(took < 6000, `answered after ${took} ms`);
}));

test('checks get the login shell\'s PATH, and the running node when the shell gives nothing', async () => {
  const { readLoginEnv } = await import('../runtime/process.mjs');
  const { dirname } = await import('node:path');
  let argv;
  const env = await readLoginEnv(async (a) => { argv = a; return { code: 0, stdout: 'Welcome!\n__relevo_path__/opt/fnm/node/bin:/usr/bin' }; });
  assert.equal(env.PATH, `/opt/fnm/node/bin:/usr/bin:${dirname(process.execPath)}`);
  assert.deepEqual(argv.slice(-3, -1), ['zsh', '-ilc']);
  assert.ok(argv.includes('CLAUDE_CODE_CHILD_SESSION'));
  for (const failed of [async () => ({ code: 1, stdout: '' }), async () => { throw new Error('no zsh'); }]) {
    assert.equal((await readLoginEnv(failed)).PATH, `${process.env.PATH}:${dirname(process.execPath)}`);
  }
});

test('a check runs with the PATH it is given', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relevo-path-'));
  await writeFile(join(dir, 'only-here'), '#!/bin/sh\necho found\n', { mode: 0o755 });
  const [missing] = await runChecks(dir, [['only-here']], { env: { PATH: '/usr/bin:/bin' } });
  assert.equal(missing.code, 'ENOENT');
  const [result] = await runChecks(dir, [['only-here']], { env: { PATH: `${dir}:/usr/bin:/bin` } });
  assert.deepEqual([result.code, result.stdout], [0, 'found\n']);
  await rm(dir, { recursive: true, force: true });
});

test('sanitizeCheckEnv scrubs Python environment variables and source-rooted paths while keeping unrelated entries', async () => fixture(async (dir) => {
  const source = join(dir, 'writer'), other = join(dir, 'other');
  await mkdir(join(source, '.venv', 'bin'), { recursive: true });
  await mkdir(join(other, 'bin'), { recursive: true });
  const env = sanitizeCheckEnv({
    VIRTUAL_ENV: join(source, '.venv'),
    VIRTUAL_ENV_PROMPT: '(.venv)',
    PYTHONHOME: '/some/home',
    UV_PROJECT_ENVIRONMENT: join(source, '.venv'),
    UV_PYTHON: join(source, '.venv', 'bin', 'python'),
    PYTHONSTARTUP: join(source, 'startup.py'),
    PATH: `${join(source, '.venv', 'bin')}:${join(other, 'bin')}:/usr/bin`,
    PYTHONPATH: `${join(source, 'src')}:${other}`,
    KEEP_ME: 'yes',
  }, [source]);
  assert.equal(env.VIRTUAL_ENV, undefined);
  assert.equal(env.VIRTUAL_ENV_PROMPT, undefined);
  assert.equal(env.PYTHONHOME, undefined);
  assert.equal(env.UV_PROJECT_ENVIRONMENT, undefined);
  assert.equal(env.UV_PYTHON, undefined);
  assert.equal(env.PYTHONSTARTUP, undefined);
  assert.equal(env.PYTHONNOUSERSITE, '1');
  assert.equal(env.PATH, `${join(other, 'bin')}:/usr/bin`);
  assert.equal(env.PYTHONPATH, other);
  assert.equal(env.KEEP_ME, 'yes');

  // Unrelated UV_PYTHON and PYTHONSTARTUP are kept.
  const kept = sanitizeCheckEnv({ UV_PYTHON: join(other, 'bin', 'python'), PYTHONSTARTUP: join(other, 'init.py') }, [source]);
  assert.equal(kept.UV_PYTHON, join(other, 'bin', 'python'));
  assert.equal(kept.PYTHONSTARTUP, join(other, 'init.py'));
}));

test('runChecks with excludeRoots sanitizes env even when custom run is provided and env is omitted', async () => fixture(async (dir) => {
  const source = join(dir, 'writer'); await mkdir(source);
  const prevVenv = process.env.VIRTUAL_ENV;
  process.env.VIRTUAL_ENV = join(source, '.venv');
  try {
    let seenEnv;
    await runChecks(dir, [['echo', 'hi']], {
      excludeRoots: [source],
      run: async (_argv, opts) => { seenEnv = opts.env; return { code: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(seenEnv.VIRTUAL_ENV, undefined);
    assert.equal(seenEnv.PYTHONNOUSERSITE, '1');
  } finally {
    if (prevVenv === undefined) delete process.env.VIRTUAL_ENV;
    else process.env.VIRTUAL_ENV = prevVenv;
  }
}));

test('unwrapEnv parses env wrappers and fails closed on split-string or unknown flags', () => {
  assert.deepEqual(unwrapEnv(['pytest', '-q']), { first: 'pytest', rest: ['-q'] });
  assert.deepEqual(unwrapEnv(['env', '-u', 'FOO', 'BAR=1', 'uv', 'run', 'pytest']), { first: 'uv', rest: ['run', 'pytest'] });
  assert.deepEqual(unwrapEnv(['/usr/bin/env', '--', 'FOO=1', 'python3', '-m', 'pytest']), { first: 'python3', rest: ['-m', 'pytest'] });
  assert.equal(unwrapEnv(['env', '-S', 'pytest -q']), null);
  assert.equal(unwrapEnv(['env', '--split-string=pytest -q']), null);
  assert.equal(unwrapEnv(['env', '-Z', 'pytest']), null);
  assert.equal(unwrapEnv(['env', 'FOO=1']), null);
});

test('externalEnvReferencesSource detects PEP 405 symlinked venvs on PATH, resolves relative paths against root, and ignores system prefixes', async () => fixture(async (dir) => {
  const source = join(dir, 'writer'), snap = join(dir, 'snap');
  const basePyDir = join(dir, 'sys-python', 'bin');
  const extVenv = join(dir, 'ext-venv');
  const cleanVenv = join(dir, 'clean-venv');
  const fakeSys = join(dir, 'fake-sys');
  await mkdir(source, { recursive: true });
  await mkdir(snap, { recursive: true });
  await mkdir(basePyDir, { recursive: true });
  await writeFile(join(basePyDir, 'python3'), '#!/bin/sh\n', { mode: 0o755 });

  // External venv whose bin/python3 symlinks to base interpreter outside the venv (PEP 405).
  await mkdir(join(extVenv, 'bin'), { recursive: true });
  await mkdir(join(extVenv, 'lib', 'python3.12', 'site-packages'), { recursive: true });
  await writeFile(join(extVenv, 'pyvenv.cfg'), 'home = /usr/bin\n');
  await symlink(join(basePyDir, 'python3'), join(extVenv, 'bin', 'python3'));
  await writeFile(join(extVenv, 'lib', 'python3.12', 'site-packages', 'app.pth'), `${source}\n`);

  assert.equal(externalEnvReferencesSource(['python3', '-m', 'pytest'], { PATH: `${join(extVenv, 'bin')}:/usr/bin` }, source, { root: snap }).unsafe, true);

  // Relative path resolves against root, not process.cwd().
  const relVenv = join(snap, '.custom-venv');
  await mkdir(join(relVenv, 'bin'), { recursive: true });
  await mkdir(join(relVenv, 'lib', 'python3.12', 'site-packages'), { recursive: true });
  await writeFile(join(relVenv, 'pyvenv.cfg'), 'home = /usr/bin\n');
  await writeFile(join(relVenv, 'bin', 'python'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(relVenv, 'lib', 'python3.12', 'site-packages', 'app.pth'), `${source}\n`);
  assert.equal(externalEnvReferencesSource(['./.custom-venv/bin/python', '-m', 'pytest'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true);

  // Missing executable does not throw and returns unsafe: false.
  assert.equal(externalEnvReferencesSource(['nonexistent-pytest-xyz'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, false);

  // Clean external venv returns unsafe: false.
  await mkdir(join(cleanVenv, 'bin'), { recursive: true });
  await mkdir(join(cleanVenv, 'lib', 'python3.12', 'site-packages'), { recursive: true });
  await writeFile(join(cleanVenv, 'pyvenv.cfg'), 'home = /usr/bin\n');
  await symlink(join(basePyDir, 'python3'), join(cleanVenv, 'bin', 'python3'));
  assert.equal(externalEnvReferencesSource(['python3'], { PATH: join(cleanVenv, 'bin') }, source, { root: snap }).unsafe, false);

  // Non-venv system prefix (no pyvenv.cfg or conda-meta) is never scanned.
  await mkdir(join(fakeSys, 'bin'), { recursive: true });
  await mkdir(join(fakeSys, 'lib', 'python3.12', 'site-packages'), { recursive: true });
  await writeFile(join(fakeSys, 'bin', 'python3'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(fakeSys, 'lib', 'python3.12', 'site-packages', 'app.pth'), `${source}\n`);
  assert.equal(externalEnvReferencesSource(['python3'], { PATH: join(fakeSys, 'bin') }, source, { root: snap }).unsafe, false);
}));

test('unwrapEnv, sanitizeCheckEnv, and externalEnvReferencesSource fail closed on env overrides, CONDA_PREFIX, uv --python, and case variants', async () => fixture(async (dir) => {
  const source = join(dir, 'WriterRepo'), snap = join(dir, 'snap'), extVenv = join(dir, 'ext-venv');
  await mkdir(join(source, '.venv', 'bin'), { recursive: true });
  await mkdir(snap, { recursive: true });
  await mkdir(join(extVenv, 'bin'), { recursive: true });
  await mkdir(join(extVenv, 'lib', 'python3.12', 'site-packages'), { recursive: true });
  await writeFile(join(extVenv, 'pyvenv.cfg'), 'home = /usr/bin\n');
  await writeFile(join(extVenv, 'bin', 'python'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(extVenv, 'bin', 'tox'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(extVenv, 'lib', 'python3.12', 'site-packages', 'app.pth'), `${source}\n`);

  // unwrapEnv rejects env flags/vars that undo sanitization or change cwd, and handles /opt/homebrew/bin/env.
  assert.deepEqual(unwrapEnv(['/opt/homebrew/bin/env', 'pytest']), { first: 'pytest', rest: [] });
  for (const unsafe of [
    ['env', '-i', 'pytest'],
    ['env', '-C', source, 'pytest'],
    ['env', `--chdir=${source}`, 'pytest'],
    ['env', '-u', 'PYTHONNOUSERSITE', 'pytest'],
    ['env', 'PYTHONNOUSERSITE=0', 'pytest'],
    ['env', `PATH=${join(extVenv, 'bin')}:/usr/bin`, 'pytest'],
    ['env', `UV_PROJECT_ENVIRONMENT=${extVenv}`, 'pytest'],
  ]) {
    assert.equal(unwrapEnv(unsafe), null, `unwrapEnv rejects ${unsafe.join(' ')}`);
    assert.equal(externalEnvReferencesSource(unsafe, { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true, `externalEnvReferencesSource fails closed on ${unsafe.join(' ')}`);
  }
  assert.equal(externalEnvReferencesSource(['env', '-S', 'pytest -q'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true);

  // externalEnvReferencesSource catches uv run --python <ext-venv> and path-qualified /ext-venv/bin/tox.
  assert.equal(externalEnvReferencesSource(['uv', 'run', '--python', join(extVenv, 'bin', 'python'), 'pytest'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true);
  assert.equal(externalEnvReferencesSource(['uv', 'run', `-p=${join(extVenv, 'bin', 'python')}`, 'pytest'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true);
  assert.equal(externalEnvReferencesSource(['uv', 'run', '--python', extVenv, 'pytest'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true, 'catches venv dir passed to uv --python');
  assert.equal(externalEnvReferencesSource(['uv', 'run', `-p${join(extVenv, 'bin', 'python')}`, 'pytest'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true, 'catches attached -p<path>');
  assert.equal(externalEnvReferencesSource(['uv', 'run', `-p${extVenv}`, 'pytest'], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true, 'catches attached -p<venv-dir>');
  assert.equal(externalEnvReferencesSource([join(extVenv, 'bin', 'tox')], { PATH: '/usr/bin' }, source, { root: snap }).unsafe, true);

  // sanitizeCheckEnv strips CONDA_PREFIX, unsafe external UV_PYTHON (file or venv dir), relative UV_PYTHON, and macOS case-variant PATH entries.
  const scrubbed = sanitizeCheckEnv({
    CONDA_PREFIX: '/opt/conda/envs/proj',
    UV_PYTHON: join(extVenv, 'bin', 'python'),
    PATH: `${process.platform === 'darwin' ? join(source.toLowerCase(), '.venv', 'bin') : join(source, '.venv', 'bin')}:/usr/bin`,
  }, [source]);
  assert.equal(scrubbed.CONDA_PREFIX, undefined);
  assert.equal(scrubbed.UV_PYTHON, undefined);
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(sanitizeCheckEnv({ UV_PYTHON: extVenv }, [source]).UV_PYTHON, undefined, 'strips unsafe external venv dir in UV_PYTHON');
  assert.equal(sanitizeCheckEnv({ UV_PYTHON: '../WriterRepo/.venv/bin/python' }, [source]).UV_PYTHON, undefined, 'strips relative path in UV_PYTHON');
  assert.equal(sanitizeCheckEnv({ UV_PYTHON: '3.12' }, [source]).UV_PYTHON, '3.12', 'keeps bare Python version spec in UV_PYTHON');
}));
