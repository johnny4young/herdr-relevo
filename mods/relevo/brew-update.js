// Finishes `brew upgrade`: installs the version Homebrew left, once nothing in Relevo would be lost to the reload.
import { appHome, checking, exec, notify, readTextFile, writeTextFile } from "herdr";
import { INSTALL_SCRIPT, RECORD_FILE, parseRecord, pendingUpdate, toldRecord } from "./lib/brew-update.js";
import { needsEngine } from "./lib/engine.js";
import { inUse } from "./lib/in-use.js";
import { TRAINS_FILE, stalled } from "./lib/land-train.js";
import { readRunState } from "./runtime-cli.js";

const read = (path) => readTextFile(path).catch(() => null);
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const recordPath = () => `${appHome()}/${RECORD_FILE}`;

// `homebrew`: whether Homebrew installed Relevo here; a clone's install is updated with git.
export async function brewUpdate() {
  const manifest = parse(await read(`${appHome()}/relevo-install/installed.json`)), homebrew = manifest?.homebrew;
  if (!homebrew) return { homebrew: false, pending: null };
  const [version, record] = await Promise.all([read(`${homebrew}/opt/relevo/libexec/VERSION`), read(recordPath())]);
  return { homebrew: true, pending: pendingUpdate({ manifest, version: version?.trim(), record: parseRecord(record) }) };
}

async function runActive() {
  const rev = await read(`${appHome()}/relevo-workflow/state.rev`), raw = await readRunState(rev);
  const doc = raw ? JSON.parse(raw) : null;
  return Boolean(doc?.engine?.enabled && needsEngine(doc.tasks));
}

async function trainActive() {
  const raw = await readTextFile(`${appHome()}/${TRAINS_FILE}`);
  if (raw == null) return false;
  const trains = JSON.parse(raw);
  if (!trains || typeof trains !== "object" || Array.isArray(trains)) throw Error("Invalid Land Train state");
  return Object.values(trains).some((t) => t?.status === "running" && !stalled(t));
}

// What an install now would interrupt, or null. What can't be read counts as in use.
export async function updateWaitsFor({ dialogs = true } = {}) {
  try {
    if (await runActive()) return "a run to finish";
    if (await trainActive()) return "a Land Train to finish";
    if (dialogs) {
      const r = await exec("herdr-app", ["status"], { timeout: 10000 });
      // Each is named by its mod; a notice or another mod's dialog does not reload.
      if (r.code !== 0 || JSON.parse(r.stdout).overlays.some((mod) => /^relevo(-|$)/.test(mod))) return "open dialogs to close";
    }
  } catch { return "Relevo's state to be readable"; }
  return inUse() ? "unsaved text or an action under way" : null;
}

export async function installBrewUpdate({ bin, version }) {
  await exec("sh", ["-c", INSTALL_SCRIPT, "sh", bin, appHome(), version]).catch(() => null);
  await tellUpdate();
}

// Whichever copy marks the record first tells it: the one that installed is usually gone by then.
export async function tellUpdate() {
  const text = await read(recordPath()), record = parseRecord(text);
  if (!record || record.told) return;
  try { await writeTextFile(recordPath(), toldRecord(text), text); } catch { return; }
  if (record.ok) notify({ level: "success", title: `Relevo updated to ${record.version}`, ...(record.kept ? { body: `You changed ${record.kept} of its files: yours stay, with the new one beside each as .new`, timeout: 30000 } : {}) });
  else notify({ level: "error", title: `Relevo ${record.version} could not be installed`, body: record.error, timeout: 30000, action: { name: "relevo.settings" } });
}

// One try for each version: after a failure, Settings offers Retry.
export async function updateFromBrew() {
  if (checking()) return;
  await tellUpdate();
  const { pending } = await brewUpdate();
  if (!pending || pending.tried || await updateWaitsFor()) return;
  await installBrewUpdate(pending);
}
