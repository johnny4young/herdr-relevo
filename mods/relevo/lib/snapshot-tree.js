// What a worktree's files are now, as the tree they would commit to, over `exec` as a mod or the runtime has it.
import { refusal, sandbox } from "./trusted-git.js";

// A worktree record's path to its `.git`, absolute: a relative one is from the record's own folder.
export const RECORD = 'g=$(head -c 4096 "$f"); case $g in /*) ;; *) g=${f%/gitdir}/$g;; esac; ';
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
// A copy of the index in git folder $1 at $2, keeping its time, which git needs to notice a same-size edit made in the
// second it was written. Only a regular file of up to 1 GB; else none, and git builds it again.
export const COPY_INDEX = 'f=$1/index; if [ -n "$1" ] && [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -le 1073741824 ]; then head -c 1073741824 "$f" > "$2" && touch -r "$f" "$2"; else rm -f "$2"; fi';
export const line = (r) => (r.code === 0 ? r.stdout.trim() : "");

export function snapshots(exec, inSandbox = sandbox(exec)) {
  // { common, gitDir } by their real paths, or null.
  async function repoOf(root) {
    const r = await inSandbox(["sh", "-c", COMMON, "sh", root], { cwd: root });
    const fields = r.code === 0 ? r.stdout.split("\0") : [], [common, gitDir] = fields;
    return fields.length === 2 && fields.every((p) => p.startsWith("/")) ? { common, gitDir } : null;
  }

  // Adding files runs filters and starts git in submodules, so it is sandboxed: through a scratch index, allowed to
  // change only `writes` and the repository's objects.
  const withIndex = (w, index, args, writes = []) => inSandbox(["sh", "-c", 'export GIT_INDEX_FILE="$1"; shift; git "$@"', "sh", index, ...args],
    { cwd: w.path, writes: [index.replace(/\/[^/]*$/, ""), ...(w.objects ? [w.objects] : []), ...writes] });

  async function tempDir() {
    return line(await exec("sh", ["-c", 'd=$(mktemp -d "${TMPDIR:-/tmp}/relevo-tree.XXXXXX") && cd -P "$d" && pwd']));
  }
  const dropDir = (dir) => (dir ? exec("rm", ["-rf", "--", dir]) : null);

  // The tree this worktree would commit to, through a copy of its index so the real one isn't touched.
  async function workingTree(w, dir) {
    const found = await inSandbox(["git", "rev-parse", "--absolute-git-dir"], { cwd: w.path });
    if (!line(found)) return { error: refusal(found) ?? "could not check its files" };
    const repo = await repoOf(w.path), index = `${dir}/index`;
    w = { ...w, objects: repo && `${repo.common}/objects` };
    await exec("sh", ["-c", COPY_INDEX, "sh", repo?.gitDir ?? "", index]);
    if ((await withIndex(w, index, ["add", "-A"])).code !== 0) return { error: "could not read its files" };
    const stage = await withIndex(w, index, ["ls-files", "--stage", "-v"]);
    const rows = stage.stdout.split("\n").filter(Boolean);
    if (rows.some((l) => /^\S+ 160000 /.test(l))) return { error: "holds a repo" };
    if (rows.some((l) => /^[Sa-z]/.test(l))) return { error: "has files git skips" };
    const tree = line(await withIndex(w, index, ["write-tree"]));
    return tree ? { tree, index, w } : { error: "could not read its files" };
  }

  // The same, by itself: { tree } or { error }.
  async function treeOf(w) {
    const dir = await tempDir();
    try {
      const { tree, error } = await workingTree(w, dir);
      return error ? { error } : { tree };
    } finally {
      await dropDir(dir);
    }
  }

  return { repoOf, withIndex, tempDir, dropDir, workingTree, treeOf };
}
