// A rule is a path (`~/code/*`) or a bare folder name that can appear anywhere in the path.
export const rules = new Map();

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
