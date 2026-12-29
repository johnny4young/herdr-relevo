// Cross-platform dispatch for external open, file-manager reveal, clipboard, trash, and OS notification fallback.
import { exec, window } from "herdr";

const MACOS_BANNER = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';

// Redirect stdout/stderr on clipboard tools so forked selection owners (xclip/wl-copy) never hold exec() open.
const LINUX_COPY_PIPE = [
  'if [ -n "${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null 2>&1; then wl-copy >/dev/null 2>&1',
  'elif command -v xclip >/dev/null 2>&1; then xclip -selection clipboard >/dev/null 2>&1',
  'elif command -v xsel >/dev/null 2>&1; then xsel --clipboard --input >/dev/null 2>&1',
  'elif command -v wl-copy >/dev/null 2>&1; then wl-copy >/dev/null 2>&1',
  'else printf "%s\\n" "Install wl-copy, xclip, or xsel to copy to the clipboard" >&2; exit 127',
  'fi',
].join("; ");

const LINUX_TRASH = [
  'if command -v gio >/dev/null 2>&1; then gio trash -- "$1"',
  'elif command -v trash-put >/dev/null 2>&1; then trash-put -- "$1"',
  'else printf "%s\\n" "Install gio or trash-put to move files to Trash" >&2; exit 127',
  'fi',
].join("; ");

export const platform = () => window()?.platform ?? "macos";
export const isLinux = () => platform() === "linux";
export const isMacOS = () => platform() === "macos";

export function openExternal(target) {
  if (typeof target !== "string" || !target || target.startsWith("-")) return Promise.resolve(null);
  return exec(isLinux() ? "xdg-open" : "open", [target]).catch(() => null);
}

// Opens only HTTPS links so untrusted PR/run data cannot invoke local schemes or open(1) flags.
export function openUrl(url) {
  if (typeof url !== "string" || !/^https:\/\/\S+$/i.test(url)) return Promise.resolve(null);
  return openExternal(url);
}

export function openAppBundle(bundle) {
  if (!isMacOS() || typeof bundle !== "string" || !bundle || bundle.startsWith("-")) return Promise.resolve(null);
  return exec("open", ["-b", bundle]).catch(() => null);
}

export function parentDir(abs) {
  const raw = String(abs ?? "");
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) return raw.startsWith("/") ? "/" : ".";
  const i = trimmed.lastIndexOf("/");
  if (i < 0) return ".";
  return i === 0 ? "/" : trimmed.slice(0, i);
}

export const revealLabel = () => (isLinux() ? "Open parent folder" : "Reveal in Finder");

export function revealPath(abs) {
  if (typeof abs !== "string" || !abs || abs.startsWith("-")) return Promise.resolve(null);
  if (isLinux()) return openExternal(parentDir(abs));
  return exec("open", ["-R", abs]).catch(() => null);
}

const REGULAR_READABLE = '[ ! -L "$1" ] && [ -f "$1" ] && [ -r "$1" ] || exit 2';
const escapeMarkup = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function copyFileToClipboard(path) {
  if (typeof path !== "string" || !path) return Promise.resolve({ code: 2, stdout: "", stderr: "" });
  const script = isLinux() ? `${REGULAR_READABLE}; { ${LINUX_COPY_PIPE}; } < "$1"` : `${REGULAR_READABLE}; pbcopy < "$1"`;
  return exec("sh", ["-c", script, "sh", path]);
}

export function copyToClipboard(text, cx = null) {
  const value = String(text ?? "");
  if (typeof cx?.write_to_clipboard === "function") {
    cx.write_to_clipboard(value);
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }
  const script = isLinux() ? `printf "%s" "$1" | { ${LINUX_COPY_PIPE}; }` : 'printf "%s" "$1" | pbcopy';
  return exec("sh", ["-c", script, "sh", value]);
}

export async function trashFile(abs) {
  if (typeof abs !== "string" || !abs.startsWith("/") || !abs.replace(/\/+$/, "") || abs.includes("\0")) {
    throw new Error("Cannot move to Trash");
  }
  const r = isLinux()
    ? await exec("sh", ["-c", LINUX_TRASH, "sh", abs])
    : await exec("/usr/bin/trash", [abs]);
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot move to Trash");
}

export function notifyFallback(title, body = "") {
  const t = String(title ?? ""), b = String(body ?? "");
  if (isLinux()) return exec("notify-send", ["-a", "Herdr", "--", t, ...(b ? [escapeMarkup(b)] : [])]).catch(() => null);
  return exec("osascript", ["-e", MACOS_BANNER, "--", t, b]).catch(() => null);
}
