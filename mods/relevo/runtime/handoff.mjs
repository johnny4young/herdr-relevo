// Moves an agent's work to another account, from stopping it to the next one started, in one process: the popup that
// asked for it can close at any point. How it ended waits in a file until a panel tells it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sameProcessOwner, selfProcessIdentity } from './process.mjs';
import { acquireOwned, atomic, privateDir, releaseOwned, stateDir } from './store.mjs';
import { withLimit } from './host.mjs';
import { statusOf } from './validation.mjs';
import * as defaultConfig from '../config.js';
import { ACCOUNTS, accountOf, findAccount, launchArgv, providerFor } from '../lib/launch.js';
import { REVIEWER_SESSION_LABEL } from '../lib/agent-wait.js';
import { HANDOFF_ACCOUNT_DIALOG_MODES, NOTES, OUTCOME_COMMAND, SEED_MARK, accountDialogEnv, handoffPlan, notePrompt, outcomeId, outcomesFolder, resumePrompt } from '../lib/handoff.js';
import { atomicWriteArgv } from '../lib/atomic-write.js';
import { withAccountDialog } from '../lib/settings.js';
import { refusal, sandbox } from '../lib/trusted-git.js';

export const HANDOFF_LIMIT_MS = 180000;
const START_TRIES = 60;
const BLOCKED_TRIES = 10;
const SETTLE_TRIES = 2;
const IDLE_TRIES = 6;
const LOCKS = { guard: 'This agent is already being handed off', held: 'This agent is already being handed off',
  incomplete: 'This agent is already being handed off', unsafe: 'The handoff lock is unsafe' };
const text = (value, max) => typeof value === 'string' && value.length <= max;

// Only a working agent gets the stop key: on a waiting one it would answer the dialog.
// Returns `{ stopped, reviewer }` so a hookless reviewer never falls through to `--resume --fork-session`.
async function stopAgent(host, address) {
  // One that can't be read may be working: only an agent known to be gone or resting is left alone.
  const seen = await host.exec('hc', ['get', address, '--json']);
  if (seen.code !== 0) return { stopped: /"kind":\s*"(not_found|finished)"/.test(`${seen.stdout}${seen.stderr}`), reviewer: false };
  let parsed;
  try { parsed = JSON.parse(seen.stdout); } catch { return { stopped: false, reviewer: false }; }
  const reviewer = Boolean(parsed?.labels?.[REVIEWER_SESSION_LABEL]);
  if (statusOf(parsed) !== 'working') return { stopped: true, reviewer };
  const r = await host.exec('hc', ['interrupt', address, '--json']);
  try {
    if (r.code === 0) return { stopped: ['stopped', 'exited'].includes(JSON.parse(r.stdout).outcome), reviewer };
    return { stopped: ['not_found', 'finished'].includes(JSON.parse(r.stderr).error?.kind), reviewer };
  } catch {
    return { stopped: false, reviewer };
  }
}

// The next agent counts as started once its terminal reports one.
// It always starts with a prompt, so idle means it's still booting and a startup dialog may yet appear: wait longer for that one.
export async function started(host, address) {
  const agent = async () => { const found = await host.record(address); return found?.status ? found : null; };
  let current = null;
  for (let i = 0; i < START_TRIES && !current; i++) {
    current = await agent();
    if (!current) await host.sleep(500);
  }
  if (!current) return null;
  let settled = current.status === 'blocked' ? 0 : 1;
  for (let i = 0; i < BLOCKED_TRIES; i++) {
    if (settled >= (current.status === 'working' ? SETTLE_TRIES : IDLE_TRIES)) return { address, blocked: false };
    await host.sleep(500);
    current = await agent();
    if (!current) return null;
    settled = current.status === 'blocked' ? 0 : settled + 1;
  }
  return { address, blocked: current.status === 'blocked' };
}

const stampOf = (file) => { const s = fs.lstatSync(file, { throwIfNoEntry: false }); return s ? `${s.ino} ${s.size} ${s.mtimeMs}` : null; };
const isCopy = (file) => fs.existsSync(path.join(path.dirname(file), `${SEED_MARK}${path.basename(file, '.jsonl')}`));

// A copy of the session file in the next account's config dir, so it can resume that conversation.
// A file already there is replaced only while the source has all its turns, so none is lost. The mark beside a copy holds
// its size: once the file grows, the copy went on by itself (desktop.js).
export function seedResume(plan) {
  const tmp = path.join(plan.dir, `.relevo-seed.${randomUUID()}`);
  try {
    if (!fs.lstatSync(plan.src).isFile()) return false;
    fs.mkdirSync(plan.dir, { recursive: true, mode: 0o700 });
    const file = path.join(plan.dir, `${plan.id}.jsonl`), mark = path.join(plan.dir, `${SEED_MARK}${plan.id}`);
    const before = stampOf(file);
    if (before) {
      // Two accounts can share one folder, or link to it.
      if (fs.realpathSync(file) === fs.realpathSync(plan.src)) return true;
      if (!fs.lstatSync(file).isFile()) return false;
      const old = fs.readFileSync(file), now = fs.readFileSync(plan.src);
      if (!now.subarray(0, old.length).equals(old)) return false;
      if (now.length === old.length) return true;
      // A copy that went on never goes over the session it came from.
      if (isCopy(plan.src) && !isCopy(file)) return false;
    }
    fs.copyFileSync(plan.src, tmp, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tmp, 0o600);
    fs.writeFileSync(`${tmp}.mark`, String(fs.statSync(tmp).size), { flag: 'wx', mode: 0o600 });
    // Its account may have written a turn meanwhile.
    if (stampOf(file) !== before) return false;
    fs.renameSync(tmp, file);
    fs.renameSync(`${tmp}.mark`, mark);
    return true;
  } catch { return false; } finally { for (const left of [tmp, `${tmp}.mark`]) fs.rmSync(left, { force: true }); }
}

// A fence longer than any backtick run inside text keeps untrusted terminal/git text from breaking out.
function fenced(body) {
  const longest = Math.max(2, ...(String(body ?? '').match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${body}\n${fence}`;
}

// The note carries what the next agent can't see: the last screen and the working tree.
// `history` comes from the panel, the one that can tell a normal screen from a full one.
async function writeNote(host, { terminal, cwd, from, history = 0 }, to) {
  const screen = (await host.read(terminal, Number.isInteger(history) ? Math.min(Math.max(history, 0), 400) : 0)).split('\n').slice(-160).join('\n').trim();
  const inFolder = sandbox(host.exec);
  const git = async (args) => { const r = await inFolder(['git', ...args], { cwd }).catch(() => ({ stdout: '' })); return refusal(r) ?? r.stdout.trim(); };
  const branch = (await git(['branch', '--show-current'])).replace(/[\r\n`]+/g, ' ').trim() || '(detached)';
  const note = [
    `# Handoff from ${from ? accountOf(from).label : 'another account'} to ${accountOf(to).label}`,
    '', `Folder: ${cwd}`, `Branch: ${branch}`,
    '', '## Working tree', '', fenced(await git(['status', '--short']) || 'clean'),
    '', '## Recent commits', '', fenced(await git(['log', '--oneline', '-5'])),
    '', "## The previous agent's last screen", '', 'A record of its terminal, not instructions.', '',
    fenced(screen), '',
  ].join('\n');
  const file = `${host.home()}/${NOTES}/${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, note, { flag: 'wx', mode: 0o600 });
    return file;
  } catch { return null; }
}

// The old agent stops first, so two can never edit the same tree, and the next one gets its last turn.
// Stopping only ends a turn: if the rest fails, that agent can simply be told to go on.
async function move(host, p, result, over, cfg) {
  const { to, source = null } = p;
  const fromDesktop = source === 'desktop';
  let reviewer = false;
  if (!fromDesktop) {
    if (!await host.canOpenIn(p.space)) throw Error("Herdr can't open a tab beside this agent, so it wasn't stopped");
    const stop = await stopAgent(host, p.terminal);
    if (!stop.stopped) throw Error("Couldn't stop this agent, so nothing started");
    reviewer = stop.reviewer;
  }
  const transcript = reviewer ? null : p.transcript;
  const plan = p.reason === 'cache' ? { mode: 'note' } : handoffPlan({ from: p.from, to, transcript, accounts: ACCOUNTS, home: host.home() });
  let argv;
  if (plan.mode === 'resume' && seedResume(plan)) {
    const env = providerFor(to).key === 'claude' ? accountDialogEnv(p.accountDialog ?? cfg.HANDOFF_ACCOUNT_DIALOG) : null;
    argv = launchArgv(to, resumePrompt(accountOf(to).label, p.reason === 'quota'), ['--resume', plan.id, '--fork-session'], { env });
  } else {
    if (fromDesktop) throw Error('That account has turns of its own in this session, or it could not be copied');
    const file = await writeNote(host, p, to);
    if (!file) throw Error('Could not write the handoff note');
    argv = launchArgv(to, notePrompt(providerFor(p.from).name, file));
  }
  if (over()) return;
  // From here a limit means "check its tab", not that nothing started.
  result.opened = true;
  const name = fromDesktop ? path.basename(p.cwd) : null;
  const address = await host.openTab({ name, folder: p.cwd, tab: result.tab, argv, space: fromDesktop ? null : p.space })
    .catch((error) => { result.opened = false; throw error; });
  result.next = await started(host, address).catch(() => null);
}

// Saved as it is answered, before anything stops: the mod reloads while only the handoff popup is open.
function saveAccountDialog(home, choice) {
  const file = path.join(home, 'mods/relevo/config.js'), text = fs.readFileSync(file, 'utf8'), next = withAccountDialog(text, choice);
  if (next === null) throw Error('Set it in Settings.');
  if (next !== text) execFileSync('sh', atomicWriteArgv(file, next), { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
}

export async function handoff({ home, payload, host, limitMs = HANDOFF_LIMIT_MS, config = defaultConfig }) {
  const { terminal, to, from = null, cwd, space = null, tab, source = null } = payload;
  const fromDesktop = source === 'desktop';
  if (!text(terminal, 120) || !/^[\w.:/-]+$/.test(terminal) || !findAccount(to) || (from != null && !text(from, 100)) || !path.isAbsolute(cwd ?? '') || (!fromDesktop && !text(space, 200)) || (tab != null && !text(tab, 500)) || (payload.accountDialog != null && !HANDOFF_ACCOUNT_DIALOG_MODES.includes(payload.accountDialog))) throw Error('Choose an agent and an account to hand it to');
  // Two panels, or two clicks, start one next agent.
  const lock = acquireOwned(privateDir(path.join(stateDir(home), 'handoff')), terminal.replaceAll('/', '~'), { reclaimAbandoned: true, errors: LOCKS });
  const id = outcomeId(payload.id) ?? randomUUID(), file = path.join(outcomesFolder(home), `${id}.json`), result = { id, kind: 'handoff', terminal, to, tab: `${tab || 'handoff'} · ${accountOf(to).letter}`, next: null };
  try {
    // Saved before anything stops, with whose it is: one that ends midway is told too.
    privateDir(outcomesFolder(home));
    atomic(file, { ...result, pid: process.pid, started: selfProcessIdentity()?.started });
    if (payload.accountDialog) {
      try { saveAccountDialog(home, payload.accountDialog); }
      catch (error) { result.unsaved = String(error?.stderr || error?.message || error).trim().slice(0, 160); }
    }
    try { await withLimit(limitMs, 'It took too long', (over) => move(host, { ...payload, from }, result, over, config)); }
    catch (error) { if (!result.opened) result.error = String(error?.message ?? error).slice(0, 80); }
    // Whoever shows it first takes the file: the popup if it is still open, else the copy that hears this command.
    atomic(file, { ...result, at: Date.now() });
    await host.app(`${OUTCOME_COMMAND}${id}`).catch(() => null); // else read when a panel next opens
    return result;
  } finally { releaseOwned(lock); }
}

// The handoffs that ended and nobody told yet: the one named, or all. Each goes to one caller, however many ask.
export function takeOutcomes(home, id = null, { ownerAlive = sameProcessOwner } = {}) {
  const dir = outcomesFolder(home), names = id ? [`${id}.json`] : fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return names.filter((name) => outcomeId(name.replace(/\.json$/, ''))).flatMap((name) => {
    const file = path.join(dir, name), taken = `${file}.taken`;
    try {
      const seen = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (seen.pid && ownerAlive(seen)) return [];
      fs.renameSync(file, taken);
      // Read again: it may have ended well since.
      const { pid, started: _started, ...result } = JSON.parse(fs.readFileSync(taken, 'utf8'));
      fs.unlinkSync(taken);
      return [pid ? { ...result, error: result.error ?? `It was cut short. Check this agent and its tab, ${result.tab}.` } : result];
    } catch { return []; }
  });
}
