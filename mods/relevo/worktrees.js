import { exec, home, notify, spaces, panes, writeTextFile } from "herdr";
import { REPOS_ROOT as ROOT } from "./config.js";
import { mergedByHead } from "./lib/github.js";
import { GIT_READ, githubRepo, originDefault, withoutLogin } from "./lib/git.js";
import { REMOVE_CLI_TIMEOUT, REMOVE_TIMEOUT, STAGE_ENTRY_SCRIPT } from "./lib/deletion-log.js";
import { HOOKS, NO_ATTRS, VERSION, refusal, sandbox } from "./lib/trusted-git.js";
import { openTaskIn } from "./lib/run-folder.js";
import { groupOf, isEphemeralAgentWorktree, justUsed } from "./lib/trees.js";
import { nodeBin, readRunState, runtimeCommand } from "./runtime-cli.js";

export { REMOVE_CLI_TIMEOUT, REMOVE_TIMEOUT };

// Every linked worktree of clones that actually have a .git/worktrees entry, skipping single-checkout repos with 0 forks.
const LIST = 'for d in "$1"/*/; do [ -d "$d.git/worktrees" ] || continue; for _w in "$d.git/worktrees"/*; do [ -e "$_w" ] || continue; git -C "$d" worktree list --porcelain 2>/dev/null | awk -v d="${d%/}" \'{ print d "\t" $0 }\'; break; done; done';

// The clones in ROOT, as full paths.
const CLONES = 'for d in "$1"/*/; do [ ! -d "$d.git" ] || printf "%s\\n" "${d%/}"; done';
export async function clones() {
  return (await exec("sh", ["-c", CLONES, "sh", `${home()}/${ROOT}`])).stdout.split("\n").filter(Boolean);
}

function parse(out) {
  const list = [];
  let cur = null;
  for (const line of out.split("\n")) {
    const [main, rest = ""] = line.split("\t");
    if (rest.startsWith("worktree ")) {
      cur = { main, path: rest.slice(9) };
      if (cur.path !== main) list.push(cur);
    } else if (cur && rest.startsWith("branch refs/heads/")) cur.branch = rest.slice(18);
    else if (cur && (rest === "locked" || rest.startsWith("locked "))) cur.locked = true;
    else if (cur && (rest === "prunable" || rest.startsWith("prunable "))) cur.missing = true;
  }
  return list;
}

// "<path>\t<newest of last commit, index and HEAD>": the index moves with any git use there.
const TOUCHED = 'for w; do g=$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null) || continue; c=$(git -C "$w" log -1 --format=%ct 2>/dev/null); m=$(stat -f %m "$g/index" "$g/HEAD" 2>/dev/null | sort -n | tail -1); printf "%s\t%s\n" "$w" "$(printf "%s\n%s\n" "${c:-0}" "${m:-0}" | sort -n | tail -1)"; done';

// GitHub's merged PRs per repo, asked again after MERGED_TTL or on a forced refresh;
// scans also run on every space change, and this is the network call in them.
const MERGED_TTL = 15 * 60 * 1000;
const mergedOnGitHub = new Map();

async function githubMerged(main, force) {
  const hit = mergedOnGitHub.get(main);
  if (hit && !force && Date.now() - hit.at < MERGED_TTL) return hit.branches;
  let branches = new Map();
  const remote = async (name) => githubRepo(withoutLogin((await exec("git", ["-C", main, "remote", "get-url", name])).stdout));
  const merged = (repo, more = []) => exec("gh", ["pr", "list", "-R", repo, "--state", "merged", "--limit", "100", ...more,
    "--json", "headRefName,isCrossRepository,headRepositoryOwner,number,mergedAt"]);
  const repo = await remote("origin");
  if (repo) {
    const r = await merged(repo);
    if (r.code !== 0) return hit?.branches ?? branches;
    branches = mergedByHead(JSON.parse(r.stdout));
    // A fork's PRs merge in the repo it came from.
    const upstream = await remote("upstream"), owner = repo.split("/")[0];
    if (upstream && upstream !== repo) {
      const u = await merged(upstream, ["--author", owner]);
      if (u.code === 0) for (const [b, pr] of mergedByHead(JSON.parse(u.stdout), owner)) if (!branches.has(b)) branches.set(b, pr);
    }
  }
  mergedOnGitHub.set(main, { at: Date.now(), branches });
  return branches;
}

// Branches whose PR merged on GitHub, each with that PR, and local branches whose upstream is gone (local, so
// always fresh), which have none.
async function mergedBranches(main, force) {
  const out = new Map(await githubMerged(main, force));
  const refs = await exec("git", ["-C", main, "for-each-ref", "--format=%(refname:short)\t%(upstream:track)", "refs/heads"]);
  for (const l of refs.stdout.split("\n")) if (l.endsWith("[gone]") && !out.has(l.split("\t")[0])) out.set(l.split("\t")[0], null);
  return out;
}

// An agent's own temporary worktrees are left out unless `scratch` asks for them: Land and a merged PR look in every one.
// One whose folder is gone always counts, as git keeps its branch taken until it is forgotten.
export async function scanWorktrees(force = false, { scratch = false } = {}) {
  const userHome = home();
  const all = parse((await exec("sh", ["-c", LIST, "sh", `${userHome}/${ROOT}`])).stdout);
  for (const w of all) w.scratch = !w.missing && isEphemeralAgentWorktree(w.path, userHome);
  const list = scratch ? all : all.filter((w) => !w.scratch);
  // macOS keeps the Trash unreadable, so a worktree there can only be forgotten, like one whose folder is gone.
  for (const w of list) w.gone = w.missing ? "folder is gone" : w.path.startsWith(`${userHome}/.Trash/`) ? "in the Trash" : null;
  const spaceList = spaces();
  const open = new Set([...spaceList.map((s) => s.folder), ...panes().map((p) => p.cwd)].filter(Boolean));
  const merged = {}, bases = {};
  for (const main of new Set(list.map((w) => w.main))) {
    merged[main] = await mergedBranches(main, force);
    const b = await baseBranch(main);
    if (b) bases[main] = b.replace(/^origin\//, "");
  }
  const touched = new Map((await inSandbox(["sh", "-c", TOUCHED, "sh", ...list.filter((w) => !w.gone).map((w) => w.path)])).stdout
    .split("\n").filter(Boolean).map((l) => l.split("\t")));
  for (const w of list) {
    w.at = Number(touched.get(w.path)) || 0;
    w.repo = w.main.split("/").pop();
    w.name = w.path.split("/").pop();
    w.space = spaceList.find((s) => !s.machine && s.folder === w.path)?.id ?? null;
    w.open = [...open].some((p) => p === w.path || p.startsWith(`${w.path}/`));
    w.merged = Boolean(w.branch && merged[w.main].has(w.branch));
    if (bases[w.main]) w.baseBranch = bases[w.main];
    if (w.merged) w.pr = merged[w.main].get(w.branch);
    if (w.merged && !w.gone) {
      try {
        const status = await statusOf(w);
        w.unreadable = status.code !== 0 && (refusal(status) ?? true);
        w.dirty = Boolean(w.unreadable) || status.stdout.trim() !== "";
        w.ignored = worthKeeping((await ignoredFiles(w)).paths);
      } catch {
        w.gone = "folder is gone";
      }
    }
  }
  return list.sort((a, b) => b.at - a.at);
}

// Only what an install or a tool always brings back. "build" or "out" can hold someone's work, so those get named.
const REBUILT = new Set(["node_modules", ".build", "SourcePackages", "__pycache__", ".pytest_cache", ".next", ".nuxt", ".turbo", ".gradle", ".venv", "DerivedData", ".DS_Store"]);
// Git in a folder an agent can write to, sandboxed: its config, hooks and `.git` are the agent's.
export const inSandbox = sandbox(exec);
export const inFolder = (cwd, ...command) => inSandbox(command, { cwd });
export const inTree = (w, ...command) => inFolder(w.path, ...command);
const ignoredFiles = async (w) => {
  const r = await inTree(w, "git", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory");
  return { ...r, paths: r.stdout.split("\0").filter(Boolean).map((l) => l.replace(/\/$/, "")) };
};
// git also lists the folders holding ignored entries; only the entries themselves count.
const worthKeeping = (paths) => paths.filter((l) => !REBUILT.has(l.split("/").pop()) && !paths.some((o) => o.startsWith(`${l}/`)));
// showUntrackedFiles=no would hide new files from this check and from git's own refusal.
const statusOf = (w) => inTree(w, "git", "status", "--porcelain", "--untracked-files=normal");

const baseOf = new Map();
export async function baseBranch(main) {
  if (baseOf.has(main)) return baseOf.get(main);
  const base = await originDefault(async (args) => {
    const r = await exec("git", [...GIT_READ, "-C", main, ...args]);
    return r.code === 0 ? r.stdout : null;
  });
  if (base) baseOf.set(main, base);
  return base;
}

// What removing this worktree would lose. Anything unreadable counts as work.
export async function treeState(w) {
  try {
    const git = (args) => inTree(w, "git", ...args);
    const base = await baseBranch(w.main);
    const [status, pushed, cherry, ignored] = await Promise.all([
      statusOf(w),
      git(["rev-list", "--count", "HEAD", "--not", "--remotes"]),
      base ? git(["cherry", base, "HEAD"]) : Promise.resolve({ code: 1 }),
      ignoredFiles(w),
    ]);
    if (refusal(status)) return { unreadable: refusal(status) };
    if (!base || [status, pushed, cherry, ignored].some((r) => r.code !== 0)) return { unreadable: true };
    return {
      branch: w.branch ?? null, locked: Boolean(w.locked),
      files: status.stdout.split("\n").filter(Boolean).length,
      unpushed: Number(pushed.stdout.trim()) || 0,
      unique: cherry.stdout.split("\n").filter((l) => l.startsWith("+")).length,
      ignored: worthKeeping(ignored.paths),
    };
  } catch {
    return { unreadable: true };
  }
}

export async function treeSize(w) {
  const r = await exec("du", ["-sk", w.path]);
  return r.code === 0 ? Number(r.stdout.split(/\s/)[0]) || 0 : 0;
}

// Local refs can be stale, so it counts as pushed only if a branch on GitHub sits on this commit, or on a
// local tip that holds it and that GitHub still has.
async function onGitHub(w) {
  const [head, holding, remote] = await Promise.all([
    inTree(w, "git", "rev-parse", "HEAD"),
    inTree(w, "git", "branch", "-r", "--contains", "HEAD", "--format=%(objectname)"),
    // The network is out of the sandbox: origin as the main checkout has it.
    exec("git", [...GIT_READ, "-C", w.main, "ls-remote", "--heads", "origin"]),
  ]);
  if (head.code !== 0 || remote.code !== 0) return false;
  const tips = new Set([head.stdout.trim(), ...(holding.code === 0 ? holding.stdout.split("\n").filter(Boolean) : [])]);
  return remote.stdout.split("\n").some((l) => tips.has(l.split(/\s/)[0]));
}

export async function ignoredPaths(w) {
  const r = await ignoredFiles(w);
  return r.code === 0 ? r.paths : null;
}

// A repo inside ignored or untracked folders, not a tool's clones: "" for none, null if the search can't finish.
export async function nestedRepo(w, paths) {
  const status = await inTree(w, "git", "status", "--porcelain=v1", "-z", "--untracked-files=normal");
  if (status.code !== 0) return null;
  const untracked = status.stdout.split("\0").filter((l) => l.startsWith("?? ") && l.endsWith("/")).map((l) => l.slice(3, -1));
  const dirs = [...paths.filter((p) => !REBUILT.has(p.split("/").pop())), ...untracked].map((p) => `./${p}`);
  if (!dirs.length) return "";
  const skip = [...REBUILT].flatMap((name, i) => (i ? ["-o", "-name", name] : ["-name", name]));
  const found = await exec("find", [...dirs, "(", ...skip, ")", "-prune", "-o", "-name", ".git", "-print"], { cwd: w.path });
  if (found.code !== 0) return null;
  return found.stdout.split("\n").find(Boolean)?.replace(/^\.\//, "").replace(/\/?\.git$/, "") ?? "";
}

export async function isLocked(w) {
  const out = (await exec("git", ["-C", w.main, "worktree", "list", "--porcelain"])).stdout;
  return out.split("\n\n").some((b) => b.split("\n")[0] === `worktree ${w.path}` && /^locked\b/m.test(b));
}

// The run still open in a worktree, read now; null when there is none. Throws when the runs can't be read.
export async function runIn(path) {
  const raw = await readRunState();
  return openTaskIn(raw ? JSON.parse(raw).tasks : [], path);
}

// Looks again right before removing, since the last scan can be minutes old and closing a space can't be undone.
export async function removalCheck(w) {
  try {
    if (await runIn(w.path)) return { error: "a run is open here" };
    const inside = (p) => p === w.path || p?.startsWith(`${w.path}/`);
    const space = spaces().find((s) => !s.machine && s.folder === w.path);
    const own = new Set((space?.tabs ?? []).map((t) => t.id));
    const here = panes().filter((p) => inside(p.cwd));
    // A space's own terminals close with it; any other would lose its folder, except idle agents Land will close.
    if (here.some((p) => !own.has(p.tab) && !(w.allowIdleAgents && p.program?.agent))) {
      return { error: "open in a terminal" };
    }
    if (here.some((p) => p.status === "working")) return { error: "an agent is working here" };
    if (await isLocked(w)) return { error: "locked" };
    const at = (await touchedAt([w.path])).get(w.path) ?? 0;
    // Land already proved its HEAD is the merged commit, so recent use loses nothing.
    if (w.merged && !w.landed && justUsed(at, Date.now() / 1000)) return { error: "used in the last day" };
    if (w.group) {
      if (groupOf(await treeState(w), at, Date.now() / 1000) !== w.group) return { error: "changed, look again" };
      if (w.group === "pushed" && !await onGitHub(w)) return { error: "not on GitHub anymore" };
    }
    const tracked = await inTree(w, "git", "ls-files", "--stage", "-v");
    if (tracked.code !== 0) return { error: refusal(tracked) ?? "could not check its files" };
    const rows = tracked.stdout.split("\n").filter(Boolean);
    // git refuses a worktree with submodules, and only after the space would have closed.
    if (rows.some((l) => /^\S+ 160000 /.test(l))) return { error: "has submodules" };
    if (rows.some((l) => /^[Sa-z]/.test(l))) return { error: "has files git skips" };
    const status = await statusOf(w);
    if (status.code !== 0) return { error: "could not check its files" };
    if (status.stdout.trim()) return { error: "uncommitted changes" };
    const ignored = await ignoredFiles(w);
    if (ignored.code !== 0) return { error: "could not check its files" };
    // Clones under these belong to the tool that made them, like SwiftPM's .build/checkouts.
    const dirs = ignored.paths.filter((p) => !REBUILT.has(p.split("/").pop())).map((p) => `./${p}`);
    const skip = [...REBUILT].flatMap((name, i) => (i ? ["-o", "-name", name] : ["-name", name]));
    const nested = dirs.length ? await exec("find", [...dirs, "(", ...skip, ")", "-prune", "-o", "-name", ".git", "-print"], { cwd: w.path }) : { code: 0, stdout: "" };
    if (nested.code !== 0) return { error: "could not check its files" };
    const repo = nested.stdout.split("\n").find(Boolean);
    if (repo) return { error: `holds a repo: ${repo.replace(/^\.\//, "").replace(/\/?\.git$/, "")}` };
    return { space: space?.id ?? null, ignored: worthKeeping(ignored.paths) };
  } catch {
    return { error: "could not check its files" };
  }
}

async function stageDeletionEntry(entry) {
  let entryFile = null;
  try {
    const [, made] = await Promise.all([nodeBin(), exec("sh", ["-c", STAGE_ENTRY_SCRIPT])]);
    const path = made.code === 0 ? made.stdout.trim() : "";
    if (!path.startsWith("/")) return { entryFile: null, failed: true };
    entryFile = path;
    await writeTextFile(entryFile, JSON.stringify(entry), "");
    return { entryFile, failed: false };
  } catch {
    return { entryFile, failed: true };
  }
}

// Runs a removal action in one Node process so deletions.log and branch cleanup finish even if the view closes.
export async function runRemoval(action, payload, {
  log = null,
  timeout = REMOVE_CLI_TIMEOUT,
  fallback = "removal failed",
  branch = null,
  silent = false,
  logTitle = "Removed, but not written to deletions.log",
  logBody = payload.path,
} = {}) {
  let entryFile = null, stagedFailed = false;
  if (log) ({ entryFile, failed: stagedFailed } = await stageDeletionEntry(log.entry));
  const r = await runtimeCommand(
    { action, ...payload, ...(log ? { logRoot: log.root, ...(entryFile ? { entryFile } : {}) } : {}) },
    { timeout },
  ).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  let parsed = null;
  try { parsed = JSON.parse(r?.stdout || ""); } catch { parsed = null; }
  if (r?.code !== 0 || parsed?.ok !== true) {
    const msg = String(parsed?.error || r?.stderr || "").trim().split("\n")[0] || fallback;
    return { ok: false, error: msg };
  }
  const logFailed = Boolean(log && (parsed.logFailed || stagedFailed));
  if (logFailed) notify({ title: logTitle, body: logBody, level: "warning" });
  if (parsed.branchKept && !silent) notify({ title: `Kept branch ${branch}`, body: parsed.branchKept, level: "warning" });
  return { ok: true, said: parsed.said ?? "", logFailed };
}

// git's record of a worktree that is gone or in the Trash, removed the way `git worktree prune` would; its files
// stay where they are. Its branch goes only with -d.
export async function forgetWorktree(w, { log = null } = {}) {
  const r = await runRemoval(
    "forget-worktree",
    { main: w.main, path: w.path, branch: w.branch ?? null },
    { log, fallback: "could not forget it", branch: w.branch },
  );
  return r.ok ? null : r.error;
}

// Every local branch delete goes through here. -d unless the caller proved the branch can't hold work git still needs.
export const deleteLocalBranch = (main, name, force = false) => {
  if (!name || name.startsWith("-")) return Promise.resolve({ code: 1, stdout: "", stderr: "invalid branch name" });
  return exec("git", ["-C", main, "branch", force ? "-D" : "-d", name]);
};

// A worktree record's path to its `.git`, absolute: a relative one is from the record's own folder.
const RECORD = 'g=$(head -c 4096 "$f"); case $g in /*) ;; *) g=${f%/gitdir}/$g;; esac; ';
// The repository a checkout's git may write to, and its git folder, where the worktree can't claim them: its own `.git`
// folder, the repository whose record lists it, or a git folder whose core.worktree names it (a submodule). Not a git
// folder its `.git` file merely points at, which may be another checkout's. Paths compare as strings: a hard-linked
// `.git` would be the same file as another checkout's. null too when its refs or objects are links.
const COMMON = 'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) && g=$(git -C "$1" rev-parse --absolute-git-dir) && cd -P "$c" || exit 1; c=$PWD; '
  + 'for p in refs objects reftable packed-refs; do [ ! -L "$c/$p" ] || exit 1; done; [ -d "$c/refs" ] && [ -d "$c/objects" ] && [ -f "$c/HEAD" ] || exit 1; '
  + 'ok() { printf "%s\\0%s" "$c" "$1"; exit 0; }; canon() { (cd -P "${1%/*}/" 2>/dev/null && printf %s/%s "${PWD%/}" "${1##*/}"); }; t=$g; '
  + 'if [ -d "$1/.git" ] && [ ! -L "$1/.git" ]; then [ "$1/.git" -ef "$c" ] && [ "$t" -ef "$c" ] && ok "$c"; exit 1; fi; [ -f "$1/.git" ] && [ ! -L "$1/.git" ] && [ -n "$(find "$1/.git" -prune -links 1)" ] || exit 1; d=$(canon "$1/.git"); t=$(cd -P "$t" && pwd) || exit 1; '
  + `for f in "$c"/worktrees/*/gitdir; do [ -f "$f" ] || continue; ${RECORD}a=$(cd -P "\${f%/gitdir}" && pwd) && [ "$(canon "$g")" = "$d" ] && [ "$a" = "$t" ] && ok "$a"; done; `
  + '[ "$t" -ef "$c" ] && w=$(git config -f "$c/config" core.worktree) || exit 1; case $w in /*) ;; *) w=$c/$w;; esac; [ "$w" -ef "$1" ] && ok "$c"; exit 1';
// { common, gitDir } by their real paths, or null.
export async function repoOf(root) {
  const r = await inSandbox(["sh", "-c", COMMON, "sh", root], { cwd: root });
  const fields = r.code === 0 ? r.stdout.split("\0") : [], [common, gitDir] = fields;
  return fields.length === 2 && fields.every((p) => p.startsWith("/")) ? { common, gitDir } : null;
}
// A copy of the index in git folder $1 at $2, keeping its time, which git needs to notice a same-size edit made in the
// second it was written. Only a regular file of up to 1 GB; else none, and git builds it again.
export const COPY_INDEX = 'f=$1/index; if [ -n "$1" ] && [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -le 1073741824 ]; then head -c 1073741824 "$f" > "$2" && touch -r "$f" "$2"; else rm -f "$2"; fi';
// A worktree's own git folder, from its repository's record, which agents can't write. null: not listed there.
const ADMIN = 'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) && c=$(cd -P "$c" && pwd) || exit 1; for f in "$c"/worktrees/*/gitdir; do [ -f "$f" ] || continue; '
  + `${RECORD}[ "\${g%/.git}" = "$2" ] || [ "\${g%/.git}" -ef "$2" ] || continue; printf %s "\${f%/gitdir}"; exit 0; done; `
  + 'echo "Relevo can\'t find $2 in its repository\'s records, so it changed nothing" >&2; exit 1';
// Sandboxed too, allowed to change only the worktree and its git folder: without them git would delete the files and
// fail on the record, so it doesn't start.
// A folder Relevo chose, by its real path but for its last part: the sandbox matches real paths, and a link above it
// (a ~/.herdr kept elsewhere) is the person's. The last part stays, so a link there is still refused.
export async function realParent(path) {
  const r = await exec("sh", ["-c", 'd=$(cd -P "${1%/*}/" 2>/dev/null && pwd) && printf %s "${d%/}/${1##*/}"', "sh", path]);
  return r.code === 0 && r.stdout.startsWith("/") ? r.stdout : path;
}
export async function removeTree(main, path, ...flags) {
  try {
    path = await realParent(path);
    const admin = await inSandbox(["sh", "-c", ADMIN, "sh", main, path], { cwd: main });
    if (admin.code !== 0) return { code: 1, stdout: "", stderr: admin.stderr };
    const writes = [path, ...(admin.stdout ? [admin.stdout] : [])];
    return await inSandbox(["git", "worktree", "remove", ...flags, path], { cwd: main, writes, timeout: REMOVE_TIMEOUT });
  } catch (e) {
    return { code: 1, stdout: "", stderr: String(e?.message ?? e) };
  }
}
// For git a program starts outside the sandbox (gh): no hook, from a folder or the config, and no attributes, whose
// filters could run what it checks out.
// { env } for `env`, or { error } with a git that would read attributes anyway.
export async function outsideGit(clone) {
  const old = await exec("sh", ["-c", VERSION]);
  if (old.code !== 0) return { error: old.stderr.trim() || "Relevo could not read git's version" };
  const [keys, format] = await Promise.all([exec("git", ["-C", clone, ...HOOKS]), exec("git", ["-C", clone, "rev-parse", "--show-object-format"])]);
  const names = new Set(keys.stdout.split("\0").filter(Boolean).map((k) => k.slice(5, k.lastIndexOf("."))));
  const pairs = [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ...[...names].map((n) => [`hook.${n}.enabled`, "false"])];
  const attrs = NO_ATTRS[format.stdout.trim() === "sha256" ? "sha256" : "sha1"];
  return { env: [`GIT_CONFIG_COUNT=${pairs.length}`, ...pairs.flatMap(([k, v], i) => [`GIT_CONFIG_KEY_${i}=${k}`, `GIT_CONFIG_VALUE_${i}=${v}`]), `GIT_ATTR_SOURCE=${attrs}`] };
}

// Never forced: git keeps a worktree with changes, and -d keeps a branch with unmerged commits. A branch whose
// tip is the PR head that merged goes with -D, since a squash or rebase merge leaves it looking unmerged.
export async function removeWorktree(w, merged = null, { log = null, forceBranch = false, silent = false } = {}) {
  const r = await runRemoval(
    "remove-worktree",
    { main: w.main, path: w.path, branch: w.branch ?? null, merged, forceBranch, silent },
    { log, fallback: "git worktree remove failed", branch: w.branch, silent },
  );
  return r.ok ? null : r.error;
}

// Where a branch is checked out: the clone itself or one of its worktrees; null when nowhere.
export async function checkoutOf(clone, branch) {
  const out = (await exec("git", ["-C", clone, "worktree", "list", "--porcelain"])).stdout;
  let path = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

// When each checkout was last used: path -> seconds (newest of its last commit, index and HEAD).
export async function touchedAt(paths) {
  if (!paths.length) return new Map();
  const out = (await inSandbox(["sh", "-c", TOUCHED, "sh", ...paths])).stdout;
  return new Map(out.split("\n").filter(Boolean).map((l) => {
    const [path, at] = l.split("\t");
    return [path, Number(at) || 0];
  }));
}
