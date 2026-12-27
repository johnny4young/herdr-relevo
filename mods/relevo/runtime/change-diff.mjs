import { QUIET, leftOutRepos } from './worktree.mjs';
import { sandboxRead } from './run-git.mjs';

// What a reviewer is shown of the change: it has no shell to read the diff itself. A submodule shows by the commit it
// points to, read from files: git starts nothing inside it.
// `tree`: the snapshot accepting would commit. Without one, the checkout as git reads it through its own index.
export const MAX_DIFF = 24000, MAX_NEW_FILE = 6000, MAX_LISTED = 200, MAX_NAMES = 8 * 1024 * 1024;
// Bytes, not characters: the prompt travels as one argument of `hc send`, at most 128 KiB on Linux, and the rest of it
// (expected outcome, check output, feedback, preferences) can take some 50 KB.
export const MAX_SECTION = 76000, SECTION_NOTES = 5000;
// A file name can hold a newline and pass for a line of the list, so such a name is quoted and escaped.
export const shown = (name) => (/^\(|[\p{Cc}"\\\u2028\u2029]| -> /u.test(name)
  ? JSON.stringify(name).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) : name);
// Git's own line for a file it takes as binary: a NUL byte or a `-diff` attribute is enough. Lines of content start with +, - or a space.
export const HIDDEN = /(?:^|\n)Binary files [^\n]* differ(?=\n|$)/g;
export const incomplete = (missing) => (missing.length ? `INCOMPLETE: this is not the whole change. ${missing.join('; ')}. Say in your report what you could not review.` : '');
export const unseen = (count) => count > 0 && `the content of ${count} files is not shown`;
export const leftOut = (repos) => (repos ? repos.length > 0 && `these repositories inside the checkout are in neither the change nor the commit: ${repos.slice(0, 10).map((name) => shown(name).slice(0, 100)).join(', ')}${repos.length > 10 ? ` and ${repos.length - 10} more` : ''}`
  : 'repositories inside the checkout could not be looked for');

export function parseNameStatus(stdout) {
  const names = stdout.split('\0').slice(0, -1), edits = [], added = [];
  for (let i = 0; i < names.length;) {
    const status = names[i][0], paths = names.slice(i + 1, i += 'RC'.includes(status) ? 3 : 2);
    if (paths.length) (status === 'A' ? added : edits).push({ status, paths });
  }
  return { edits, added };
}

// Read in the sandbox: with no snapshot, the diff is the agent's files, whose attributes stay off.
export const readGit = ([, ...args], options) => sandboxRead(args[0] === '-C' ? args[1] : undefined, args, options);

export async function changeOf(root, base, env, tree = null, runImpl = readGit) {
  const git = (args, limit = MAX_DIFF * 2) => runImpl(['git', '-C', root, '--no-optional-locks', ...QUIET, ...args], { timeout: 30000, limit, env: { ...process.env, ...env, GIT_NO_LAZY_FETCH: '1' } });
  if (tree) {
    const read = (args, files = [], limit = undefined) => git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty', ...args, base, tree, '--', ...files.map((name) => `:(top,literal)${name}`)], limit);
    const [diff, repos] = await Promise.all([read([]), leftOutRepos(root, tree, env).catch(() => null)]);
    if (diff.code !== 0 && !diff.truncated) return `Could not read the diff: ${String(diff.stderr).trim().slice(0, 300)}`;
    const fits = !diff.truncated && diff.stdout.length <= MAX_DIFF;
    if (fits && repos?.length === 0 && !diff.stdout.match(HIDDEN)) return diff.stdout.trim() || 'No changes.';
    return listedDiff(read, diff.stdout, { fits, repos });
  }
  const tracked = (...only) => git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', ...only, base, '--']);
  const [diff, untracked] = await Promise.all([tracked(), git(['ls-files', '--others', '--exclude-standard'])]);
  // A diff past the read limit comes back cut, not failed: the reviewer gets its start and the note below.
  if (diff.code !== 0 && !diff.truncated) return `Could not read the diff: ${String(diff.stderr).trim().slice(0, 300)}`;
  const added = untracked.stdout.split('\n').filter(Boolean);
  const text = diff.stdout.trim() || 'No changes to tracked files.', repos = added.filter((name) => /\/"?$/.test(name));
  // A deleted binary file has no content left to miss. Git picks them: a name can end like its line for one.
  const binary = diff.stdout.match(HIDDEN)?.length ?? 0, deleted = binary ? (await tracked('--diff-filter=D')).stdout.match(HIDDEN)?.length ?? 0 : 0;
  return [incomplete([unseen(binary - deleted), leftOut(repos), untracked.code !== 0 && 'the list of new files could not be read whole',
    added.length > 50 && `${added.length - 50} more new files are not listed`].filter(Boolean)),
  text.length > MAX_DIFF ? `${text.slice(0, MAX_DIFF)}\n… the diff goes on; read the files it names.` : text,
  added.length ? `New files, not in the diff:\n${added.slice(0, 50).join('\n')}` : ''].filter(Boolean).join('\n\n');
}

// Not shown whole: edits to files that were there come first, and one new file can't use up the room. What is
// missing is said at the top: an edit must never hide behind many new files.
export async function listedDiff(read, start, { fits, repos }) {
  const named = await read(['--name-status', '-z'], [], MAX_NAMES);
  const { edits, added } = parseNameStatus(named.stdout);
  const parts = [], lines = [], files = [...edits, ...added.slice(0, fits ? added.length : MAX_LISTED)];
  let room = MAX_DIFF, unread = 0, hidden = 0;
  for (const { status, paths } of files) {
    // The note goes before the name, which could hold one of its own.
    const note = (said) => lines.push(`${status} ${said}${paths.map(shown).join(' -> ')}`);
    if (!fits && (room <= 0 || lines.length >= MAX_LISTED)) { note('(not shown) '); continue; }
    const got = await read([], paths), text = got.stdout.trim();
    if (got.code !== 0 && !got.truncated) { unread++; note('(could not be read) '); continue; }
    const part = text.slice(0, fits ? text.length : status === 'A' ? Math.min(room, MAX_NEW_FILE) : room), whole = !got.truncated && part.length === text.length;
    if (part) parts.push(whole ? part : `${part}\n… ${shown(paths.at(-1))} is cut here`);
    room -= part.length;
    const binary = status !== 'D' && Boolean(text.match(HIDDEN));
    if (binary) hidden++;
    note(binary ? '(content not shown) ' : !part ? '(not shown) ' : whole ? '' : '(cut) ');
  }
  const body = parts.join('\n') || start.slice(0, MAX_DIFF) || 'No changes.';
  let left = MAX_SECTION - SECTION_NOTES - Buffer.byteLength(body);
  const end = lines.findIndex((line) => (left -= Buffer.byteLength(line) + 1) < 0), list = end < 0 ? lines : lines.slice(0, end);
  const unlistedEdits = Math.max(0, edits.length - list.length), unlistedNew = edits.length + added.length - unlistedEdits - list.length;
  const unlisted = [named.truncated ? 'reading the list of changed files stopped before its end' : named.code !== 0 && `the list of changed files could not be read (${shown(String(named.stderr).trim().slice(0, 300))})`,
    unlistedEdits && `${unlistedEdits} more modified, deleted or renamed files are not listed`, unlistedNew && `${unlistedNew} more new files are not listed`].filter(Boolean);
  return [incomplete([...unlisted, unread && `${unread} files could not be read`, unseen(hidden), leftOut(repos)].filter(Boolean)),
    body,
    list.length && `${fits ? '' : '… the diff goes on; read the files marked cut or not shown. '}${unlisted.length ? 'Some of the' : 'All'} changed files (A added, M modified, D deleted, R renamed):\n${list.join('\n')}`].filter(Boolean).join('\n\n');
}
