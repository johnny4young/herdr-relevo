// Removing a worktree or a branch, over `exec` as a mod or the runtime has it. A view that closes stops waiting for
// what it started, so runtime/cli.mjs runs `remove` whole: the folder, its line in deletions.log and its branch.
import { OFFLINE, gitOutside, gitRead } from "./git.js";
import { RECORD, snapshots } from "./snapshot-tree.js";
import { configHooks, hooksOff, refusal, sandbox } from "./trusted-git.js";
import { codexWorktreeHomes, codexWorktreeParent } from "./codex-home.js";

// A build folder of many GB takes git longer than exec's 30 s default to delete.
export const REMOVE_TIMEOUT = 600_000;

// A worktree's own git folder, from its repository's record, which agents can't write. null: not listed there.
const ADMIN = 'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) && c=$(cd -P "$c" && pwd) || exit 1; for f in "$c"/worktrees/*/gitdir; do [ -f "$f" ] || continue; '
  + `${RECORD}[ "\${g%/.git}" = "$2" ] || [ "\${g%/.git}" -ef "$2" ] || continue; printf %s "\${f%/gitdir}"; exit 0; done; `
  + 'echo "Relevo can\'t find $2 in its repository\'s records, so it changed nothing" >&2; exit 1';
// git's record of a worktree that is gone or in the Trash, removed the way `git worktree prune` would; its files
// stay where they are.
const FORGET = 'for a in "$1"/*/; do [ "$(cat "$a/gitdir" 2>/dev/null)" = "$2" ] && exec rm -rf "${a%/}"; done; echo "git has no record of it" >&2; exit 1';
// The line comes in a private file beside the log: it can name every ignored file that goes.
export const STAGE = 'umask 077; mkdir -p "$1" && find "$1" -maxdepth 1 -name ".deletion.*" -mtime +0 -delete; mktemp "$1/.deletion.XXXXXX"';
// A log that can't be written leaves its line beside it, as deletions.log.XXXXXX: nothing else records what went.
// The view writes the line as the process starts, so it may take a moment more: whole, it ends in a line break.
const LOG = 'umask 077; n=0; until [ -s "$1" ] && [ -z "$(tail -c 1 "$1")" ]; do [ $n -lt 50 ] || exit 1; n=$((n+1)); sleep 0.1; done; cat "$1" >> "${1%/*}/deletions.log" || { mv "$1" "${1%/*}/deletions.log${1##*/.deletion}"; exit 1; }';

export function removals(exec, inSandbox = sandbox(exec), { codexHomes = () => codexWorktreeHomes(), anchored = false } = {}) {
  const failed = (e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) });

  // A folder Relevo chose, by its real path but for its last part: the sandbox matches real paths, and a link above it
  // (a ~/.herdr kept elsewhere) is the person's. The last part stays, so a link there is still refused.
  async function realParent(path) {
    const r = await exec("sh", ["-c", 'd=$(cd -P "${1%/*}/" 2>/dev/null && pwd) && printf %s "${d%/}/${1##*/}"', "sh", path]);
    return r.code === 0 && r.stdout.startsWith("/") ? r.stdout : path;
  }

  // Sandboxed too, allowed to change only the worktree and its git folder: without them git would delete the files and
  // fail on the record, so it doesn't start.
  async function removeTree(main, path, ...flags) {
    try {
      path = await realParent(path);
      const admin = await inSandbox(["sh", "-c", ADMIN, "sh", main, path], { cwd: main });
      if (admin.code !== 0) return { code: 1, stdout: "", stderr: admin.stderr };
      const writes = [path, ...(admin.stdout ? [admin.stdout] : [])];
      return await inSandbox(["git", "worktree", "remove", ...flags, path], { cwd: main, writes, timeout: REMOVE_TIMEOUT });
    } catch (e) {
      return failed(e);
    }
  }

  async function forget(main, path) {
    const common = await exec(...gitRead("-C", main, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    if (common.code !== 0) return failed("could not read the repo");
    return exec("sh", ["-c", FORGET, "sh", `${common.stdout.trim()}/worktrees`, `${path}/.git`]);
  }

  // Every local branch delete goes through here. -d unless the caller proved the branch can't hold work git still needs.
  // `hooks`: the config's, when the caller read them before a step it can't undo.
  async function deleteLocalBranch(main, name, force = false, hooks = null) {
    if (!name || name.startsWith("-")) return failed("invalid branch name");
    hooks ??= await configHooks(exec, main);
    if (hooks.error) return failed(hooks.error);
    const off = hooksOff(hooks.out);
    return exec(...gitOutside([...OFFLINE, ...(off ? [`GIT_CONFIG_PARAMETERS=${off}`] : [])], "-C", main, "branch", force ? "-D" : "-d", name));
  }
  const refOf = (main, name) => exec(...gitRead("-C", main, "rev-parse", "-q", "--verify", `refs/heads/${name}`));
  const tipOf = async (main, name) => (await refOf(main, name)).stdout.trim();

  // `how`: "remove" (never forced), "delete" (all of it), "forget" (only git's record), "cancel" (a start's worktree,
  // its branch even when the folder won't go) or "branch". `tip` and `tree`: the commit
  // and the files a forced delete must still find.
  async function remove({ how, main, path, branch, tip = null, tree = null, line = null }) {
    try {
      const hooks = branch ? await configHooks(exec, main) : null;
      if (hooks?.error) throw Error(hooks.error);
      if (how === "branch" && await tipOf(main, branch) !== tip) throw Error("changed, look again");
      if (how === "delete" && tree) {
        const now = await snapshots(exec, inSandbox).treeOf({ path });
        if (now.tree !== tree) throw Error(now.error || "its files changed, look again");
      }
      // The line for deletions.log names `tip`: a commit made since would be in no record.
      if (how === "delete" && tip) {
        const head = await inSandbox(["git", "rev-parse", "HEAD"], { cwd: path });
        if (head.stdout.trim() !== tip || (branch && await tipOf(main, branch) !== tip)) throw Error(refusal(head) || "changed, look again");
      }
      const gone = how === "branch" ? await deleteLocalBranch(main, branch, true, hooks)
        : how === "forget" ? await forget(main, path) : await removeTree(main, path, ...(how === "delete" ? ["--force"] : []));
      if (gone.code !== 0 && how !== "cancel") throw Error(refusal(gone) || gone.stderr.trim().split("\n")[0] || "git could not remove it");
      const logged = Boolean(line) && (await exec("sh", ["-c", LOG, "sh", line]).catch(failed)).code === 0;
      if (how === "branch") return { logged, said: gone.stdout.trim() };
      const markers = typeof codexHomes === "function" ? codexHomes() : codexHomes;
      const parent = how === "delete" ? codexWorktreeParent(path, markers, { anchored }) : null;
      if (parent) await exec("rmdir", [parent]);
      if (!branch) return { logged };
      // A squash or rebase merge leaves a branch looking unmerged: one still at the head that merged goes with -D.
      const all = how === "delete" || how === "cancel", merged = !all && tip && await tipOf(main, branch) === tip;
      const b = await deleteLocalBranch(main, branch, all || Boolean(merged), hooks);
      // 1: there is no such branch.
      const left = b.code !== 0 && (await refOf(main, branch)).code !== 1;
      return { logged, ...(left ? { kept: b.stderr.trim().split("\n")[0] } : {}) };
    } finally {
      if (line) await exec("rm", ["-f", line]).catch(() => null);
    }
  }

  return { realParent, removeTree, deleteLocalBranch, remove };
}
