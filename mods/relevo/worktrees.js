import { exec, home, notify, spaces, panes } from "herdr";
import { REPOS_ROOT as ROOT } from "./config.js";
import { mergedByHead } from "./lib/github.js";
import { GIT_READ, githubRepo, withoutLogin } from "./lib/git.js";
import { NO_ATTRS, refusal, sandbox } from "./lib/trusted-git.js";
import { openTaskIn } from "./lib/run-folder.js";
import { groupOf, justUsed } from "./lib/trees.js";
import { readRunState } from "./runtime-cli.js";

// Every linked worktree of the clones in ROOT, as "<main>\t<porcelain line>".
const LIST = 'for d in "$1"/*/; do [ -d "$d.git" ] || continue; git -C "$d" worktree list --porcelain 2>/dev/null | awk -v d="${d%/}" \'{ print d "\t" $0 }\'; done';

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

export async function scanWorktrees(force = false) {
  const list = parse((await exec("sh", ["-c", LIST, "sh", `${home()}/${ROOT}`])).stdout);
  // macOS keeps the Trash unreadable, so a worktree there can only be forgotten, like one whose folder is gone.
  for (const w of list) w.gone = w.missing ? "folder is gone" : w.path.startsWith(`${home()}/.Trash/`) ? "in the Trash" : null;
  const spaceList = spaces();
  const open = new Set([...spaceList.map((s) => s.folder), ...panes().map((p) => p.cwd)].filter(Boolean));
  const merged = {};
  for (const main of new Set(list.map((w) => w.main))) merged[main] = await mergedBranches(main, force);
  const touched = new Map((await inSandbox(["sh", "-c", TOUCHED, "sh", ...list.filter((w) => !w.gone).map((w) => w.path)])).stdout
    .split("\n").filter(Boolean).map((l) => l.split("\t")));
  for (const w of list) {
    w.at = Number(touched.get(w.path)) || 0;
    w.repo = w.main.split("/").pop();
    w.name = w.path.split("/").pop();
    w.space = spaceList.find((s) => !s.machine && s.folder === w.path)?.id ?? null;
    w.open = [...open].some((p) => p === w.path || p.startsWith(`${w.path}/`));
    w.merged = Boolean(w.branch && merged[w.main].has(w.branch));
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
  const head = await exec("git", [...GIT_READ, "-C", main, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  let base = head.code === 0 ? head.stdout.trim() : "";
  for (const name of ["origin/main", "origin/master"]) {
    if (base) break;
    if ((await exec("git", [...GIT_READ, "-C", main, "rev-parse", "-q", "--verify", name])).code === 0) base = name;
  }
  if (base) baseOf.set(main, base);
  return base;
}

// What removing this worktree would lose. Anything unreadable counts as work.
export async function treeState(w) {
  try {
    const git = (args) => inTree(w, "git", ...args);
    const base = await baseBranch(w.main);
    const status = await statusOf(w), pushed = await git(["rev-list", "--count", "HEAD", "--not", "--remotes"]);
    const cherry = base ? await git(["cherry", base, "HEAD"]) : { code: 1 }, ignored = await ignoredFiles(w);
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
    // A space's own terminals close with it; any other would lose its folder.
    if (here.some((p) => !own.has(p.tab))) return { error: "open in a terminal" };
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

// git's record of a worktree that is gone or in the Trash, removed the way `git worktree prune` would; its files
// stay where they are. Its branch goes only with -d.
const FORGET = 'for a in "$1"/*/; do [ "$(cat "$a/gitdir" 2>/dev/null)" = "$2" ] && exec rm -rf "${a%/}"; done; echo "git has no record of it" >&2; exit 1';
export async function forgetWorktree(w) {
  const common = await exec("git", ["-C", w.main, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) return "could not read the repo";
  const r = await exec("sh", ["-c", FORGET, "sh", `${common.stdout.trim()}/worktrees`, `${w.path}/.git`]);
  if (r.code !== 0) return r.stderr.trim().split("\n")[0] || "could not forget it";
  if (w.branch) {
    const b = await deleteLocalBranch(w.main, w.branch);
    if (b.code !== 0) notify({ title: `Kept branch ${w.branch}`, body: b.stderr.trim().split("\n")[0], level: "warning" });
  }
  return null;
}

// Every local branch delete goes through here. -d unless the caller proved the branch can't hold work git still needs.
export const deleteLocalBranch = (main, name, force = false) => {
  if (!name || name.startsWith("-")) return Promise.resolve({ code: 1, stdout: "", stderr: "invalid branch name" });
  return exec("git", ["-C", main, "branch", force ? "-D" : "-d", name]);
};

// A build folder of many GB takes git longer than exec's 30 s default to delete.
export const REMOVE_TIMEOUT = 600_000;

// The repository a checkout's git may write to: its own `.git` folder, or the one whose record lists this worktree
// (a submodule's names it as its work tree). null when they disagree or its refs or objects are links.
const COMMON = 'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) && g=$(git -C "$1" rev-parse --absolute-git-dir) && cd -P "$c" || exit 1; c=$PWD; '
  + 'for p in refs objects reftable packed-refs; do [ ! -L "$c/$p" ] || exit 1; done; [ -d "$c/refs" ] && [ -d "$c/objects" ] || exit 1; '
  + 'if [ -d "$1/.git" ] && [ ! -L "$1/.git" ]; then [ "$1/.git" -ef "$c" ] && [ "$g" -ef "$c" ] && printf %s "$c"; exit; fi; '
  + 'for f in "$c"/worktrees/*/gitdir; do [ -f "$f" ] && [ "$(head -c 4096 "$f")" -ef "$1/.git" ] && [ "${f%/gitdir}" -ef "$g" ] && { printf %s "$c"; exit; }; done; '
  + 'w=$(git config -f "$c/config" core.worktree) && [ "$g" -ef "$c" ] && case $w in /*) ;; *) w=$c/$w;; esac && [ "$w" -ef "$1" ] && printf %s "$c"';
export async function commonOf(root) {
  const r = await inSandbox(["sh", "-c", COMMON, "sh", root], { cwd: root });
  return r.code === 0 && r.stdout.startsWith("/") ? r.stdout : null;
}
// A worktree's own git folder, from its repository's record, which agents can't write. null: not listed there.
const ADMIN = 'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) || exit 1; for f in "$c"/worktrees/*/gitdir; do [ -f "$f" ] || continue; '
  + 'g=$(head -c 4096 "$f"); [ "${g%/.git}" = "$2" ] || [ "${g%/.git}" -ef "$2" ] || continue; printf %s "${f%/gitdir}"; exit 0; done; exit 1';
const adminOf = async (main, path) => {
  const r = await inSandbox(["sh", "-c", ADMIN, "sh", main, path], { cwd: main });
  return r.code === 0 && r.stdout ? r.stdout : null;
};
// Sandboxed too, allowed to change only the worktree and its git folder.
export async function removeTree(main, path, ...flags) {
  const writes = [path, await adminOf(main, path)].filter(Boolean);
  return inSandbox(["git", "worktree", "remove", ...flags, path], { cwd: main, writes, timeout: REMOVE_TIMEOUT })
    .catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
}
// For git a program starts outside the sandbox (gh): no hook, from a folder or the config, and no attributes, whose
// filters could run what it checks out.
export async function outsideGit(clone) {
  const keys = (await exec("git", ["-C", clone, "config", "--name-only", "--get-regexp", "^hook\\..*\\.(command|event)$"])).stdout.split("\n").filter(Boolean);
  const pairs = [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ...new Set(keys.map((k) => k.slice(5, k.lastIndexOf("."))))].map((p) => (Array.isArray(p) ? p : [`hook.${p}.enabled`, "false"]));
  return [`GIT_CONFIG_COUNT=${pairs.length}`, ...pairs.flatMap(([k, v], i) => [`GIT_CONFIG_KEY_${i}=${k}`, `GIT_CONFIG_VALUE_${i}=${v}`]), `GIT_ATTR_SOURCE=${NO_ATTRS}`];
}

// Never forced: git keeps a worktree with changes, and -d keeps a branch with unmerged commits. A branch whose
// tip is the PR head that merged goes with -D, since a squash or rebase merge leaves it looking unmerged.
export async function removeWorktree(w, merged = null) {
  const r = await removeTree(w.main, w.path);
  if (r.code !== 0) return r.stderr.trim().split("\n")[0] || "git worktree remove failed";
  if (w.branch) {
    const tip = merged ? (await exec("git", ["-C", w.main, "rev-parse", `refs/heads/${w.branch}`])).stdout.trim() : "";
    const b = await deleteLocalBranch(w.main, w.branch, Boolean(tip) && tip === merged);
    if (b.code !== 0) notify({ title: `Kept branch ${w.branch}`, body: b.stderr.trim().split("\n")[0], level: "warning" });
  }
  return null;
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
