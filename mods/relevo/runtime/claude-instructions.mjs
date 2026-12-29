// With CLAUDE_CONFIG_DIR set, Claude Code doesn't load ~/.claude/CLAUDE.md or ~/.claude/rules. This finds the accounts
// that miss them and, when asked, adds the import and the link.
import fs from 'node:fs';
import path from 'node:path';
import { atomicText, readRegularJson, updateLockedAsync } from './store.mjs';

const IMPORT = '@~/.claude/CLAUDE.md';
const DISMISSED = '.local/state/relevo/claude-instructions.json';
// As deep as Claude follows imports.
const MAX_HOPS = 4;

const attempt = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };
const stat = (file) => attempt(() => fs.statSync(file));
const same = (a, b) => { const x = stat(a), y = stat(b); return Boolean(x && y && x.dev === y.dev && x.ino === y.ino); };
const absent = (file) => attempt(() => !fs.lstatSync(file, { throwIfNoEntry: false }), false);
const read = (file) => (stat(file)?.isFile() ? attempt(() => fs.readFileSync(file, 'utf8')) : null);

// The files a CLAUDE.md imports. Claude skips an @path in code or in a comment.
function imports(file, home) {
  const prose = (read(file) ?? '')
    .replace(/^ {0,3}(`{3,}(?!.*`)|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, '')
    .replace(/(?<=^|\n[ \t]*\n)(?:(?: {4}|\t).*(?:\n|$))+/g, '')
    .replace(/(`+)(?:(?!\n[ \t]*\n)[^`])*\1/g, ' ')
    .split('<!--').map((part, i) => (i ? part.split('-->').slice(1).join('-->') : part)).join(' ');
  return [...prose.matchAll(/(?:^|\s)@((?:\\ |\S)+)/g)].map(([, raw]) => {
    const target = raw.replaceAll('\\ ', ' ');
    return target.startsWith('~/') ? path.join(home, target.slice(2)) : path.resolve(path.dirname(file), target);
  });
}

function reaches(file, global, home) {
  const seen = new Set();
  let files = [file];
  for (let hop = 0; hop < MAX_HOPS && files.length; hop += 1) {
    const next = files.flatMap((f) => imports(f, home));
    if (next.some((f) => same(f, global))) return true;
    files = [...new Set(next)].filter((f) => !seen.has(f));
    for (const f of files) seen.add(f);
  }
  return false;
}

function mdState(file, global, home) {
  if (absent(file)) return 'missing';
  if (same(file, global) || reaches(file, global, home)) return 'ok';
  if (read(file) === null) return 'unreadable';
  // A link leads to a file that may serve other accounts, so it isn't edited.
  return fs.lstatSync(file).isSymbolicLink() ? 'own' : 'no-import';
}

const visible = (dir) => attempt(() => fs.readdirSync(dir).filter((name) => !name.startsWith('.')));

function rulesState(dir, global) {
  if (same(dir, global)) return 'ok';
  if (absent(dir)) return 'missing';
  const names = visible(dir);
  if (!names) return 'unreadable';
  if (!names.length) return 'empty';
  const has = (target) => names.some((name) => same(path.join(dir, name), target));
  return has(global) || visible(global).every((name) => has(path.join(global, name))) ? 'ok' : 'own';
}

const MD_PROBLEMS = { missing: "doesn't load your CLAUDE.md", 'no-import': "doesn't load your CLAUDE.md", own: 'keeps its own CLAUDE.md', unreadable: "its CLAUDE.md can't be read" };
const RULES_PROBLEMS = { missing: "doesn't load your rules", empty: 'its rules folder is empty', own: 'keeps its own rules', unreadable: "its rules can't be read" };

export function inspectInstructions(home, accounts) {
  const main = path.join(home, '.claude'), globalMd = path.join(main, 'CLAUDE.md'), globalRules = path.join(main, 'rules');
  const hasMd = Boolean(read(globalMd)?.trim());
  const hasRules = Boolean(visible(globalRules)?.length);
  if (!hasMd && !hasRules) return [];
  const stored = attempt(() => readRegularJson(path.join(home, DISMISSED)).data?.dismissed);
  const dismissed = Array.isArray(stored) ? stored : [];
  return accounts.map((account) => ({ ...account, dir: path.join(home, account.claudeDir) }))
    .filter(({ dir }) => stat(dir)?.isDirectory() && !same(dir, main))
    .map(({ key, label, claudeDir, dir }) => {
      const shown = `~/${path.relative(home, dir)}`;
      const md = hasMd ? mdState(path.join(dir, 'CLAUDE.md'), globalMd, home) : 'ok';
      const rules = hasRules ? rulesState(path.join(dir, 'rules'), globalRules) : 'ok';
      const problems = [MD_PROBLEMS[md], RULES_PROBLEMS[rules]].filter(Boolean);
      const changes = [
        md === 'missing' && `Create ${shown}/CLAUDE.md with ${IMPORT}`,
        md === 'no-import' && `Back up ${shown}/CLAUDE.md and add ${IMPORT} at its top`,
        rules === 'missing' && `Link ${shown}/rules to ~/.claude/rules`,
      ].filter(Boolean);
      return { key, label, claudeDir, md, rules, problems, changes, dismissed: problems.length > 0 && dismissed.includes(path.relative(home, dir)) };
    });
}

const CHANGED = 'The files changed. Check the changes again.';
// The real path first: it can contain the other.
const failure = (home, error) => String(error?.message ?? error).replaceAll(fs.realpathSync(home), '~').replaceAll(home, '~');

// Makes the changes the person saw in `expected`, and none if they are no longer the same.
export function shareInstructions(home, account, expected, now = new Date()) {
  const [before] = inspectInstructions(home, [account]);
  if (JSON.stringify(before?.changes) !== JSON.stringify(expected)) return { backup: null, error: CHANGED };
  let backup = null, error = null;
  try {
    // atomicText refuses a folder that is a link.
    const dir = fs.realpathSync(path.join(home, account.claudeDir)), file = path.join(dir, 'CLAUDE.md');
    if (before.md === 'missing') fs.writeFileSync(file, `${IMPORT}\n`, { flag: 'wx', mode: 0o600 });
    if (before.md === 'no-import') {
      const { mode } = fs.statSync(file), copy = `${file}.relevo-backup-${now.toISOString().replace(/\D/g, '').slice(0, 14)}`;
      fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      backup = `~/${path.join(account.claudeDir, path.basename(copy))}`;
      const own = fs.readFileSync(copy), next = `${copy}.new`;
      try {
        atomicText(next, Buffer.concat([Buffer.from(`${IMPORT}\n\n`), own]));
        fs.chmodSync(next, mode & 0o777);
        if (!fs.readFileSync(file).equals(own)) throw Error(CHANGED);
        fs.renameSync(next, file);
      } finally { fs.rmSync(next, { force: true }); }
    }
    if (before.rules === 'missing') fs.symlinkSync(path.join(home, '.claude', 'rules'), path.join(dir, 'rules'));
  } catch (e) { error = failure(home, e); }
  return { backup, error };
}

export async function dismissInstructions(home, account, dismissed) {
  const dir = path.relative(home, path.join(home, account.claudeDir));
  try {
    await updateLockedAsync(path.join(home, DISMISSED), (current) => {
      const others = (Array.isArray(current.dismissed) ? current.dismissed : []).filter((d) => d !== dir);
      return { version: 1, dismissed: dismissed ? [...others, dir] : others };
    });
    return { error: null };
  } catch (e) { return { error: failure(home, e) }; }
}
