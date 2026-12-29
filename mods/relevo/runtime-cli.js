import { appHome, exec, home, readTextFile, writeTextFile } from "herdr";
import { newOutcomeId } from "./lib/handoff.js";
import { PROMPTS } from "./lib/launch.js";

// The Herdr app's PATH lacks what a login shell adds (fnm, nvm, Homebrew); the installer records the node it ran with.
// Read each time: an install can change it while the app is open.
let found = null;
export async function nodeBin() {
  const path = String(await readTextFile(`${appHome()}/relevo-install/node`).catch(() => null) ?? "").trim();
  if (path.startsWith("/")) found = path;
  return found ?? "node";
}

// The run state, read whole: readTextFile stops at 1 MiB, which a queue of finished tasks passes. `rev` is state.rev's
// text: with it there is a state, so a read that failed or came back empty goes through cat. null: no state yet. Throws
// when there is one that can't be read: "no runs" would let a worktree in use be removed.
export async function readRunState(rev) {
  const path = `${appHome()}/relevo-workflow/state.json`;
  const small = await readTextFile(path).catch(() => undefined);
  if (typeof small === "string" || (small === null && rev == null)) return small;
  const r = await exec("cat", [path]).catch(() => null);
  if (r?.code === 0 && r.stdout) return r.stdout;
  if (small === null) return null;
  throw Error("The runs could not be read");
}

// Runs one command of the run coordinator (runtime/cli.mjs) and returns exec's result.
const commandArgs = (payload) => [`${appHome()}/mods/relevo/runtime/cli.mjs`, "--home", appHome(), "command", JSON.stringify(payload)];
// Starts before it returns, for a write that a closing view must not stop: finding node first would let it.
export const startRuntimeCommand = (payload, opts = undefined) => exec(found ?? "node", commandArgs(payload), opts);
export async function runtimeCommand(payload, opts = undefined) {
  return exec(await nodeBin(), commandArgs(payload), opts);
}

// The results nobody told yet, the one named or all; each comes once, however many copies ask (runtime/handoff.mjs).
export async function takeOutcomes(id = null) {
  const r = await runtimeCommand({ action: "handoff-outcomes", id }).catch(() => null);
  try { return r?.code === 0 ? JSON.parse(r.stdout).result : []; } catch { return []; }
}

// Called as the field for a message opens, so that sending it waits for nothing.
// The message's file is made here, empty and private: Herdr keeps the mode of a file it replaces.
let ready = null;
const READY_MS = 3600000;
export async function readyToSend() {
  const dir = `${home()}/${PROMPTS}`, now = Date.now();
  if (ready?.dir === dir && now - ready.at < READY_MS) return ready;
  const id = newOutcomeId();
  const [node, made] = await Promise.all([nodeBin(), exec("sh", ["-c", 'umask 077; mkdir -p "$1" && chmod 700 "$1" && : > "$1/$2.json"', "sh", dir, id])]);
  if (made.code !== 0) throw Error("The message could not be saved");
  return ready = { dir, node, id, at: now };
}

// Sends a message to an agent from a process of its own, and returns how it ended: `error` when it failed, `told` when
// another copy already said so. The message goes in a file, since any program can read a process's arguments.
export async function runtimeSend(payload, text, opts = undefined) {
  let made;
  try { made = await readyToSend(); } catch (e) { return { name: payload.name, error: String(e?.message ?? e) }; }
  const { node, dir, id } = made;
  ready = null;
  // The process starts first, with no await before the write: a view that closes can't come between them.
  const sending = exec(node, commandArgs({ ...payload, id }), opts);
  writeTextFile(`${dir}/${id}.json`, JSON.stringify(text), "").catch(() => null); // the process tells that it never came
  return outcomeOf(sending, id, payload.name);
}

// The same with no message to pass. It starts at once; the function it returns waits for how it ended, and leaves that to
// the copy that listens when the view `closed`.
export function startPull(payload, opts = undefined) {
  const id = newOutcomeId(), opening = startRuntimeCommand({ ...payload, pull: true, id }, opts);
  return async (closed) => {
    await opening.catch(() => null);
    return closed() ? null : outcomeOf(opening, id, payload.name);
  };
}

async function outcomeOf(sending, id, name) {
  const r = await sending.catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
  let out = {};
  try { out = JSON.parse(r.stdout || "{}"); } catch { /* told below */ }
  const [kept] = await takeOutcomes(id), result = kept ?? out.result;
  if (result) return { ...result, told: !kept };
  return { name, error: String(out.error || r.stderr || "Relevo did not answer").trim().split("\n")[0].slice(0, 160) };
}
