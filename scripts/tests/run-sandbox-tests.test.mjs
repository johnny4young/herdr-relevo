import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SANDBOX_TEST_SUITES,
  checkEnvironment,
  isGitVersionSupported,
  parseGitVersion,
  parseTapSummary,
  verifySuiteRun,
} from '../run-sandbox-tests.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RUNNER_PATH = path.join(REPO_ROOT, 'scripts/run-sandbox-tests.mjs');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/ci.yml');

function makeEnvCheckDeps(overrides = {}) {
  const suites = overrides.suites ?? [{ file: 'test/run-sandbox.test.mjs', minPass: 1 }];
  return {
    env: {},
    cwd: '/fake/mods/relevo',
    suites,
    existsSync: () => true,
    accessSync: () => {},
    spawnSync: (cmd) => {
      if (cmd === 'git') return { status: 0, stdout: 'git version 2.56.1\n', stderr: '' };
      if (cmd === 'git-lfs') return { status: 0, stdout: 'git-lfs/3.8.1\n', stderr: '' };
      return { status: 1, stdout: '', stderr: 'unexpected command' };
    },
    ...overrides,
  };
}

function buildTap({ lines = [], tests, pass, fail = 0, cancelled = 0, skipped = 0, todo = 0 }) {
  return [
    'TAP version 13',
    ...lines,
    `1..${tests}`,
    `# tests ${tests}`,
    '# suites 0',
    `# pass ${pass}`,
    `# fail ${fail}`,
    `# cancelled ${cancelled}`,
    `# skipped ${skipped}`,
    `# todo ${todo}`,
    '# duration_ms 12.34',
    '',
  ].join('\n');
}

test('parseGitVersion and isGitVersionSupported enforce git >= 2.40', () => {
  assert.deepEqual(parseGitVersion('git version 2.39.5 (Apple Git-154)\n'), { major: 2, minor: 39 });
  assert.deepEqual(parseGitVersion('git version 2.40.0\n'), { major: 2, minor: 40 });
  assert.deepEqual(parseGitVersion('git version 3.0.1\n'), { major: 3, minor: 0 });
  assert.equal(parseGitVersion('not a git version'), null);

  assert.equal(isGitVersionSupported('git version 2.39.5 (Apple Git-154)\n'), false);
  assert.equal(isGitVersionSupported('git version 2.40.0\n'), true);
  assert.equal(isGitVersionSupported('git version 2.56.1\n'), true);
  assert.equal(isGitVersionSupported('git version 3.0.0\n'), true);
  assert.equal(isGitVersionSupported(''), false);
});

test('checkEnvironment rejects RELEVO_TEST_NO_SANDBOX even when set to 0', () => {
  for (const val of ['1', '0']) {
    const res = checkEnvironment(makeEnvCheckDeps({ env: { RELEVO_TEST_NO_SANDBOX: val } }));
    assert.equal(res.ok, false);
    assert.match(res.reason, /RELEVO_TEST_NO_SANDBOX/);
  }
});

test('checkEnvironment rejects missing or non-executable /usr/bin/sandbox-exec', () => {
  const missing = checkEnvironment(makeEnvCheckDeps({
    existsSync: (p) => p !== '/usr/bin/sandbox-exec',
  }));
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /sandbox-exec/);

  const nonExec = checkEnvironment(makeEnvCheckDeps({
    accessSync: () => { throw Error('EACCES'); },
  }));
  assert.equal(nonExec.ok, false);
  assert.match(nonExec.reason, /sandbox-exec/);
});

test('checkEnvironment rejects missing git, git < 2.40, and missing git-lfs', () => {
  const noGit = checkEnvironment(makeEnvCheckDeps({
    spawnSync: (cmd) => (cmd === 'git' ? { status: 127, stdout: '', stderr: 'not found' } : { status: 0, stdout: 'git-lfs/3.8.1\n', stderr: '' }),
  }));
  assert.equal(noGit.ok, false);
  assert.match(noGit.reason, /git/i);

  const oldGit = checkEnvironment(makeEnvCheckDeps({
    spawnSync: (cmd) => (cmd === 'git' ? { status: 0, stdout: 'git version 2.39.5 (Apple Git-154)\n', stderr: '' } : { status: 0, stdout: 'git-lfs/3.8.1\n', stderr: '' }),
  }));
  assert.equal(oldGit.ok, false);
  assert.match(oldGit.reason, /2\.40/);

  const noLfs = checkEnvironment(makeEnvCheckDeps({
    spawnSync: (cmd) => (cmd === 'git' ? { status: 0, stdout: 'git version 2.56.1\n', stderr: '' } : { status: 1, stdout: '', stderr: 'not found' }),
  }));
  assert.equal(noLfs.ok, false);
  assert.match(noLfs.reason, /git-lfs/);
});

test('checkEnvironment rejects empty suites or missing suite files', () => {
  const empty = checkEnvironment(makeEnvCheckDeps({ suites: [] }));
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /suite/i);

  const missingFile = checkEnvironment(makeEnvCheckDeps({
    existsSync: (p) => p === '/usr/bin/sandbox-exec',
  }));
  assert.equal(missingFile.ok, false);
  assert.match(missingFile.reason, /run-sandbox\.test\.mjs/);
});

test('checkEnvironment passes when prerequisites are met for git 2.40.0 and 2.56.1', () => {
  for (const version of ['git version 2.40.0\n', 'git version 2.56.1\n']) {
    const res = checkEnvironment(makeEnvCheckDeps({
      spawnSync: (cmd) => (cmd === 'git' ? { status: 0, stdout: version, stderr: '' } : { status: 0, stdout: 'git-lfs/3.8.1\n', stderr: '' }),
    }));
    assert.equal(res.ok, true);
  }
});

test('verifySuiteRun fails on empty or truncated TAP output', () => {
  for (const tapText of ['', '   \n', 'TAP version 13\nok 1 - only a line\n']) {
    const res = verifySuiteRun({ file: 'test/a.test.mjs', code: 0, tapText, minPass: 1 });
    assert.equal(res.ok, false);
    assert.match(res.reason, /empty|summary/i);
  }
});

test('verifySuiteRun fails on skipped and todo tests including indented subtests', () => {
  const skippedTap = buildTap({
    lines: [
      '    ok 1 - nested skip test # SKIP needs macOS',
      'ok 1 - outer test',
    ],
    tests: 2,
    pass: 1,
    skipped: 1,
  });
  const skippedRes = verifySuiteRun({ file: 'test/trusted-git.test.mjs', code: 0, tapText: skippedTap, minPass: 1 });
  assert.equal(skippedRes.ok, false);
  assert.match(skippedRes.reason, /skipped/i);
  assert.match(skippedRes.reason, /nested skip test/);

  const todoTap = buildTap({
    lines: [
      '    not ok 1 - nested todo test # TODO implement later',
      'ok 1 - outer test',
    ],
    tests: 2,
    pass: 1,
    todo: 1,
  });
  const todoRes = verifySuiteRun({ file: 'test/trusted-git.test.mjs', code: 0, tapText: todoTap, minPass: 1 });
  assert.equal(todoRes.ok, false);
  assert.match(todoRes.reason, /todo/i);
  assert.match(todoRes.reason, /nested todo test/);
});

test('verifySuiteRun catches describe.skip and describe.todo lines even when summary counters are 0', () => {
  const describeSkipTap = buildTap({
    lines: [
      'ok 1 - skipped suite # SKIP',
      'ok 2 - real passing test',
    ],
    tests: 1,
    pass: 1,
    skipped: 0,
    todo: 0,
  });
  const skipRes = verifySuiteRun({ file: 'test/trusted-git.test.mjs', code: 0, tapText: describeSkipTap, minPass: 1 });
  assert.equal(skipRes.ok, false);
  assert.match(skipRes.reason, /skipped/i);
  assert.match(skipRes.reason, /skipped suite/);

  const describeTodoTap = buildTap({
    lines: [
      'ok 1 - todo suite # TODO',
      'ok 2 - real passing test',
    ],
    tests: 1,
    pass: 1,
    skipped: 0,
    todo: 0,
  });
  const todoRes = verifySuiteRun({ file: 'test/trusted-git.test.mjs', code: 0, tapText: describeTodoTap, minPass: 1 });
  assert.equal(todoRes.ok, false);
  assert.match(todoRes.reason, /todo/i);
  assert.match(todoRes.reason, /todo suite/);
});

test('verifySuiteRun fails on Bail out! and non-TODO not ok TAP lines even when fail counter is 0', () => {
  const bailOutTap = buildTap({
    lines: [
      'ok 1 - first test',
      'Bail out! sandbox profile rejected',
    ],
    tests: 1,
    pass: 1,
    fail: 0,
  });
  const bailSummary = parseTapSummary(bailOutTap);
  assert.equal(bailSummary.bailedOut, true);
  const bailRes = verifySuiteRun({ file: 'test/run-sandbox.test.mjs', code: 0, tapText: bailOutTap, minPass: 1 });
  assert.equal(bailRes.ok, false);
  assert.match(bailRes.reason, /bailed out/i);
  assert.match(bailRes.reason, /sandbox profile rejected/);

  const notOkTap = buildTap({
    lines: [
      'ok 1 - first test',
      '    not ok 2 - hidden nested failure',
    ],
    tests: 1,
    pass: 1,
    fail: 0,
  });
  const notOkSummary = parseTapSummary(notOkTap);
  assert.deepEqual(notOkSummary.failedTitles, ['hidden nested failure']);
  const notOkRes = verifySuiteRun({ file: 'test/run-sandbox.test.mjs', code: 0, tapText: notOkTap, minPass: 1 });
  assert.equal(notOkRes.ok, false);
  assert.match(notOkRes.reason, /failing/i);
  assert.match(notOkRes.reason, /hidden nested failure/);
});

test('importing run-sandbox-tests.mjs does not crash when process.argv[1] is a nonexistent path', () => {
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(RUNNER_PATH)});`, 'nonexistent-arg'],
    { encoding: 'utf8', cwd: REPO_ROOT },
  );
  assert.equal(res.status, 0, res.stderr);
});

test('verifySuiteRun enforces per-file minPass, exit code, fail, and cancelled counts', () => {
  const belowFloor = verifySuiteRun({
    file: 'test/trusted-git.test.mjs',
    code: 0,
    tapText: buildTap({ lines: ['ok 1 - one'], tests: 1, pass: 1 }),
    minPass: 20,
  });
  assert.equal(belowFloor.ok, false);
  assert.match(belowFloor.reason, /trusted-git\.test\.mjs/);
  assert.match(belowFloor.reason, /20/);

  const nonzeroExit = verifySuiteRun({
    file: 'test/a.test.mjs',
    code: 1,
    tapText: buildTap({ lines: ['ok 1 - one'], tests: 1, pass: 1 }),
    minPass: 1,
  });
  assert.equal(nonzeroExit.ok, false);
  assert.match(nonzeroExit.reason, /code 1/);

  const failing = verifySuiteRun({
    file: 'test/a.test.mjs',
    code: 0,
    tapText: buildTap({ lines: ['ok 1 - one', 'not ok 2 - boom'], tests: 2, pass: 1, fail: 1 }),
    minPass: 1,
  });
  assert.equal(failing.ok, false);
  assert.match(failing.reason, /fail/i);

  const cancelled = verifySuiteRun({
    file: 'test/a.test.mjs',
    code: 0,
    tapText: buildTap({ lines: ['ok 1 - one'], tests: 2, pass: 1, cancelled: 1 }),
    minPass: 1,
  });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.reason, /cancelled/i);
});

test('verifySuiteRun requires exact run-sandbox Git LFS titles and ignores workflow-worktree titles', () => {
  const runSandboxSuite = SANDBOX_TEST_SUITES.find((s) => s.file === 'test/run-sandbox.test.mjs');
  assert.ok(runSandboxSuite, 'SANDBOX_TEST_SUITES includes test/run-sandbox.test.mjs');
  assert.ok(runSandboxSuite.requiredTitles?.length >= 2);

  const wrongLfsTap = buildTap({
    lines: [
      'ok 1 - a run branch with new Git LFS files is not pushed, whatever its .gitattributes say, and the rest is',
      'ok 2 - a run branch with a git-media pointer, which Git LFS still reads, is not pushed',
    ],
    tests: runSandboxSuite.minPass,
    pass: runSandboxSuite.minPass,
  });
  const missingRequired = verifySuiteRun({ ...runSandboxSuite, code: 0, tapText: wrongLfsTap });
  assert.equal(missingRequired.ok, false);
  assert.match(missingRequired.reason, /missing required passing test/i);

  const validLfsTap = buildTap({
    lines: runSandboxSuite.requiredTitles.map((title, i) => `ok ${i + 1} - ${title}`),
    tests: runSandboxSuite.minPass,
    pass: runSandboxSuite.minPass,
  });
  const okRes = verifySuiteRun({ ...runSandboxSuite, code: 0, tapText: validLfsTap });
  assert.equal(okRes.ok, true);
});

test('parseTapSummary ignores indented subtest summaries and reads top-level summary block', () => {
  const tapText = [
    'TAP version 13',
    '# Subtest: parent suite',
    '    # Subtest: child pass',
    '    ok 1 - child pass',
    '    # Subtest: child skip',
    '    ok 2 - child skip # SKIP gated',
    '    1..2',
    '    # tests 2',
    '    # pass 1',
    '    # fail 0',
    '    # cancelled 0',
    '    # skipped 1',
    '    # todo 0',
    'ok 1 - parent suite',
    '1..1',
    '# tests 3',
    '# suites 1',
    '# pass 2',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 50.0',
    '',
  ].join('\n');
  const summary = parseTapSummary(tapText);
  assert.ok(summary);
  assert.equal(summary.tests, 3);
  assert.equal(summary.pass, 2);
  assert.equal(summary.skipped, 0);
  assert.deepEqual(summary.passedTitles, ['child pass', 'parent suite']);
  assert.deepEqual(summary.skippedTitles, ['child skip']);
});

test('CLI runs when invoked through a symlink and exits 1 when RELEVO_TEST_NO_SANDBOX=1', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-sandbox-symlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const linkPath = path.join(dir, 'run-sandbox-link.mjs');
  fs.symlinkSync(RUNNER_PATH, linkPath);

  const res = spawnSync(process.execPath, [linkPath], {
    encoding: 'utf8',
    env: { ...process.env, RELEVO_TEST_NO_SANDBOX: '1' },
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /RELEVO_TEST_NO_SANDBOX/);
});

function extractJobBlock(yaml, jobName) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n');
}

test('.github/workflows/ci.yml defines macOS sandbox job with Homebrew before setup-node and keeps Linux test job', () => {
  const yaml = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
  assert.ok(extractJobBlock(yaml, 'test') !== null, 'Linux test job must remain for Protect main history ruleset');

  const sandboxBlock = extractJobBlock(yaml, 'sandbox');
  assert.ok(sandboxBlock !== null, 'sandbox job block must exist in .github/workflows/ci.yml');

  assert.match(sandboxBlock, /runs-on:\s*macos-latest/);
  assert.match(sandboxBlock, /node scripts\/run-sandbox-tests\.mjs/);
  assert.doesNotMatch(sandboxBlock, /RELEVO_TEST_NO_SANDBOX/);

  const brewIdx = sandboxBlock.indexOf('GITHUB_PATH');
  const setupNodeIdx = sandboxBlock.indexOf('actions/setup-node');
  assert.ok(brewIdx !== -1, 'sandbox job must configure Homebrew PATH before setup-node');
  assert.ok(setupNodeIdx !== -1, 'sandbox job must use actions/setup-node');
  assert.ok(brewIdx < setupNodeIdx, 'Homebrew/PATH setup must run before actions/setup-node');
});
