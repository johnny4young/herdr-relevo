#!/usr/bin/env node
// Installs, updates, checks and removes Relevo in a Herdr app folder. `relevo.mjs help` says how.
// It records a sha256 of each file it writes, so an update replaces only what the person left as installed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { needsEngine } from '../mods/relevo/lib/engine.js';
import { RELEVO_MODS, SMOKE_FILE, smoke, smokeDue, smokeRecord } from '../mods/relevo/lib/smoke.js';
import { PANELS_FILE, PANEL_KEYS, applyPanels, panelsText, parsePanels, readPanels } from '../mods/relevo/lib/panels.js';
import { summarize as summarizeUsage } from '../mods/relevo/lib/usage.js';
import { formatStats, summarizeStuck } from '../mods/relevo/lib/stuck-stats.js';
import { brokenLinks, ghSignedIn, hookCheck, names, onPath, programs, quotaPolling, versionOut } from './doctor-report.mjs';

const MODS = RELEVO_MODS;
const LAYOUTS = ['layouts/relevo.json', 'layouts/relevo.svg'];
// The person's own settings: created once from the example, then never read, replaced or recorded.
const CONFIG = 'mods/relevo/config.js';
const STATE = 'relevo-install';
const CLI = 'mods/relevo/runtime/cli.mjs';
const COMMUNITY = ['issues'];
const HELP = `Usage: relevo.mjs <install|update|doctor|smoke|uninstall|glance|stats|mcp|version> [options]

  install     Install Relevo, or update it, from this folder. A file you changed is kept, with the new one beside it as <file>.new.
  update      Download, verify and install the latest GitHub release, or the one --version names, then run doctor
  doctor      Check the installed files, the keys and the programs Relevo runs. Exits 1 when something is wrong.
  smoke       Load each installed mod in Herdr and try the hc calls Relevo reads. Run it after Herdr updates.
  uninstall   Remove the files install wrote and you did not change. Your config.js, keys and data stay.
  glance      Manage the opt-in loopback Glance SSE feed: glance <start|stop|status> [--port <n>] [--tailscale --tailscale-user <login>]
              and its webhook alert forwarder: glance forward [--url <https://...>|stop|status]
  stats       Show prompt-cache hit ratios and stuck/rejected run causes: stats [--days <n>] [--account <key>] [--json]
  mcp         Answer an agent over MCP (stdio, read-only): mcp [--root <dir>] [--home <dir>]
  version     Print Relevo's version (also --version and -v)

  --dry-run        Say what would change and write nothing
  --root <dir>     The Herdr app folder (default: $HERDR_APP_HOME, else ~/.config/herdr-app)
  --home <dir>     mcp: the home folder for quota snapshots (default: $RELEVO_HOME, $HOME, else os.homedir())
  --source <dir>   A Relevo checkout (default: the one this script is in)
  --files-only     doctor: only the installed files, not the programs or the keys
  --json           doctor, stats: print JSON
  --redact         doctor: hide your folders, accounts and error details, to paste it in an issue
  --only <panels>  install, update: the panels to show, of spaces, agents, tabs, files, reviews (or all). Settings changes it later
  --allow-downgrade  install, update: replace a newer install with an older version
  --version <X.Y.Z>  update: that release instead of the latest
  --skip-doctor    update: do not run doctor afterwards
`;

const sha = (data) => createHash('sha256').update(data).digest('hex');
const read = (file) => { try { return fs.readFileSync(file); } catch { return null; } };
const skipped = (rel) => rel.split('/').some((part) => part.startsWith('.') || part === 'test') || /\.d\.ts$|\.new$|(^|\/)jsconfig\.json$/.test(rel);

// Node 26 before 26.15.1 and the 27 alphas before 0.4.0 can corrupt memory in JSON.parse. .nvmrc can ask for more.
const MIN_NODE = '26.15.1', MIN_NODE_27_ALPHA = '27.0.0-alpha.0.4.0';
const numbers = (version) => (version.match(/\d+/g) ?? []).map(Number);
const older = (a, b) => {
  const left = numbers(a), right = numbers(b), at = right.findIndex((n, i) => n !== (left[i] ?? 0));
  return at >= 0 && (left[at] ?? 0) < right[at];
};

// Why this Node can't run Relevo, or null. A nightly is refused: its version doesn't say whether it has the fix.
export function nodeProblem(version, source) {
  const pinned = read(path.join(source ?? '', '.nvmrc'))?.toString().trim() ?? '';
  const min = older(MIN_NODE, pinned) ? pinned : MIN_NODE;
  const [, release, pre] = /^v?(\d+\.\d+\.\d+)(?:-(alpha|rc)\.[\d.]+)?$/.exec(version) ?? [];
  // A prerelease comes before its release, so only one of a later release is new enough.
  const reached = release && (pre ? older(min, release) : !older(release, min));
  const floor = reached && pre === 'alpha' ? MIN_NODE_27_ALPHA : min;
  if (reached && !older(version, floor)) return null;
  return `Node ${version || 'of unknown version'} can't run Relevo: use Node.js ${floor} or newer, which fixes CVE-2026-143945`;
}

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    // A link to another mod's file (they can't import from each other) is installed as a copy of it.
    return entry.isDirectory() ? walk(full, base) : entry.isFile() || (entry.isSymbolicLink() && fs.realpathSync(full).startsWith(`${fs.realpathSync(path.dirname(base))}${path.sep}`)) ? [path.relative(base, full)] : [];
  });
}

// Every panel on keeps the shipped bytes; otherwise the installed layout hides the blocks of the ones turned off.
const withPanels = (data, on) => on.length === PANEL_KEYS.length ? data : Buffer.from(`${JSON.stringify(applyPanels(JSON.parse(data.toString()), on), null, 2)}\n`);
export const storedPanels = (root) => readPanels(read(path.join(root, PANELS_FILE))?.toString());

// Every file Relevo ships, by its path under the app folder. A checkout with nothing to install is an error.
export function sourceFiles(source, on = PANEL_KEYS) {
  const files = new Map();
  for (const mod of MODS) {
    const dir = path.join(source, 'mods', mod);
    if (!fs.existsSync(path.join(dir, 'mod.json'))) throw Error(`${source} is not a Relevo checkout: mods/${mod}/mod.json is missing`);
    for (const rel of walk(dir)) if (!skipped(rel)) files.set(`mods/${mod}/${rel}`, fs.readFileSync(path.join(dir, rel)));
  }
  for (const rel of LAYOUTS) {
    const data = read(path.join(source, rel));
    if (!data) throw Error(`${source} is not a Relevo checkout: ${rel} is missing`);
    files.set(rel, rel === 'layouts/relevo.json' ? withPanels(data, on) : data);
  }
  return files;
}

// No empty last resort: it would make every path relative to the current folder.
export const defaultHome = () => os.homedir() || os.userInfo().homedir;
const isFolder = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };
const RELEASE = /^\d+\.\d+\.\d+$/;
export function versionOf(source) {
  const pinned = read(path.join(source, 'VERSION'))?.toString().trim() ?? '';
  return RELEASE.test(pinned) ? pinned : /^## (\d+\.\d+\.\d+)/m.exec(read(path.join(source, 'CHANGELOG.md'))?.toString() ?? '')?.[1] ?? 'unknown';
}
const olderRelease = (a, b) => RELEASE.test(a) && RELEASE.test(b) && older(a, b);
function refuseDowngrade(manifest, version, allowed) {
  if (!allowed && olderRelease(version, manifest?.version)) throw Error(`Installed Relevo ${manifest.version} is newer than ${version}. Pass --allow-downgrade to install it anyway.`);
}

const shellQuote = (s) => (/[^\w./@-]/.test(s) ? `'${s.replaceAll("'", "'\\''")}'` : s);
const issuesHint = (mods) => `tmp=$(mktemp -d) && git clone --depth 1 https://github.com/jankeesvw/herdr-issues.git "$tmp" && cp -R "$tmp/mods/issues" ${mods}/issues && rm -rf "$tmp"`;

// Homebrew deletes the versioned folder when it upgrades node; its opt link stays.
export function stableNodePath(execPath = process.execPath) {
  const [, prefix, formula] = /^(.+)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/.exec(execPath) ?? [];
  const link = prefix && path.join(prefix, 'opt', formula, 'bin/node');
  try { return link && fs.realpathSync(link) === fs.realpathSync(execPath) ? link : execPath; } catch { return execPath; }
}

// Whether install wrote this content: the recorded one, or one from an update that did not finish.
const isOurs = (manifest, rel, hash) => hash === manifest?.files[rel] || Boolean(manifest?.pending?.[rel]?.includes(hash));
const manifestPath = (root) => path.join(root, STATE, 'installed.json');
export function readManifest(root) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath(root), 'utf8'));
    return manifest && typeof manifest.files === 'object' ? manifest : null;
  } catch { return null; }
}

// What an install would do to each file: new, same, update, adopt (there before any record, replaced with a
// backup), keep (the person's; the new one goes beside it as .new), remove (no longer shipped) or stay.
// A kept file records the version offered, so the same .new is not written again once the person dealt with it.
export function plan(source, root, on = storedPanels(root)) {
  const files = sourceFiles(source, on), manifest = readManifest(root), recorded = manifest?.files ?? {}, steps = [];
  for (const [rel, data] of files) {
    if (rel === CONFIG) { if (!fs.existsSync(path.join(root, rel))) steps.push({ rel, how: 'new', data, unrecorded: true }); continue; }
    const now = read(path.join(root, rel)), want = sha(data), was = recorded[rel];
    const how = !now ? 'new' : sha(now) === want ? 'same' : !was ? 'adopt' : isOurs(manifest, rel, sha(now)) ? 'update' : want === was ? 'stay' : 'keep';
    steps.push({ rel, how, data, hash: how === 'stay' ? was : want });
  }
  for (const [rel, was] of Object.entries(recorded)) {
    if (files.has(rel)) continue;
    const now = read(path.join(root, rel));
    if (now) steps.push({ rel, how: isOurs(manifest, rel, sha(now)) ? 'remove' : 'stay', hash: was, gone: true });
  }
  return steps;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.relevo-tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const confinedPath = (root, rel) => {
  const base = path.resolve(root), full = path.resolve(base, rel);
  if (full === base || !full.startsWith(`${base}${path.sep}`)) throw Error(`Unsafe path in install manifest: ${rel}`);
  return full;
};

// Relevo's keys the person's file lacks. A key or a command they already bound is theirs, and the example's
// launch keys only count for the accounts their config.js names. A key still on the command Relevo gave it
// before moves to the new one; with no record of that, any Relevo command on one of Relevo's keys counts.
export function missingKeys(source, root) {
  const ours = JSON.parse(fs.readFileSync(path.join(source, 'keys.json'), 'utf8'))['layout:relevo'] ?? {};
  const file = path.join(root, 'keys.json'), raw = read(file);
  let theirs = {};
  if (raw) { try { theirs = JSON.parse(raw.toString()); } catch { return { file, ours, unreadable: true, add: {}, moved: [], taken: [] }; } }
  const config = read(path.join(root, CONFIG))?.toString() ?? read(path.join(source, CONFIG))?.toString() ?? '';
  const wanted = Object.entries(ours).filter(([, command]) => {
    const account = /^relevo\.launch-(.+)$/.exec(command)?.[1];
    return !account || account === 'best' || new RegExp(`key:\\s*"${escapeRegex(account)}"`).test(config);
  });
  const shipped = readManifest(root)?.keys, section = { ...theirs['layout:relevo'] }, add = {}, moved = [], taken = [];
  for (const [combo, command] of wanted) {
    const now = section[combo];
    if (!now || now === command || !(shipped ? shipped[combo] === now : now.startsWith('relevo.'))) continue;
    section[combo] = command; moved.push(`${combo}: ${now} → ${command}`);
  }
  const bound = new Set([...Object.entries(theirs).filter(([name]) => name !== 'layout:relevo').flatMap(([, keys]) => Object.values(keys ?? {})), ...Object.values(section)]);
  for (const [combo, command] of wanted) {
    if (bound.has(command)) continue;
    if (section[combo]) taken.push(`${combo} (${command})`);
    else { section[combo] = command; add[combo] = command; }
  }
  return { file, ours, theirs, section, add, moved, taken };
}

// The newest backups stay; older ones go. Only folders named by an install's timestamp are touched.
export const KEEP_BACKUPS = 10;
export function pruneBackups(root, keep = KEEP_BACKUPS) {
  const dir = path.join(root, STATE, 'backups');
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T[\dZ-]+$/.test(e.name)).map((e) => e.name).sort(); } catch { return []; }
  const gone = names.slice(0, Math.max(0, names.length - keep));
  for (const name of gone) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  return gone;
}

// This folder's live coordinator and its command line, or null.
const processCommand = (pid) => spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';
function liveCoordinator(root, ps = processCommand) {
  let pid;
  try { pid = JSON.parse(fs.readFileSync(path.join(root, 'relevo-workflow', 'engine.lock', 'owner.json'), 'utf8')).pid; } catch { return null; }
  const command = Number.isSafeInteger(pid) && pid > 0 ? String(ps(pid)).trim() : '';
  return command.includes(path.join(root, CLI)) && command.includes(`--home ${root} serve`) ? { pid, command } : null;
}

// A coordinator that is running keeps the code it started with. An idle one is stopped, so the next run starts
// the new version; a busy one finishes its runs first and then rests on its own.
export function stopIdleCoordinator(root, { log = () => {}, kill = process.kill, ps } = {}) {
  const live = liveCoordinator(root, ps);
  let tasks = null;
  if (!live) return 'none';
  try { tasks = JSON.parse(fs.readFileSync(path.join(root, 'relevo-workflow', 'state.json'), 'utf8')).tasks; } catch { /* unreadable: leave it running */ }
  if (!Array.isArray(tasks) || needsEngine(tasks)) { log('runs   the Runs coordinator keeps the previous version until its runs are done'); return 'busy'; }
  try { kill(live.pid, 'SIGTERM'); } catch { return 'none'; }
  log('runs   stopped the idle Runs coordinator: the next run starts the new version');
  return 'stopped';
}

export function install({ source, root, dry = false, allowDowngrade = false, log = () => {}, coordinator = {}, panels, nodeVersion = process.versions.node }) {
  if (!fs.existsSync(root)) throw Error(`${root} does not exist. Open the Herdr app once, or pass --root.`);
  const problem = nodeProblem(nodeVersion, source);
  if (problem) throw Error(problem);
  const before = readManifest(root), nodeFile = path.join(root, STATE, 'node'), node = stableNodePath();
  refuseDowngrade(before, versionOf(source), allowDowngrade);
  const nodeChanged = Boolean(before) && (before.nodeVersion !== nodeVersion || read(nodeFile)?.toString().trim() !== node);
  const on = panels ?? storedPanels(root);
  if (panels) log(`panels ${PANEL_KEYS.map((k) => `${k} ${on.includes(k) ? 'on' : 'off'}`).join(', ')}`);
  if (panels && !dry) writeAtomic(path.join(root, PANELS_FILE), panelsText(on));
  const steps = plan(source, root, on), stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(root, STATE, 'backups', stamp), files = {};
  const count = {};
  if (before && !dry) {
    const pending = { ...before.pending };
    for (const step of steps) if (step.how === 'update') pending[step.rel] = [...new Set([...(pending[step.rel] ?? []), step.hash])];
    if (Object.keys(pending).length) writeAtomic(manifestPath(root), `${JSON.stringify({ ...before, pending }, null, 2)}\n`);
  }
  for (const step of steps) {
    count[step.how] = (count[step.how] ?? 0) + 1;
    const target = path.join(root, step.rel);
    if (step.how !== 'same') log(`${step.how.padEnd(6)} ${step.rel}${step.how === 'keep' ? ' (yours; the new one is beside it as .new)' : step.how === 'stay' && step.gone ? ' (no longer shipped; you changed it)' : ''}`);
    if (!dry) {
      if (step.how === 'update' || step.how === 'adopt' || step.how === 'remove') writeAtomic(path.join(backup, step.rel), fs.readFileSync(target));
      if (step.how === 'new' || step.how === 'update' || step.how === 'adopt') writeAtomic(target, step.data);
      if (step.how === 'keep') writeAtomic(`${target}.new`, step.data);
      if (step.how === 'remove') fs.rmSync(target);
      if (step.how !== 'keep' && step.how !== 'stay') fs.rmSync(`${target}.new`, { force: true });
    }
    if (!step.unrecorded && step.how !== 'remove') files[step.rel] = step.hash;
  }
  const keys = missingKeys(source, root);
  if (keys.unreadable) log(`keys   ${keys.file} is not plain JSON: add Relevo's keys from keys.json by hand`);
  for (const [combo, command] of Object.entries(keys.add)) log(`key    ${combo} → ${command}`);
  for (const move of keys.moved) log(`key    ${move}`);
  for (const taken of keys.taken) log(`key    ${taken} not added: you use that key for something else`);
  if (!dry) {
    if (Object.keys(keys.add).length || keys.moved.length) {
      // A linked keys.json stays linked: the file it points to is the one replaced.
      const real = fs.existsSync(keys.file) ? fs.realpathSync(keys.file) : keys.file;
      if (fs.existsSync(real)) writeAtomic(path.join(backup, 'keys.json'), fs.readFileSync(real));
      writeAtomic(real, `${JSON.stringify({ ...keys.theirs, 'layout:relevo': keys.section }, null, 2)}\n`);
    }
    // Where the mods look for what `brew upgrade` downloads. `relevo update` keeps it; a clone's install ends it.
    const homebrew = /^(.+)\/Cellar\/relevo\/[^/]+\/libexec$/.exec(source)?.[1] ?? (fs.existsSync(path.join(source, '.git')) ? undefined : before?.homebrew);
    writeAtomic(manifestPath(root), `${JSON.stringify({ version: versionOf(source), homebrew, installedAt: new Date().toISOString(), nodeVersion, files, keys: keys.ours }, null, 2)}\n`);
    // The Herdr app's PATH has no node from fnm or nvm: Runs start the node this install ran with.
    writeAtomic(nodeFile, `${node}\n`);
    if (nodeChanged || steps.some((step) => !['same', 'keep', 'stay'].includes(step.how) && /^mods\/relevo\/(runtime|lib)\//.test(step.rel))) stopIdleCoordinator(root, { log, ...coordinator });
  }
  if (nodeChanged) log(`node   Runs use Node ${nodeVersion}. Glance and its forwarder keep the previous one until you stop and start them`);
  if (!fs.existsSync(path.join(root, 'mods/issues'))) log(`note   mod issues is missing. To install it: ${issuesHint(shellQuote(path.join(root, 'mods')))}`);
  const summary = [...Object.entries(count).filter(([how]) => how !== 'same' && how !== 'stay').map(([how, n]) => `${n} ${how}`),
    ...(Object.keys(keys.add).length + keys.moved.length ? [`${Object.keys(keys.add).length + keys.moved.length} keys`] : []), ...(nodeChanged ? ['node'] : [])].join(', ');
  log(`${dry ? 'Would install' : 'Installed'} Relevo ${versionOf(source)} in ${root}: ${summary || 'nothing to change'}.`);
  if (!dry && fs.existsSync(backup)) log(`What it replaced is in ${backup}`);
  if (!dry) pruneBackups(root);
  return { steps, keys, count };
}

// install-release.sh is the one place that downloads and verifies a release.
export function update({ root, version, dry = false, skipDoctor = false, panels, allowDowngrade = false, env = process.env, log = () => {} }) {
  if (version) refuseDowngrade(readManifest(root), version.replace(/^v/, ''), allowDowngrade);
  const args = ['install', '--root', root, ...(version ? ['--version', version] : []), ...(panels ? ['--only', panels.join(',')] : []),
    ...(dry ? ['--dry-run'] : []), ...(skipDoctor ? ['--skip-doctor'] : []), ...(allowDowngrade ? ['--allow-downgrade'] : [])];
  const result = spawnSync('sh', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'install-release.sh'), ...args],
    { env: { ...env, PATH: [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter) }, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status === 0 && fileURLToPath(import.meta.url).includes('/Cellar/relevo/')) log('tip    To update the relevo command too: brew upgrade johnny4young/tap/relevo');
  return result.status ?? 1;
}

export function uninstall({ root, dry = false, log = () => {} }) {
  const manifest = readManifest(root);
  if (!manifest) throw Error(`No install record in ${root}: nothing to remove`);
  let removed = 0, kept = 0;
  for (const rel of Object.keys(manifest.files)) {
    const target = confinedPath(root, rel), now = read(target);
    if (!now) continue;
    if (!isOurs(manifest, rel, sha(now))) { kept++; log(`kept   ${rel} (you changed it)`); continue; }
    removed++;
    if (!dry) { fs.rmSync(target); fs.rmSync(`${target}.new`, { force: true }); }
  }
  if (!dry) {
    fs.rmSync(manifestPath(root));
    // Folders it emptied go; one that still holds config.js, icons or a kept file stays.
    for (const mod of MODS) for (const dir of walkDirs(path.join(root, 'mods', mod))) { try { fs.rmdirSync(dir); } catch { /* not empty */ } }
  }
  log(`${dry ? 'Would remove' : 'Removed'} ${removed} files from ${root}${kept ? `; kept ${kept}` : ''}. Your config.js, keys and Relevo's data stay.`);
  return { removed, kept };
}

function walkDirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return [...fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => walkDirs(path.join(dir, entry.name))), dir];
}

const readSmoke = (root) => { try { return JSON.parse(fs.readFileSync(path.join(root, SMOKE_FILE), 'utf8')); } catch { return null; } };
const currentVersions = (env) => ({ app: versionOut('herdr-app', env), core: versionOut('hc', env) });

// Records the result whatever it is, so the mod does not run it again for the same Herdr.
export async function smokeTest({ root, env = process.env, log = () => {}, run }) {
  run ??= async (command, args) => {
    const r = spawnSync(command, args, { env, encoding: 'utf8', timeout: 120000 });
    if (r.error) throw r.error;
    return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const modsDir = path.join(root, 'mods');
  const installed = MODS.filter((mod) => fs.existsSync(path.join(modsDir, mod, 'mod.json')));
  const result = await smoke({ run, modsDir, installed });
  for (const r of result.results) log(`${r.level === 'fail' ? 'FAIL' : r.level.padEnd(4)}  ${r.text}`);
  if (result.app && result.core) writeAtomic(path.join(root, SMOKE_FILE), `${JSON.stringify(smokeRecord(result), null, 2)}\n`);
  log(result.failed ? `Smoke failed: ${result.failed} ${result.failed === 1 ? 'problem' : 'problems'}.` : 'Smoke passed.');
  return result;
}

export function doctor({ source, root, filesOnly = false, json = false, redact = false, env = process.env, log = () => {}, nodeVersion = process.versions.node, platform = process.platform, arch = process.arch, ps }) {
  const checks = [], add = (level, text) => { checks.push({ level, text }); if (!json) log(`${level === 'fail' ? 'FAIL' : level.padEnd(4)}  ${text}`); };
  const ok = (text) => add('ok', text), warn = (text) => add('warn', text), fail = (text) => add('fail', text);
  const show = names({ root, source, home: env.HOME ?? os.homedir(), redact, env });
  const manifest = readManifest(root), current = source && fs.existsSync(path.join(source, 'CHANGELOG.md')) ? versionOf(source) : null;
  const missing = [], changed = [], pending = [], links = { installed: [], checkout: [] };
  // The hook lists the accounts in config.js's order, so asking it first gives them the same numbers every time.
  const hook = filesOnly ? null : hookCheck(root, env, show), herdr = filesOnly ? null : currentVersions(env);
  const signedIn = filesOnly || (!manifest && !json) ? null : ghSignedIn(env);
  const nvmrc = read(path.join(source ?? '', '.nvmrc'))?.toString().trim() || null;
  const problemOf = (version) => [version, nvmrc].filter(Boolean).reduce((text, raw) => text && text.replace(raw, () => show.version(raw)), nodeProblem(version, source));
  let runs = null, smokeState = null;
  const done = () => {
    const failed = checks.filter((check) => check.level === 'fail').length;
    if (json) log(JSON.stringify({
      schemaVersion: 1, ok: !failed, redacted: redact, platform: `${platform} ${arch}`,
      relevo: { installed: manifest?.version ?? null, checkout: current, root: show.root, source: source ? show.source : null },
      herdr: herdr && { app: show.version(herdr.app), hc: show.version(herdr.core), smoke: smokeState },
      node: { version: show.version(nodeVersion), nvmrc: show.version(nvmrc), problem: problemOf(nodeVersion), runs },
      ...(filesOnly ? { git: null, gitLfs: null, gh: null, agents: null } : programs(env, show, signedIn)),
      claudeHook: hook,
      files: { total: Object.keys(manifest?.files ?? {}).length, missing: missing.map(show.file), changed: changed.map(show.file), pending: pending.map(show.file), brokenLinks: links },
      mods: Object.fromEntries([...MODS, ...COMMUNITY].map((mod) => [mod, fs.existsSync(path.join(root, 'mods', mod, 'mod.json'))])),
      quotaPolling: quotaPolling(read(path.join(root, CONFIG))?.toString()),
      checks,
    }, null, 2));
    return { failed };
  };
  if (!manifest) { fail(`Relevo is not installed in ${show.root} (no install record). Run install.`); return done(); }
  const newerInstalled = Boolean(current) && olderRelease(current, manifest.version);
  // install refuses to replace a newer Relevo, so it can't repair one.
  const fix = newerInstalled ? 'update' : 'install';
  for (const rel of Object.keys(manifest.files)) {
    const now = read(path.join(root, rel));
    if (!now) missing.push(rel); else if (!isOurs(manifest, rel, sha(now))) changed.push(rel);
    if (fs.existsSync(path.join(root, `${rel}.new`))) pending.push(rel);
  }
  const total = Object.keys(manifest.files).length;
  if (!total) fail(`The install record lists no files. Run ${fix}.`);
  for (const rel of missing) fail(`missing: ${show.file(rel)}. Run ${fix}.`);
  for (const rel of changed) warn(`changed since install (kept as yours): ${show.file(rel)}`);
  for (const rel of pending) warn(`${show.file(rel)}.new waits: merge it into your file, then delete it`);
  if (total && !missing.length) ok(`${total} files of Relevo ${manifest.version}${changed.length ? `, ${changed.length} changed by you` : ''}`);
  if (fs.existsSync(path.join(root, CONFIG))) ok('config.js is there'); else fail(`${CONFIG} is missing. Run ${fix}.`);
  const node = read(path.join(root, STATE, 'node'))?.toString().trim();
  if (!node) fail(`Relevo does not know which node runs its Runs. Run ${fix}.`);
  else {
    try {
      fs.accessSync(node, fs.constants.X_OK);
      const version = filesOnly ? null : (spawnSync(node, ['-v'], { env, encoding: 'utf8', timeout: 5000 }).stdout ?? '').trim();
      const problem = filesOnly ? null : problemOf(version);
      runs = { path: show.node(node), version: show.version(version) || null, problem };
      if (problem) fail(`Runs use ${show.node(node)}. ${problem}, then run ${fix}`);
      else if (version && older(version, nodeVersion)) warn(`Runs use ${show.node(node)} (${show.version(version)}), older than this shell's Node ${show.version(nodeVersion)}: run ${fix} to update`);
      else ok(`Runs use ${show.node(node)}${version ? ` (${show.version(version)})` : ''}`);
    } catch {
      runs = { path: show.node(node), version: null, problem: 'gone' };
      fail(`Runs use ${show.node(node)}, which is gone. Run ${fix} again.`);
    }
    const live = filesOnly ? null : liveCoordinator(root, ps);
    // The coordinator starts with process.execPath, which is what a link to node leads to.
    const nodes = [node, fs.existsSync(node) ? fs.realpathSync(node) : node];
    if (live && !nodes.some((file) => live.command.startsWith(`${file} ${path.join(root, CLI)} `))) warn('the Runs coordinator still uses another Node: it exits when its runs are done');
  }
  links.installed = brokenLinks(root).filter((rel) => !missing.includes(rel) && !skipped(rel)).map(show.file);
  links.checkout = source ? brokenLinks(source).map(show.file) : [];
  for (const rel of links.installed) warn(`broken link: ${rel}`);
  for (const rel of links.checkout) fail(`broken link in this checkout: ${rel}. Restore it with git, then run install`);
  if (manifest.pending) fail(`The last update did not finish. Run ${fix}.`);
  if (newerInstalled) warn(`installed ${manifest.version} is newer than this source (${current})`);
  else if (current && current !== manifest.version) warn(`installed ${manifest.version}, this checkout is ${current}: run install to update`);
  // The same version can still lag: merged work lands before a release.
  const behind = current && !newerInstalled && !links.checkout.length ? plan(source, root).filter((step) => ["new", "update", "adopt", "remove"].includes(step.how) && !step.unrecorded).length : 0;
  if (behind) warn(`the install is behind this checkout: ${behind} ${behind === 1 ? "file differs" : "files differ"}. Run install to update`);
  if (filesOnly) return done();

  for (const mod of COMMUNITY) if (fs.existsSync(path.join(root, 'mods', mod))) ok(`mod ${mod}`); else fail(`mod ${mod} is missing. To install it: ${issuesHint(redact ? `${show.root}/mods` : shellQuote(path.join(root, 'mods')))}`);
  const record = readSmoke(root);
  smokeState = smokeDue(record, herdr) ? 'due' : record ? (record.passed ? 'passed' : 'failed') : null;
  if (smokeDue(record, herdr)) warn(`herdr-app ${show.version(herdr.app)} / hc ${show.version(herdr.core)} not smoke-tested yet: run smoke`);
  else if (record && !record.passed) fail(`smoke failed on herdr-app ${show.version(record.app)} / hc ${show.version(record.core)}: ${record.failures[0] ? show.smoke(record.failures[0]) : 'see smoke'}`);
  else if (record) ok(`smoke passed on herdr-app ${show.version(record.app)} / hc ${show.version(record.core)}`);
  if (fs.existsSync(path.join(root, 'mods/space-folders'))) warn(`the space-folders mod is no longer needed: Spaces keeps the same folders. Remove ${path.join(show.root, 'mods/space-folders')}`);
  if (source && !newerInstalled) {
    const keys = missingKeys(source, root);
    if (keys.unreadable) warn('keys.json is not plain JSON: check Relevo\'s keys by hand');
    else if (Object.keys(keys.add).length + keys.moved.length) warn(`${Object.keys(keys.add).length + keys.moved.length} of Relevo's keys are not in keys.json (${[...Object.values(keys.add), ...keys.moved].map(show.keys).join(', ')}): run install`);
    else ok('keys');
  }
  for (const name of ['git', 'gh', 'hc', 'jq']) if (onPath(name, env)) ok(name); else fail(`${name} is not on PATH`);
  if (!onPath('claude', env) && !onPath('codex', env)) fail('neither claude nor codex is on PATH'); else ok(['claude', 'codex'].filter((name) => onPath(name, env)).join(' and '));
  const codexOn = onPath('codex', env) && !/^\s*export const USE_CODEX\s*=\s*false\b/m.test(read(path.join(root, CONFIG))?.toString() ?? '');
  // Under Rosetta an Apple silicon Mac reports x64 too.
  if (codexOn && platform === 'darwin' && arch === 'x64') warn('OpenAI ends Codex CLI support on Intel Macs on 2027-01-15. On an Apple silicon Mac, install the native Node and Codex');
  // Herdr writes the API it offers next to its mods.
  const nativeAlerts = /\bfunction systemNotify\b/.test(read(path.join(root, 'herdr.d.ts'))?.toString() ?? '');
  const usesNotifier = /^\s*export const ALERTS_VIA\s*=\s*(["'])terminal-notifier\1/m.test(read(path.join(root, CONFIG))?.toString() ?? '');
  if (platform === 'darwin' && (!nativeAlerts || usesNotifier) && !onPath('terminal-notifier', env)) {
    warn('terminal-notifier is not installed: a click on an alert will not land on the agent');
  }
  const problem = problemOf(nodeVersion);
  if (problem) fail(problem); else ok(`node ${show.version(nodeVersion)}`);
  if (signedIn === false) warn('gh is not signed in: run gh auth login');
  if (hook?.ok) ok('hook installed in every account');
  else if (hook) {
    const file = path.join(show.root, 'mods/relevo/hooks/relevo-labels.sh');
    const q = redact ? file : shellQuote(file);
    warn(`the optional hook is not installed in every account (account chips, resumed handoffs, whole permission cards): ${hook.accounts.map((a) => `${a.account} (${a.folder}): ${a.state}`).join('; ')}. To set it up: bash ${q} --install (see hooks/HOOK.md)`);
  }
  return done();
}

export function stats({ root, days = 7, account = null, json = false, env = process.env, now = new Date(), log = () => {} }) {
  const home = env.HOME || defaultHome();
  const reportFile = env.RELEVO_USAGE_REPORT || path.join(home, '.local/state/relevo/usage/report.json');
  const stateFile = path.join(root, 'relevo-workflow', 'state.json');
  const readJson = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const report = readJson(reportFile);
  const state = readJson(stateFile);
  const usage = report ? summarizeUsage(report, days, account, now) : null;
  const stuck = state ? summarizeStuck(state, { days, now }) : null;
  const payload = { days, account, usage, stuck };
  log(json ? JSON.stringify(payload, null, 2) : formatStats(payload));
  return payload;
}

export function main(argv, { log = console.log, errorLog = console.error, env = process.env } = {}) {
  const [command, ...rest] = argv, options = { source: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    root: env.HERDR_APP_HOME };
  if (command === 'glance') {
    return import('../mods/relevo/runtime/glance-server.mjs')
      .then(({ runGlanceCli }) => runGlanceCli(rest, { log, env }))
      .catch((error) => { log(`relevo: ${error.message}`); return 1; });
  }
  if (command === 'mcp') {
    let mcpRoot, mcpHome;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--root' || rest[i] === '--home') {
        const flag = rest[i], dir = rest[++i];
        // A wrong folder would answer empty, as if there were no quotas or runs.
        if (!dir || !isFolder(dir)) { errorLog(`relevo: ${flag} needs an existing folder${dir ? `, not ${dir}` : ''}`); return 2; }
        if (flag === '--root') mcpRoot = path.resolve(dir);
        else mcpHome = path.resolve(dir);
      } else {
        errorLog(`Unknown option: ${rest[i]}\n\n${HELP}`);
        return 2;
      }
    }
    return import('./relevo-mcp.mjs')
      .then(({ runMcpServer }) => runMcpServer({ env, home: mcpHome, appHome: mcpRoot }))
      .catch((error) => { errorLog(`relevo: ${error.message}`); return 1; });
  }
  const updating = command === 'update';
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--dry-run') options.dry = true;
    else if (rest[i] === '--files-only') options.filesOnly = true;
    else if (rest[i] === '--json') options.json = true;
    else if (rest[i] === '--redact' && command === 'doctor') options.redact = true;
    else if (rest[i] === '--allow-downgrade' && (updating || command === 'install')) options.allowDowngrade = true;
    else if (rest[i] === '--skip-doctor' && updating) options.skipDoctor = true;
    else if (rest[i] === '--version' && updating && rest[i + 1]) options.version = rest[++i];
    else if (rest[i] === '--days' && rest[i + 1]) {
      const n = Number(rest[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 365) { log(`relevo: --days must be an integer between 1 and 365 (got ${rest[i]})`); return 2; }
      options.days = n;
    } else if (rest[i] === '--account' && rest[i + 1]) options.account = rest[++i];
    else if (rest[i] === '--only' && rest[i + 1]) { try { options.panels = parsePanels(rest[++i]); } catch (error) { log(`relevo: ${error.message}`); return 2; } }
    else if ((rest[i] === '--root' || rest[i] === '--source') && rest[i + 1]) options[rest[i].slice(2)] = path.resolve(rest[++i]);
    else { log(`Unknown option: ${rest[i]}\n\n${HELP}`); return 2; }
  }
  if (['version', '--version', '-v'].includes(command)) { log(versionOf(options.source)); return 0; }
  try {
    // Looked up late: it can throw, and --root makes it needless.
    options.root ||= path.join(env.HOME || defaultHome(), '.config/herdr-app');
    if (command === 'install') install({ ...options, log });
    else if (updating) return update({ ...options, env, log });
    else if (command === 'uninstall') uninstall({ ...options, log });
    else if (command === 'doctor') return doctor({ ...options, env, log }).failed ? 1 : 0;
    else if (command === 'smoke') return smokeTest({ root: options.root, env, log }).then((r) => (r.failed ? 1 : 0), (error) => { log(`relevo: ${error.message}`); return 1; });
    else if (command === 'stats') { stats({ ...options, env, log }); return 0; }
    else { log(HELP); return command === 'help' || command === '--help' || command === '-h' ? 0 : 2; }
    return 0;
  } catch (error) {
    // The message can hold any path, so a redacted one keeps only the code.
    const text = options.redact ? `doctor could not finish${error.code ? ` (${error.code})` : ''}. Without --redact it says why` : error.message;
    log(command === 'doctor' && options.json ? JSON.stringify({ schemaVersion: 1, ok: false, redacted: Boolean(options.redact), checks: [{ level: 'fail', text }] }, null, 2) : `relevo: ${text}`);
    return 1;
  }
}

// Real paths, so a checkout reached through a symlink still runs.
const runDirectly = () => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (runDirectly()) Promise.resolve(main(process.argv.slice(2))).then((code) => { process.exitCode = code; });
