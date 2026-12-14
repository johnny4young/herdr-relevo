// The sidebar's folders: { list: [{ id, name, color, path, match, folded }], of: { spaceId: folderId }, at }.
// Kept in the same file and shared key the space-folders mod used, so existing folders carry over.
import { exec, focused, home, machines, notify, run, shared, setShared, spaces } from "herdr";
import { COLORS, MARK, paint, expandHomePath, compileRule, matches, folderFor, machineLookFor } from "./lib/folders.js";

export { COLORS, MARK, paint, compileRule, matches, folderFor };

export const FILE = "~/.config/herdr-space-folders.json";
export const KEY = "space-folders";
export const EMPTY = { list: [], of: {}, at: 0 };

// Herdr starts terminals in the folder as written, so `~` has to be expanded first.
export const expandHome = (path) => expandHomePath(path, home());

export const folderData = () => shared(KEY)?.[""] ?? null;
const publish = (data) => setShared(KEY, { ...(shared(KEY) ?? {}), "": data });
const failed = (r) => r.stderr?.trim() || String(r.message ?? "") || `exit ${r.code}`;

// A file that is there but can't be read stays as it is: the folders load empty and nothing is saved over it.
export async function loadFolders() {
  const now = folderData();
  if (now && !now.broken) return now;
  const r = await exec("sh", ["-c", `[ -e ${FILE} ] || exit 3; cat ${FILE}`]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
  let data = EMPTY;
  if (r.code === 0) {
    try {
      const d = JSON.parse(r.stdout);
      data = { list: Array.isArray(d.list) ? d.list : [], of: d.of ?? {}, at: d.at ?? 0 };
    } catch { data = { ...EMPTY, broken: "it is not valid JSON" }; }
  } else if (r.code !== 3) data = { ...EMPTY, broken: failed(r) };
  if (data.broken && data.broken !== now?.broken) {
    notify({ title: "Spaces can't read its folders", body: `${FILE}: ${data.broken}. Nothing is saved over it until it reads again.`, level: "error" });
  }
  // Another copy may have published while this one read the file.
  if (!folderData() || folderData().broken) publish(data);
  return folderData();
}

export async function saveFolders(next) {
  if (folderData()?.broken) {
    notify({ title: "Spaces didn't save its folders", body: `${FILE} can't be read: ${folderData().broken}.`, level: "error" });
    return null;
  }
  next = { list: next.list, of: next.of ?? {}, at: Date.now() };
  publish(next);
  const target = expandHome(FILE);
  const r = await exec("sh", [
    "-c", 'umask 077; d=$(dirname -- "$1"); [ ! -L "$1" ] && [ ! -d "$1" ] || { echo "it is a symlink or a folder" >&2; exit 1; }; mkdir -p -- "$d" && t=$(mktemp "$d/.herdr-space-folders.XXXXXX") || exit 1; printf "%s\\n" "$2" > "$t" && chmod 600 "$t" && [ ! -L "$1" ] && [ ! -d "$1" ] && mv -f -- "$t" "$1" || { rm -f -- "$t"; exit 1; }',
    "sh", target, JSON.stringify(next),
  ]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
  if (r.code !== 0) notify({ title: "Spaces didn't save its folders", body: `${FILE}: ${failed(r)}`, level: "error" });
  return r;
}

export function updateFolders(change) {
  const now = folderData() ?? EMPTY;
  return saveFolders(change({ list: [...now.list], of: { ...now.of } }));
}

// A new space in a folder that is still there; a moved or deleted one says so instead of failing in Herdr.
export async function openSpaceIn(path, args = {}) {
  const folder = expandHome(path);
  const r = await exec("test", ["-d", folder, "-a", "-x", folder]).catch(() => ({ code: 1 }));
  if (r.code !== 0) {
    notify({ title: "Folder not found", body: `${folder} was moved, deleted or can't be opened.`, level: "warning" });
    return false;
  }
  run("space.new", { ...args, folder, machine: "" });
  return true;
}

// Herdr opens a new space on the focused space's machine; one it can't reach opens it here instead.
export function newSpace() {
  const machine = spaces().find((s) => s.id === focused()?.space)?.machine;
  const away = machine && machines().find((m) => m.name === machine)?.layout === "unavailable";
  run("space.new", away ? { machine: "" } : {});
}

// Herdr's login asks for a password or code, so it runs where a person can type it: a new space on this computer.
export function logIn(name) {
  run("space.new", { name: `Log in to ${name}`, argv: ["hc", "machine", "login", name], machine: "" });
}

// Each other machine keeps one color, by its place in Herdr's machine list; away: its layout can't be reached.
export function machineLook(name, list = machines()) {
  return machineLookFor(name, list);
}
