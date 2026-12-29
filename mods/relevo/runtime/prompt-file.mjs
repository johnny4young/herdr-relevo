// A message for an agent on its way from a panel, sent by this process whatever happens to the panel. It comes in a
// private file, not in this process's arguments, and stays there until it was sent.
import fs from 'node:fs';
import path from 'node:path';
import { OUTCOME_COMMAND, outcomeId, outcomesFolder } from '../lib/handoff.js';
import { PROMPTS } from '../lib/launch.js';
import { selfProcessIdentity } from './process.mjs';
import { atomic, privateDir } from './store.mjs';

const KEPT_MS = 24 * 3600000, WAIT_MS = 5000, STEP_MS = 50;

// One that was not sent can be copied from its notice for a day.
export function sweepPrompts(userHome, now = Date.now()) {
  const dir = path.join(userHome, PROMPTS);
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    try { if (now - fs.lstatSync(old).mtimeMs > KEPT_MS) fs.rmSync(old, { force: true }); } catch { /* already gone */ }
  }
}

// The panel writes the file as this process starts, so it may not be there yet, or not whole: it is JSON to tell.
async function takePrompt(userHome, id, host, waitMs) {
  const file = path.join(userHome, PROMPTS, `${id}.json`), saved = path.join(userHome, PROMPTS, `${id}.txt`);
  for (let waited = 0; ; waited += STEP_MS) {
    let text = null;
    try { if (fs.lstatSync(file).isFile()) text = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* not yet */ }
    if (typeof text === 'string') {
      if (!text.trim()) throw Error('The message is empty');
      fs.writeFileSync(saved, text.trim(), { flag: 'wx', mode: 0o600 });
      fs.rmSync(file, { force: true });
      return { text: text.trim(), done: () => fs.rmSync(saved, { force: true }) };
    }
    if (waited >= waitMs) throw Error('The message could not be saved');
    await host.sleep(STEP_MS);
  }
}

// How it ended is saved, as a handoff's is, for the panel or for the copy that listens. Until then the file says it
// stopped midway, which is what a killed process leaves. A `pull` opens a copy with no message to keep.
export async function sendPrompt(work, { home, userHome, payload, host, waitMs = WAIT_MS }) {
  const id = outcomeId(payload.id ?? '');
  if (!id) throw Error('Unknown message');
  const pull = payload.pull === true;
  const file = path.join(privateDir(outcomesFolder(home)), `${id}.json`), result = { id, kind: pull ? 'pull' : 'send', name: String(payload.name || 'the agent').slice(0, 120), ...(payload.session ? { session: payload.session } : {}) };
  atomic(file, { ...result, error: 'It stopped midway', unconfirmed: true, kept: !pull, pid: process.pid, started: selfProcessIdentity()?.started });
  let prompt = null;
  try {
    sweepPrompts(userHome);
    if (!pull) prompt = await takePrompt(userHome, id, host, waitMs);
    const out = await work({ payload, host, prompt: prompt?.text ?? null });
    // Its tab may never take the message, so that stays to copy.
    if (out?.blocked || out?.unconfirmed) Object.assign(result, { blocked: out.blocked, unconfirmed: out.unconfirmed, tab: out.tab, kept: !pull });
    else { result.tab = out?.tab; prompt?.done(); }
  } catch (error) { Object.assign(result, { error: String(error?.message ?? error).slice(0, 160), kept: Boolean(prompt), ...(error?.unconfirmed ? { unconfirmed: true } : {}) }); }
  atomic(file, { ...result, at: Date.now() });
  await host.app(`${OUTCOME_COMMAND}${id}`).catch(() => null); // else read when a panel next opens
  return result;
}
