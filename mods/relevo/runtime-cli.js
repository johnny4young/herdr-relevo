import { appHome, exec, home, readTextFile, writeTextFile } from "herdr";
import { PROMPTS } from "./lib/launch.js";

// The Herdr app's PATH lacks what a login shell adds (fnm, nvm, Homebrew); the installer records the node it ran with.
let found = null;
export async function nodeBin() {
  if (found) return found;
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
export async function runtimeCommand(payload, opts = undefined) {
  return exec(await nodeBin(), [`${appHome()}/mods/relevo/runtime/cli.mjs`, "--home", appHome(), "command", JSON.stringify(payload)], opts);
}

// The same with a message for an agent, which goes in a private file the runtime deletes as it reads it. Returns its
// result, or throws with what to tell the person.
export async function runtimeSend(payload, text, opts = undefined) {
  const dir = `${home()}/${PROMPTS}`, promptFile = `${dir}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const made = await exec("sh", ["-c", 'umask 077; mkdir -p "$1" && chmod 700 "$1" && : > "$2"', "sh", dir, promptFile]);
  if (made.code !== 0) throw Error("The message could not be saved");
  await writeTextFile(promptFile, text);
  await exec("chmod", ["600", promptFile]);
  const r = await runtimeCommand({ ...payload, promptFile }, opts);
  let out = {};
  try { out = JSON.parse(r.stdout || "{}"); } catch { /* told below */ }
  if (r.code !== 0 || !out.result) throw Error(String(out.error || r.stderr || "Relevo did not answer").trim().split("\n")[0].slice(0, 160));
  return out.result;
}
