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
    .replace(/^ {0,3}(`{3,}(?!.*`)|~{3,})[\s\S]*?(?:^ {0,3}\1|(?![\s\S]))/gm, '')
    .split('<!--').map((part, i) => (i ? part.split('-->').slice(1).join('-->') : part)).join(' ')
    .replace(/(`+)[^`]*\1/g, ' ');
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
  // A link leads to a file that may serve other accounts, so it isn't edited.
  return fs.lstatSync(file).isFile() && read(file) !== null ? 'no-import' : 'own';
}

export function inspectInstructions(home, accounts) {
  const main = path.join(home, '.claude'), globalMd = path.join(main, 'CLAUDE.md'), globalRules = path.join(main, 'rules');
  const hasMd = Boolean(read(globalMd)?.trim());
  const hasRules = attempt(() => fs.readdirSync(globalRules), []).some((name) => !name.startsWith('.'));
  if (!hasMd && !hasRules) return [];
  const stored = attempt(() => readRegularJson(path.join(home, DISMISSED)).data?.dismissed);
  const dismissed = Array.isArray(stored) ? stored : [];
  return accounts.map((account) => ({ ...account, dir: path.join(home, account.claudeDir) }))
    .filter(({ dir }) => stat(dir)?.isDirectory() && !same(dir, main))
    .map(({ key, label, claudeDir, dir }) => {
      const shown = `~/${path.relative(home, dir)}`, rulesDir = path.join(dir, 'rules');
      const md = hasMd ? mdState(path.join(dir, 'CLAUDE.md'), globalMd, home) : 'ok';
      const rules = !hasRules || same(rulesDir, globalRules) ? 'ok' : absent(rulesDir) ? 'missing' : 'own';
      const problems = [
        md === 'own' ? 'keeps its own CLAUDE.md' : md !== 'ok' && "doesn't load your CLAUDE.md",
        rules === 'own' ? 'keeps its own rules' : rules !== 'ok' && "doesn't load your rules",
      ].filter(Boolean);
      const changes = [
        md === 'missing' && `Create ${shown}/CLAUDE.md with ${IMPORT}`,
        md === 'no-import' && `Back up ${shown}/CLAUDE.md and add ${IMPORT} at its top`,
        rules === 'missing' && `Link ${shown}/rules to ~/.claude/rules`,
      ].filter(Boolean);
      return { key, label, claudeDir, md, rules, problems, changes, dismissed: problems.length > 0 && dismissed.includes(path.relative(home, dir)) };
    });
}

const inspectOne = (home, account) => inspectInstructions(home, [account])[0] ?? null;
const failure = (home, error) => String(error?.message ?? error).replaceAll(home, '~');

// Makes the changes the person saw in `expected`, and none if they are no longer the same.
export function shareInstructions(home, account, expected, now = new Date()) {
  const before = inspectOne(home, account);
  if (JSON.stringify(before?.changes) !== JSON.stringify(expected)) return { account: before, error: 'The files changed. Check the changes again.' };
  let backup = null, error = null;
  try {
    // atomicText refuses a folder that is a link.
    const dir = fs.realpathSync(path.join(home, account.claudeDir)), file = path.join(dir, 'CLAUDE.md');
    if (before.md === 'missing') fs.writeFileSync(file, `${IMPORT}\n`, { flag: 'wx', mode: 0o600 });
    if (before.md === 'no-import') {
      const { mode } = fs.statSync(file), copy = `${file}.relevo-backup-${now.toISOString().replace(/\D/g, '').slice(0, 14)}`;
      fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      backup = `~/${path.join(account.claudeDir, path.basename(copy))}`;
      atomicText(file, Buffer.concat([Buffer.from(`${IMPORT}\n\n`), fs.readFileSync(copy)]));
      fs.chmodSync(file, mode & 0o777);
    }
    if (before.rules === 'missing') fs.symlinkSync(path.join(home, '.claude', 'rules'), path.join(dir, 'rules'));
  } catch (e) { error = failure(home, e); }
  return { account: inspectOne(home, account), backup, error };
}

export async function dismissInstructions(home, account, dismissed) {
  const dir = path.relative(home, path.join(home, account.claudeDir));
  try {
    await updateLockedAsync(path.join(home, DISMISSED), (current) => {
      const others = (Array.isArray(current.dismissed) ? current.dismissed : []).filter((d) => d !== dir);
      return { version: 1, dismissed: dismissed ? [...others, dir] : others };
    });
    return { account: inspectOne(home, account), error: null };
  } catch (e) { return { account: inspectOne(home, account), error: failure(home, e) }; }
}
