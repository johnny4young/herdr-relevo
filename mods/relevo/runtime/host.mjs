// Herdr from a process of its own, which goes on when the panel that started it closes: hc and herdr-app, not the mod API.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { run, runCheck } from './process.mjs';
import { privateDir, stateDir } from './store.mjs';
import { statusOf } from './validation.mjs';
import { spaceFor } from '../lib/launch.js';
import { machineOf } from '../lib/machines.js';

const OUTPUT_LIMIT = 8 * 1024 * 1024;
const LAUNCH_KEPT_MS = 10 * 60000;
const quote = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;

export function processHost({ appHome, home = os.homedir(), runCommand = run, runProbe = runCheck, sleepImpl = sleep }) {
  // herdr-app finds the window by its home; both CLIs can be missing from the PATH the app was started with.
  const env = { ...process.env, HERDR_APP_HOME: appHome, PATH: [process.env.PATH, `${home}/.local/bin`].filter(Boolean).join(path.delimiter) };
  const exec = (cmd, args = [], { cwd, timeout = 30000 } = {}) => runCommand([cmd, ...args], { cwd, timeout, limit: OUTPUT_LIMIT, env });
  // A probe starts what the person's shell files start, which can outlive it: its whole group ends at the limit.
  const probe = async (cmd, args = [], { cwd, timeout = 30000 } = {}) => {
    const r = await runProbe([cmd, ...args], { cwd, timeout, maxOutput: OUTPUT_LIMIT, env });
    if (r.code === 'timeout') throw Error(`${path.basename(cmd)} did not answer in ${Math.round(timeout / 1000)} s`);
    return r;
  };
  const json = async (cmd, args) => {
    const r = await exec(cmd, args).catch(() => null);
    try { return r?.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
  };
  const app = async (name, args = null) => {
    const r = await exec('herdr-app', ['do', name, ...(args ? [JSON.stringify(args)] : [])]);
    let out = {};
    try { out = JSON.parse(r.stdout || '{}'); } catch { /* told below */ }
    if (r.code !== 0 || out.error) throw Error(String(out.error || r.stderr || 'Herdr did not answer').trim().slice(0, 300));
    return out;
  };
  const record = async (address) => {
    const found = await json('hc', ['get', address, '--json']);
    return found && { ...found, status: statusOf(found) ?? null };
  };

  // A launch file stays while a live terminal has it in its command, since Restart runs it again; one hc can't read may.
  const launches = path.join(stateDir(appHome), 'launch');
  async function sweepLaunches() {
    try {
      const old = fs.readdirSync(launches).filter((name) => Date.now() - fs.lstatSync(path.join(launches, name)).mtimeMs > LAUNCH_KEPT_MS);
      const live = old.length ? (await json('hc', ['ls', '--json']))?.terminals : null;
      if (!live) return;
      const used = [];
      for (const { address } of live) if (!machineOf(address)) used.push(...(await record(address)).argv);
      for (const name of old) if (!used.some((word) => word.endsWith(name))) fs.rmSync(path.join(launches, name), { force: true });
    } catch { /* the next sweep */ }
  }

  // The command goes through a private file, so no process shows an agent's prompt or launcher on the way to its tab.
  async function launchFile(argv) {
    await sweepLaunches();
    const file = path.join(privateDir(launches), `${randomUUID()}.sh`);
    fs.writeFileSync(file, `exec ${argv.map(quote).join(' ')}\n`, { flag: 'wx', mode: 0o600 });
    return file;
  }

  return {
    exec, probe, app, record, sweepLaunches,
    appHome: () => appHome,
    home: () => home,
    nodeBin: async () => process.execPath,
    sleep: (ms) => sleepImpl(ms),
    tabOf: () => null,
    look: async (address) => {
      const terminal = await record(address);
      return { terminals: terminal ? [terminal] : [], agents: terminal?.status ? [terminal] : [] };
    },
    read: async (address, lines) => {
      const r = await exec('hc', ['read', address, '--lines', String(lines)]).catch(() => null);
      return r?.code === 0 ? r.stdout : '';
    },
    keys: (address, keys) => exec('hc', ['keys', address, ...keys]).catch(() => null),
    labelled: async (label) => (await json('hc', ['ls', '--label', label, '--json']))?.terminals ?? [],

    canOpenIn: async (space) => Boolean((await json('herdr-app', ['ls']))?.spaces?.some((s) => s.id === space)),

    // `space`: the one it goes in; else the folder's, the repo's or a new one. Returns the terminal it made.
    async openTab({ name, folder, tab, argv, space = null }) {
      const spaces = (await json('herdr-app', ['ls']))?.spaces ?? [], id = space ?? spaceFor(spaces, { name, folder })?.id;
      // Another machine can't read this one's files: its tab gets the command itself.
      const kept = spaces.find((s) => s.id === id)?.machine || machineOf(id) ? null : await launchFile(argv), start = kept ? ['sh', '-c', '. "$1"', 'sh', kept] : argv;
      try {
        const made = id ? await app('tab.new', { space: id, name: tab, folder, argv: start })
          : await app('space.new', { name, folder, tab, argv: start, machine: '' });
        if (typeof made.terminal !== 'string') throw Error(`Herdr did not open ${tab}`);
        return made.terminal;
      } catch (error) { if (kept) fs.rmSync(kept, { force: true }); throw error; }
    },

    async closePane(address) {
      const spaces = (await json('herdr-app', ['ls']))?.spaces ?? [];
      const pane = spaces.flatMap((s) => s.tabs ?? []).flatMap((t) => t.terminals ?? []).find((t) => t.terminal === address)?.pane;
      if (pane) await app('pane.close', { pane });
      return Boolean(pane);
    },
  };
}

// Ends `work` at its limit. `over()` is true from then on: what is still running must not change anything more.
export async function withLimit(ms, why, work, timers = globalThis) {
  let timer, over = false;
  const limit = new Promise((_resolve, reject) => { timer = timers.setTimeout(() => { over = true; reject(Error(why)); }, ms); });
  try { return await Promise.race([work(() => over), limit]); }
  finally { timers.clearTimeout(timer); }
}
