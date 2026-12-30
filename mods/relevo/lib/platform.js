// The system commands that differ between macOS and Linux: open, reveal, trash and the fallback notification.
import { exec, notify, window } from "herdr";

const MACOS_BANNER = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';

// Herdr stops only the process it started, so the tool takes the shell's place.
const LINUX_TRASH = [
  'if command -v gio >/dev/null 2>&1; then exec gio trash -- "$1"',
  'elif command -v trash-put >/dev/null 2>&1; then exec trash-put -- "$1"',
  'else echo "Install gio or trash-put to move files to Trash" >&2; exit 127',
  'fi',
].join("; ");

export const isLinux = () => window()?.platform === "linux";
export const isMacOS = () => (window()?.platform ?? "macos") === "macos";

export function openExternal(target) {
  if (typeof target !== "string" || !target || target.startsWith("-")) return Promise.resolve(null);
  if (!isLinux()) return exec("open", [target]).catch(() => null);
  // Through sh, a missing xdg-open is code 127 and only a timeout rejects: xdg-open can stay until the browser closes.
  return exec("sh", ["-c", 'xdg-open "$1" >/dev/null 2>&1', "sh", target]).then(({ code }) => {
    if (code !== 0) notify({ title: "Could not open it", body: code === 127 ? "Install xdg-utils" : `xdg-open failed with code ${code}`, level: "error" });
  }, () => null);
}

// Opens only HTTPS links so untrusted PR/run data cannot invoke local schemes or open(1) flags.
export function openUrl(url) {
  if (typeof url !== "string" || !/^https:\/\/\S+$/i.test(url)) return Promise.resolve(null);
  return openExternal(url);
}

export const openAppBundle = (bundle) => exec("open", ["-b", bundle]).catch(() => null);

export const revealLabel = () => (isLinux() ? "Open parent folder" : "Reveal in Finder");

export function revealPath(abs) {
  if (isLinux()) return openExternal(abs.slice(0, abs.lastIndexOf("/")) || "/");
  return exec("open", ["-R", abs]).catch(() => null);
}

export async function trashFile(abs) {
  const r = isLinux()
    ? await exec("sh", ["-c", LINUX_TRASH, "sh", abs])
    : await exec("/usr/bin/trash", [abs]);
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot move to Trash");
}

// notify-send decodes backslash escapes in the body, not the title, and notification servers then read its markup.
const escapeBody = (s) => s.replaceAll("\\", "\\\\").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function notifyFallback(title, body = "") {
  const t = String(title ?? ""), b = String(body ?? "");
  if (isLinux()) return exec("notify-send", ["-a", "Herdr", "--", t, ...(b ? [escapeBody(b)] : [])]).catch(() => null);
  return exec("osascript", ["-e", MACOS_BANNER, "--", t, b]).catch(() => null);
}
