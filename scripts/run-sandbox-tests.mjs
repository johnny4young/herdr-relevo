import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync as cpSpawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const DEFAULT_CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mods/relevo');

export const SANDBOX_TEST_SUITES = [
  {
    file: 'test/run-sandbox.test.mjs',
    minPass: 51,
    requiredTitles: [
      'an ordinary run in a Git LFS repository commits the reviewed tree, its new files as pointers',
      "in Git LFS's sandbox the config's ssh command never runs",
    ],
  },
  { file: 'test/trusted-git.test.mjs', minPass: 21 },
  { file: 'test/adopt-worktree.test.mjs', minPass: 27 },
  { file: 'test/workflow-worktree.test.mjs', minPass: 27 },
  { file: 'test/run-snapshots.test.mjs', minPass: 38 },
  { file: 'test/review-seen.test.mjs', minPass: 5 },
  { file: 'test/trees.test.mjs', minPass: 41 },
  { file: 'test/worktree-triage.test.mjs', minPass: 45 },
];

export function parseGitVersion(output) {
  const match = String(output ?? '').match(/git version (\d+)\.(\d+)/i);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function isGitVersionSupported(output) {
  const version = parseGitVersion(output);
  return Boolean(version && (version.major > 2 || (version.major === 2 && version.minor >= 40)));
}

export function checkEnvironment({
  env = process.env,
  existsSync = fs.existsSync,
  accessSync = fs.accessSync,
  spawnSync = cpSpawnSync,
  cwd = DEFAULT_CWD,
  suites = SANDBOX_TEST_SUITES,
} = {}) {
  // Match mods/relevo/test/fake/herdr.mjs, which treats any non-empty value as disabling the sandbox.
  if (env.RELEVO_TEST_NO_SANDBOX) {
    return { ok: false, reason: `RELEVO_TEST_NO_SANDBOX is set (${JSON.stringify(env.RELEVO_TEST_NO_SANDBOX)}); unset it to run sandbox tests` };
  }
  if (!existsSync(SANDBOX_EXEC)) {
    return { ok: false, reason: `${SANDBOX_EXEC} does not exist; macOS sandbox-exec is required` };
  }
  try {
    accessSync(SANDBOX_EXEC, fs.constants.X_OK);
  } catch {
    return { ok: false, reason: `${SANDBOX_EXEC} is not executable` };
  }
  const git = spawnSync('git', ['--version'], { encoding: 'utf8', env });
  if (git.error || git.status !== 0) {
    return { ok: false, reason: `git --version failed: ${String(git.stderr || git.error?.message || '').trim() || `exit ${git.status}`}` };
  }
  if (!isGitVersionSupported(git.stdout)) {
    return { ok: false, reason: `git >= 2.40 is required, got ${String(git.stdout ?? '').trim() || '(empty)'}` };
  }
  const lfs = spawnSync('git-lfs', ['--version'], { encoding: 'utf8', env });
  if (lfs.error || lfs.status !== 0) {
    return { ok: false, reason: `git-lfs --version failed: ${String(lfs.stderr || lfs.error?.message || '').trim() || `exit ${lfs.status}`}` };
  }
  if (!Array.isArray(suites) || suites.length === 0) {
    return { ok: false, reason: 'No sandbox test suites configured' };
  }
  for (const suite of suites) {
    const fullPath = path.join(cwd, suite.file);
    if (!existsSync(fullPath)) {
      return { ok: false, reason: `Missing sandbox test file: ${suite.file}` };
    }
  }
  return { ok: true };
}

const REQUIRED_COUNTERS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];

export function parseTapSummary(tapText) {
  if (typeof tapText !== 'string' || !tapText.trim()) return null;
  let block = null;
  let bailedOut = false;
  let bailOutReason = '';
  const passedTitles = [];
  const failedTitles = [];
  const skippedTitles = [];
  const todoTitles = [];

  for (const line of tapText.split(/\r?\n/)) {
    const bailMatch = line.match(/^\s*Bail out!(?:\s+(.*))?$/i);
    if (bailMatch) {
      bailedOut = true;
      if (!bailOutReason && bailMatch[1]) bailOutReason = bailMatch[1].trim();
      continue;
    }
    // Only column-0 counters belong to the top-level run summary; indented ones are subtests.
    const summaryMatch = line.match(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/);
    if (summaryMatch) {
      const [, key, raw] = summaryMatch;
      if (key === 'tests') block = { tests: Number(raw) };
      else if (block) block[key] = Number(raw);
      continue;
    }
    const testMatch = line.match(/^\s*(not )?ok \d+(?:\s+(.*))?$/);
    if (!testMatch) continue;
    const isNotOk = Boolean(testMatch[1]);
    const rawTitle = (testMatch[2] ?? '').replace(/^-\s*/, '');
    if (/(?:^|\s)#\s*SKIP(?:\s.*)?$/i.test(rawTitle)) {
      skippedTitles.push(rawTitle.replace(/(?:^|\s)#\s*SKIP(?:\s.*)?$/i, '').trim() || '(unnamed test)');
    } else if (/(?:^|\s)#\s*TODO(?:\s.*)?$/i.test(rawTitle)) {
      todoTitles.push(rawTitle.replace(/(?:^|\s)#\s*TODO(?:\s.*)?$/i, '').trim() || '(unnamed test)');
    } else if (isNotOk) {
      failedTitles.push(rawTitle.trim() || '(unnamed test)');
    } else if (rawTitle.trim()) {
      passedTitles.push(rawTitle.trim());
    }
  }

  if (!block || !REQUIRED_COUNTERS.every((key) => Number.isInteger(block[key]))) return null;
  return { ...block, bailedOut, bailOutReason, passedTitles, failedTitles, skippedTitles, todoTitles };
}

export function verifySuiteRun({
  file,
  code,
  tapText,
  minPass,
  maxSkipped = 0,
  maxTodo = 0,
  requiredTitles = [],
}) {
  if (typeof tapText !== 'string' || !tapText.trim()) {
    return { ok: false, file, reason: `${file}: empty TAP output`, summary: null };
  }
  const summary = parseTapSummary(tapText);
  if (!summary) {
    return { ok: false, file, reason: `${file}: missing or incomplete TAP summary`, summary: null };
  }
  if (summary.bailedOut) {
    const detail = summary.bailOutReason ? `: ${summary.bailOutReason}` : '';
    return { ok: false, file, reason: `${file}: TAP bailed out${detail}`, summary };
  }
  if (code !== 0) {
    return { ok: false, file, reason: `${file}: exited with code ${code}`, summary };
  }
  const failCount = Math.max(summary.fail, summary.failedTitles.length);
  if (failCount > 0) {
    const names = summary.failedTitles.length ? `: ${summary.failedTitles.join('; ')}` : '';
    return { ok: false, file, reason: `${file}: ${failCount} failing test(s)${names}`, summary };
  }
  if (summary.cancelled > 0) {
    return { ok: false, file, reason: `${file}: ${summary.cancelled} cancelled test(s)`, summary };
  }
  // Suite-level describe.skip/todo emit TAP directives even when top-level counters stay 0.
  const skippedCount = Math.max(summary.skipped, summary.skippedTitles.length);
  if (skippedCount > maxSkipped) {
    const names = summary.skippedTitles.length ? `: ${summary.skippedTitles.join('; ')}` : '';
    return { ok: false, file, reason: `${file}: ${skippedCount} skipped test(s) (max ${maxSkipped})${names}`, summary };
  }
  const todoCount = Math.max(summary.todo, summary.todoTitles.length);
  if (todoCount > maxTodo) {
    const names = summary.todoTitles.length ? `: ${summary.todoTitles.join('; ')}` : '';
    return { ok: false, file, reason: `${file}: ${todoCount} todo test(s) (max ${maxTodo})${names}`, summary };
  }
  if (summary.pass < minPass) {
    return { ok: false, file, reason: `${file}: expected at least ${minPass} passing tests, got ${summary.pass}`, summary };
  }
  const passedSet = new Set(summary.passedTitles);
  const missing = requiredTitles.filter((title) => !passedSet.has(title));
  if (missing.length > 0) {
    return { ok: false, file, reason: `${file}: missing required passing test(s): ${missing.join('; ')}`, summary };
  }
  return { ok: true, file, summary };
}

function runSuite(file, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', file], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => {
      chunks.push(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
    });
    child.on('error', (err) => {
      process.stderr.write(`${file}: failed to start test runner: ${err.message}\n`);
      resolve({ code: 1, tapText: '' });
    });
    child.on('close', (code, signal) => {
      if (signal) process.stderr.write(`${file}: terminated by signal ${signal}\n`);
      resolve({ code: code ?? 1, tapText: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

export async function runAllSuites({ suites = SANDBOX_TEST_SUITES, cwd = DEFAULT_CWD, env = process.env } = {}) {
  const preflight = checkEnvironment({ env, cwd, suites });
  if (!preflight.ok) {
    process.stderr.write(`Sandbox test preflight failed: ${preflight.reason}\n`);
    return 1;
  }

  const results = [];
  const startedAt = Date.now();
  for (const suite of suites) {
    const fileStart = Date.now();
    process.stdout.write(`\n==> Running ${suite.file}\n`);
    const { code, tapText } = await runSuite(suite.file, { cwd, env });
    const verdict = verifySuiteRun({ ...suite, code, tapText });
    if (!verdict.ok) {
      process.stderr.write(`Sandbox test verification failed: ${verdict.reason}\n`);
      return 1;
    }
    results.push({
      file: suite.file,
      pass: verdict.summary.pass,
      minPass: suite.minPass,
      elapsedMs: Date.now() - fileStart,
    });
  }

  const totalPass = results.reduce((sum, r) => sum + r.pass, 0);
  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  process.stdout.write('\n==> Sandbox test summary\n');
  for (const r of results) {
    process.stdout.write(`  ${r.file}: ${r.pass} passed (min ${r.minPass}) in ${(r.elapsedMs / 1000).toFixed(1)}s\n`);
  }
  process.stdout.write(`Total: ${totalPass} passed, 0 skipped, 0 todo across ${results.length} suites in ${totalSec}s\n`);
  return 0;
}

function safeRealpath(target) {
  try {
    return target ? fs.realpathSync(target) : null;
  } catch {
    return null;
  }
}

const entryPath = safeRealpath(process.argv[1]);
if (entryPath && entryPath === safeRealpath(fileURLToPath(import.meta.url))) {
  runAllSuites().then((code) => {
    process.exitCode = code;
  });
}
