import { exec, home, shared, setShared } from "herdr";
import { CONTEXTS, REPOS_ROOT as ROOT } from "./config.js";
import { contextFor } from "./context.js";
import { atomicWriteArgv } from "./lib/atomic-write.js";

// The Spaces list keeps its folders in this file and in shared "space-folders".
const FILE_REL = ".config/herdr-space-folders.json";
const filePath = () => `${home()}/${FILE_REL}`;

// One folder per context; the default one catches every path the others don't list.
const BASE = CONTEXTS.map((c, i) => ({
  id: c.key, name: c.label, color: c.color, path: `~/${ROOT}`, folded: false, ...(i === 0 ? { match: "~" } : {}),
}));
const DEFAULT = BASE[0].id;

async function readFile() {
  const r = await exec("sh", ["-c", 'cat "$1" 2>/dev/null', "sh", filePath()]);
  try {
    const d = JSON.parse(r.stdout);
    return { list: d.list ?? [], of: d.of ?? {}, at: d.at ?? 0 };
  } catch {
    return { list: [], of: {}, at: 0 };
  }
}

async function current() {
  return shared("space-folders")?.[""] ?? await readFile();
}

function save(next) {
  next = { ...next, at: Date.now() };
  setShared("space-folders", { ...(shared("space-folders") ?? {}), "": next });
  return exec("sh", atomicWriteArgv(filePath(), `${JSON.stringify(next)}\n`));
}

// Reads [remote "origin"] url directly from each clone's .git/config in one awk pass,
// falling back to `git remote get-url origin` only for repos with include/includeIf or no inline origin URL.
const FAST_ORIGINS = [
  'root="$1"; [ -d "$root" ] || exit 0',
  'stat -f "%m %z" "$root" 2>/dev/null || stat -c "%Y %s" "$root" 2>/dev/null || echo "0 0"',
  'printf -- "---\\n"',
  'awk \'',
  '  FNR == 1 {',
  '    if (repo != "") { if (inc || url == "") print "FALLBACK\t" repo; else print repo "\t" url }',
  '    n = split(FILENAME, p, "/"); repo = p[n - 2]; in_origin = 0; inc = 0; url = ""',
  '  }',
  '  /^\\[/ { in_origin = ($0 ~ /^\\[remote[[:space:]]+"origin"\\]/); if ($0 ~ /^\\[include/) inc = 1; next }',
  '  in_origin && /^[[:space:]]*url[[:space:]]*=/ { sub(/^[[:space:]]*url[[:space:]]*=[[:space:]]*/, ""); sub(/[[:space:]]+$/, ""); url = $0 }',
  '  END { if (repo != "") { if (inc || url == "") print "FALLBACK\t" repo; else print repo "\t" url } }',
  '\' "$root"/*/.git/config 2>/dev/null',
].join("\n");

let cachedRootSig = null;
let cachedRepos = null;

// Folder rules can only match paths, so each context's folder lists the clones its orgs own.
async function reposByContext() {
  const root = `${home()}/${ROOT}`;
  const fast = await exec("sh", ["-c", FAST_ORIGINS, "sh", root]).catch(() => null);
  const raw = String(fast?.stdout ?? "");
  const sep = raw.indexOf("\n---\n");
  if (fast?.code === 0 && sep !== -1) {
    const sig = raw.slice(0, sep).trim();
    const body = raw.slice(sep + 5);
    if (sig && sig === cachedRootSig && cachedRepos && !body.includes("FALLBACK\t")) return cachedRepos;
    const out = Object.fromEntries(BASE.map((b) => [b.id, []]));
    const fallbacks = [];
    for (const line of body.split("\n").filter(Boolean)) {
      const [first, second] = line.split("\t");
      if (first === "FALLBACK") fallbacks.push(second);
      else if (first && second) out[contextFor(second).key].push(first);
    }
    if (fallbacks.length) {
      const fbScript = 'root="$1"; shift; for n in "$@"; do u=$(git -C "$root/$n" remote get-url origin 2>/dev/null) && printf "%s\\t%s\\n" "$n" "$u"; done';
      const fb = await exec("sh", ["-c", fbScript, "sh", root, ...fallbacks]).catch(() => null);
      for (const line of String(fb?.stdout ?? "").split("\n").filter(Boolean)) {
        const [name, url] = line.split("\t");
        if (name && url) out[contextFor(url).key].push(name);
      }
    }
    for (const key of Object.keys(out)) out[key].sort();
    cachedRootSig = sig;
    cachedRepos = out;
    return out;
  }
  const script = 'for d in "$1"/*/; do u=$(git -C "$d" remote get-url origin 2>/dev/null) && printf "%s\\t%s\\n" "$(basename "$d")" "$u"; done';
  const r = await exec("sh", ["-c", script, "sh", root]);
  const out = Object.fromEntries(BASE.map((b) => [b.id, []]));
  for (const line of r.stdout.split("\n").filter(Boolean).sort()) {
    const [name, url] = line.split("\t");
    out[contextFor(url).key].push(name);
  }
  return out;
}

export async function syncFolders() {
  const f = await current(), repos = await reposByContext();
  const list = [...f.list];
  for (const base of BASE) {
    if (!list.some((x) => x.id === base.id)) list.splice(base.id === DEFAULT ? list.length : 0, 0, base);
  }
  const matches = Object.fromEntries(BASE.filter((b) => b.id !== DEFAULT).map((b) => [b.id, repos[b.id].join(", ")]));
  const changed = list.length !== f.list.length || list.some((x) => x.id in matches && x.match !== matches[x.id]);
  if (changed) await save({ ...f, list: list.map((x) => (x.id in matches ? { ...x, match: matches[x.id] } : x)) });
}

// Focus folds the other context's folder; "all" opens both.
export async function foldFor(focus) {
  const f = await current();
  const list = f.list.map((x) => (BASE.some((b) => b.id === x.id)
    ? { ...x, folded: focus !== "all" && x.id !== focus }
    : x));
  if (list.some((x, i) => x.folded !== f.list[i].folded)) await save({ ...f, list });
}
