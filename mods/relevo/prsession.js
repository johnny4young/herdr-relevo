// A new agent on a PR in its own worktree, and the skill usage the PR menu ranks by.
import { exec, home, run, spaces, notify } from "herdr";
import { accountOf, claudeAccounts, launchArgv } from "./accounts.js";
import { HOOKS_OFF, checkoutOf, removeTree } from "./worktrees.js";
import { parseUses, worktreePath, localBranch, checkoutArgs, sessionPrompt, sessionSpaceName } from "./lib/prmenu.js";

const HOUR = 3600 * 1000;
let uses = null;

// How often each slash command was typed in any account's Claude history, read at most once an hour.
export async function skillUses() {
  if (uses && Date.now() - uses.at < HOUR) return uses.counts;
  const files = [...new Set(claudeAccounts().map((a) => `${home()}/${a.claudeDir}/history.jsonl`))];
  const r = await exec("sh", ["-c", 'for f; do [ -f "$f" ] && grep -oE \'"display":"/[A-Za-z0-9:._-]+\' "$f"; done | sort | uniq -c', "sh", ...files]);
  uses = { at: Date.now(), counts: parseUses(r.stdout) };
  return uses.counts;
}

// The PR's branch in a new worktree (or the checkout it already has), then the account's agent there.
// gh pr checkout fetches the branch, forks included. Resolves to an error message, or null.
// Never for someone else's fork: an agent there could run its code, and no launch flag makes that safe.
// `prompt` and `tab` replace the get-familiar prompt and the account-lettered tab name.
export async function openPrSession(pr, clone, account, { prompt = null, tab: name = null, purpose = null } = {}) {
  if (pr.untrusted) return "Someone else's fork: check it out yourself";
  const branch = localBranch(pr);
  let path = await checkoutOf(clone, branch);
  if (!path) {
    path = worktreePath(home(), pr.repo, branch);
    if ((await exec("test", ["-e", path])).code === 0) return `${path} already exists`;
    const add = await exec("git", ["-C", clone, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", path]);
    if (add.code !== 0) return add.stderr.trim().split("\n").pop() || "git worktree add failed";
    // The worktree's .git is the one just made, and gh's own git starts no hook the pull request brings.
    const co = await exec("env", [...HOOKS_OFF, "gh", ...checkoutArgs(pr)], { cwd: path });
    if (co.code !== 0) {
      await removeTree(clone, path, "--force");
      return co.stderr.trim().split("\n").pop() || "gh pr checkout failed";
    }
  } else notify({ title: `${branch} is already checked out`, body: path, level: "info", timeout: 3000 });
  const argv = launchArgv(account, prompt ?? sessionPrompt(pr)), tab = name ?? `${pr.repo.split("/").pop()}#${pr.number} · ${accountOf(account).letter}`;
  // Unnamed, like the worktree mod's spaces, so it follows the folder and nests under the repo.
  const space = spaces().find((s) => !s.machine && s.folder === path);
  if (space) run("tab.new", { space: space.id, name: tab, folder: path, argv });
  else run("space.new", { name: sessionSpaceName(pr, purpose), folder: path, tab, argv, machine: "" });
  return null;
}
