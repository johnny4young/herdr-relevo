import './fake/git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  HIDDEN,
  MAX_DIFF,
  MAX_LISTED,
  MAX_NEW_FILE,
  MAX_SECTION,
  SECTION_NOTES,
  changeOf,
  incomplete,
  leftOut,
  listedDiff,
  parseNameStatus,
  shown,
  unseen,
} from '../runtime/change-diff.mjs';
import { prepareWorktree, snapshotTree, trustedEnv } from '../runtime/worktree.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

test('shown passes plain paths through and JSON-escapes unsafe path names', () => {
  assert.equal(shown('src/app.js'), 'src/app.js');
  assert.equal(shown('a/b-c_1.mjs'), 'a/b-c_1.mjs');
  assert.equal(shown('(not shown) a.js'), '"(not shown) a.js"');
  assert.equal(shown('line1\nline2'), '"line1\\nline2"');
  assert.equal(shown('quote"and\\slash'), '"quote\\"and\\\\slash"');
  assert.equal(shown('old -> new'), '"old -> new"');
  assert.equal(shown('sep\u2028and\u2029del\u007f'), '"sep\\u2028and\\u2029del\\u007f"');
});

test('incomplete, unseen and leftOut format notices across empty, bounded and overflow inputs', () => {
  assert.equal(incomplete([]), '');
  assert.equal(
    incomplete(['first gap', 'second gap']),
    'INCOMPLETE: this is not the whole change. first gap; second gap. Say in your report what you could not review.',
  );
  assert.equal(unseen(0), false);
  assert.equal(unseen(3), 'the content of 3 files is not shown');

  assert.equal(leftOut(null), 'repositories inside the checkout could not be looked for');
  assert.equal(leftOut([]), false);
  assert.equal(
    leftOut(['vendor/sub', 'bad\nrepo']),
    'these repositories inside the checkout are in neither the change nor the commit: vendor/sub, "bad\\nrepo"',
  );

  const longName = `dir/${'x'.repeat(120)}`;
  const twelve = [longName, ...Array.from({ length: 11 }, (_, i) => `sub-${i}`)];
  const notice = leftOut(twelve);
  assert.match(notice, /and 2 more$/);
  assert.ok(notice.includes(longName.slice(0, 100)));
  assert.ok(!notice.includes(longName));
});

test('parseNameStatus drops trailing slot, splits added vs edits, and handles partial records', () => {
  const full = parseNameStatus('M\0a.js\0A\0b.js\0D\0c.js\0R100\0old.js\0new.js\0C090\0src.js\0copy.js\0');
  assert.deepEqual(full.edits, [
    { status: 'M', paths: ['a.js'] },
    { status: 'D', paths: ['c.js'] },
    { status: 'R', paths: ['old.js', 'new.js'] },
    { status: 'C', paths: ['src.js', 'copy.js'] },
  ]);
  assert.deepEqual(full.added, [{ status: 'A', paths: ['b.js'] }]);

  assert.deepEqual(parseNameStatus('M\0par'), { edits: [], added: [] });
  assert.deepEqual(parseNameStatus('R100\0par'), { edits: [], added: [] });
  assert.deepEqual(parseNameStatus('R100\0old\0ne'), {
    edits: [{ status: 'R', paths: ['old'] }],
    added: [],
  });
});

test('listedDiff prioritizes edits over added, caps new files, marks statuses, and enforces section budget', async () => {
  const newBody = 'n'.repeat(MAX_NEW_FILE + 500);
  const editBody = 'e'.repeat(MAX_DIFF - MAX_NEW_FILE);
  const nameStatus = [
    'A', 'new-big.js',
    'A', 'after-budget.js',
    'M', 'edit-first.js',
    'M', 'unreadable.js',
    'M', 'bin.dat',
    '',
  ].join('\0');

  const read = async (args, files = []) => {
    if (args.includes('--name-status')) return { code: 0, stdout: nameStatus, stderr: '', truncated: false };
    const [file] = files;
    if (file === 'edit-first.js') return { code: 0, stdout: editBody, stderr: '', truncated: false };
    if (file === 'unreadable.js') return { code: 1, stdout: '', stderr: 'failed', truncated: false };
    if (file === 'bin.dat') return { code: 0, stdout: 'Binary files a/bin.dat and b/bin.dat differ', stderr: '', truncated: false };
    if (file === 'new-big.js') return { code: 0, stdout: newBody, stderr: '', truncated: false };
    return { code: 0, stdout: 'x', stderr: '', truncated: false };
  };

  const out = await listedDiff(read, '', { fits: false, repos: [] });
  assert.match(out, /INCOMPLETE: this is not the whole change\./);
  assert.match(out, /1 files could not be read/);
  assert.match(out, /the content of 1 files is not shown/);
  assert.match(out, /M edit-first\.js/);
  assert.match(out, /M \(could not be read\) unreadable\.js/);
  assert.match(out, /M \(content not shown\) bin\.dat/);
  assert.match(out, /A \(cut\) new-big\.js/);
  assert.match(out, /A \(not shown\) after-budget\.js/);
  assert.match(out, /… new-big\.js is cut here/);
  assert.ok(!out.includes('n'.repeat(MAX_NEW_FILE + 1)));

  const manyNames = Array.from({ length: MAX_LISTED + 10 }, (_, i) => `M\0${'p'.repeat(260)}-${i}.js`).join('\0') + '\0';
  const budgetRead = async (args) => {
    if (args.includes('--name-status')) return { code: 0, stdout: manyNames, stderr: '', truncated: true };
    return { code: 0, stdout: 'd'.repeat(120), stderr: '', truncated: false };
  };
  const budgeted = await listedDiff(budgetRead, 'fallback', { fits: false, repos: [] });
  assert.match(budgeted, /reading the list of changed files stopped before its end/);
  assert.match(budgeted, /more modified, deleted or renamed files are not listed/);
  assert.ok(Buffer.byteLength(budgeted) <= MAX_SECTION + 2000);

  const failedNames = await listedDiff(
    async () => ({ code: 2, stdout: '', stderr: 'bad tree\n', truncated: false }),
    'start diff',
    { fits: false, repos: [] },
  );
  assert.match(failedNames, /the list of changed files could not be read \(bad tree\)/);
  assert.match(failedNames, /start diff/);
  assert.equal(SECTION_NOTES, 5000);
  assert.ok(HIDDEN.test('Binary files a/x and b/x differ'));
});

test('changeOf working-tree mode skips deleted binaries, reports untracked overflow, nested repos and errors', async () => {
  const untrackedLines = [
    'nested/repo/',
    ...Array.from({ length: 55 }, (_, i) => `file-${i}.txt`),
  ].join('\n');
  const diffText = [
    'diff --git a/deleted.bin b/deleted.bin',
    'Binary files a/deleted.bin and /dev/null differ',
    'diff --git a/kept.bin b/kept.bin',
    'Binary files a/kept.bin and b/kept.bin differ',
  ].join('\n');

  const runImpl = async ([, ...args]) => {
    if (args.includes('ls-files')) return { code: 0, stdout: untrackedLines, stderr: '', truncated: false };
    if (args.includes('--diff-filter=D')) return { code: 0, stdout: 'Binary files a/deleted.bin and /dev/null differ\n', stderr: '', truncated: false };
    return { code: 0, stdout: diffText, stderr: '', truncated: false };
  };

  const out = await changeOf('/tmp/fake', 'HEAD', {}, null, runImpl);
  assert.match(out, /the content of 1 files is not shown/);
  assert.match(out, /these repositories inside the checkout are in neither the change nor the commit: nested\/repo\//);
  assert.match(out, /6 more new files are not listed/);
  assert.match(out, /New files, not in the diff:/);

  const errOut = await changeOf('/tmp/fake', 'HEAD', {}, null, async ([, ...args]) => {
    if (args.includes('ls-files')) return { code: 0, stdout: '', stderr: '', truncated: false };
    return { code: 128, stdout: '', stderr: 'fatal: bad revision', truncated: false };
  });
  assert.equal(errOut, 'Could not read the diff: fatal: bad revision');
});

test('changeOf snapshot mode handles clean fit, nested repo detection and diff error on a real git repo', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-diff-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo'), home = path.join(base, 'home'), indexDir = path.join(base, 'idx');
  fs.mkdirSync(root); fs.mkdirSync(home); fs.mkdirSync(indexDir);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');

  const wt = await prepareWorktree({ root, title: 'Diff test', home });
  const env = await trustedEnv(wt);

  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'one\ntwo\n');
  const cleanTree = await snapshotTree(wt.path, env, indexDir);
  const cleanOut = await changeOf(wt.path, wt.baseCommit, env, cleanTree);
  assert.match(cleanOut, /\+two/);
  assert.ok(!cleanOut.includes('INCOMPLETE:'));

  const inner = path.join(wt.path, 'sub', 'inner');
  fs.mkdirSync(inner, { recursive: true });
  git(inner, 'init', '-q');
  fs.writeFileSync(path.join(inner, 'x.txt'), 'nested\n');
  const nestedTree = await snapshotTree(wt.path, env, indexDir);
  const nestedOut = await changeOf(wt.path, wt.baseCommit, env, nestedTree);
  assert.match(nestedOut, /INCOMPLETE: this is not the whole change\./);
  assert.match(nestedOut, /sub\/inner/);

  const errOut = await changeOf(wt.path, wt.baseCommit, env, nestedTree, async () => ({
    code: 2, stdout: '', stderr: 'broken diff\n', truncated: false,
  }));
  assert.equal(errOut, 'Could not read the diff: broken diff');
});
