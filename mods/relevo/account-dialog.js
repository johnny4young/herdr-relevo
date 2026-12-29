// Saves the first answer about Claude Code's account prompt in config.js. Any write there reloads the mod, so it comes from
// the copy that listens and waits while a dialog with edits is open.
import { appHome, exec, notify, readTextFile, setShared, shared } from "herdr";
import { atomicWriteArgv } from "./lib/atomic-write.js";
import { savedAccountDialog, withAccountDialog } from "./lib/settings.js";
import { setSharedIfChanged } from "./shared-state.js";

// { choice, at, pending, was }: the newest answer and the one last written, which only a newer answer replaces.
export const DIALOG_ANSWER = "relevo.handoff.accountDialogAnswer";
export const EDITING = "relevo.editing";
export const SAVE_COMMAND = "relevo.save-account-dialog";

export const answerPending = () => shared(DIALOG_ANSWER)?.pending === true;

export function setEditing(role, on) {
  setSharedIfChanged(EDITING, { ...shared(EDITING), [role]: on });
}

// The newest by when it was chosen, whichever handoff ends first.
export function answerAccountDialog({ choice, at }) {
  const last = shared(DIALOG_ANSWER);
  if (at > (last?.at ?? 0)) setShared(DIALOG_ANSWER, { choice, at, pending: true, was: last?.was ?? null });
}

export async function saveAccountDialog() {
  const waits = () => !answerPending() || Object.values(shared(EDITING) ?? {}).some(Boolean);
  if (waits()) return;
  const path = `${appHome()}/mods/relevo/config.js`, text = await readTextFile(path).catch(() => null);
  if (waits()) return;
  const { choice, at, was } = shared(DIALOG_ANSWER), saved = savedAccountDialog(text ?? "");
  // Another value was set in Settings or by hand: that one stays.
  const keep = saved && saved !== was;
  setShared(DIALOG_ANSWER, { choice, at, pending: false, was: keep ? null : choice });
  if (keep || saved === choice) return;
  const next = text === null ? null : withAccountDialog(text, choice);
  const r = next === null ? { code: 1 } : await exec("sh", atomicWriteArgv(path, next)).catch((e) => ({ code: 1, stderr: String(e) }));
  if (r.code !== 0) notify({ title: "Could not save account prompt choice", body: r.stderr?.trim() || "Set it in Settings.", level: "warning" });
}
