// Pure folder matching rules, palette colors and remote machine looks.

export const COLORS = ["ansi4", "ansi2", "ansi3", "ansi5", "ansi6", "ansi1"];
// Machines start where folders end, and away from red, which says offline or needs you.
const MACHINE_COLORS = ["ansi5", "ansi6", "ansi3", "ansi2", "ansi4"];
// One strong color per name, light and dark alike, as Herdr paints space avatars.
export const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
export const paint = (color, fallback) => (color ? MARK[color] ?? color : fallback);

export const expandHomePath = (path, homeDir) => String(path).replace(/^~(?=\/|$)/, homeDir);

// A rule is a path (`~/code/*`) or a bare folder name that can appear anywhere in the path.
const rules = new Map();
export function compileRule(pattern) {
  if (!rules.has(pattern)) {
    const p = String(pattern ?? "").trim().replace(/\/+$/, "");
    const body = p.replace(/^~(?=\/|$)/, "\u0000").split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")
      .replace("\u0000", "(?:/(?:home|Users)/[^/]+|/root)");
    rules.set(pattern, p ? new RegExp(`${/^[/~]/.test(p) ? "^" : "(?:^|/)"}${body}(?:/|$)`) : null);
  }
  return rules.get(pattern);
}

export const matches = (folder, path) => Boolean(path) && String(folder.match ?? "").split(",").some((p) => compileRule(p)?.test(path));

// A space someone put in a folder stays there; otherwise the first folder whose rules take where it works.
export function folderFor(spaceId, path, data) {
  const id = data?.of?.[spaceId];
  if (id !== undefined) {
    const put = data.list.find((f) => f.id === id);
    if (put) return put;
  }
  return data?.list.find((f) => matches(f, path)) ?? null;
}

// Each other machine keeps one color, by its place in Herdr's machine list; away: its layout can't be reached.
export function machineLookFor(name, list = []) {
  const others = list.filter((m) => m.name), at = others.findIndex((m) => m.name === name);
  const i = at >= 0 ? at : [...String(name)].reduce((n, c) => n + c.charCodeAt(0), 0);
  return { color: paint(MACHINE_COLORS[i % MACHINE_COLORS.length]), away: others[at]?.layout === "unavailable" };
}
