// One folder's git: its repo, branch, ahead/behind and how many files changed. null: not a repo.
import { exec } from "herdr";
import { READ, STATUS_ARGS, parsePorcelainV2, isNotGitRepoError, buildGitRecord } from "./lib/git.js";

export { READ, parsePorcelainV2 };

const lines = (r) => r.stdout.replace(/\n$/, "");

export async function readGit(cwd, on = null, known = null) {
  const git = (...args) => exec("git", [...READ, ...args], { cwd, on });
  // Known repo refreshes run a single git status call instead of 5 subprocesses.
  if (known?.top && known?.gitDir) {
    const status = await git(...STATUS_ARGS);
    if (status.code !== 0) {
      if (isNotGitRepoError(status.stderr)) return null;
      throw Error("git did not answer");
    }
    return { ...known, ...parsePorcelainV2(status.stdout) };
  }
  // Two rev-parse reads on first discovery: a folder name may itself contain a newline.
  const [top, common, status] = await Promise.all([
    git("rev-parse", "--path-format=absolute", "--show-toplevel"),
    git("rev-parse", "--path-format=absolute", "--git-common-dir"),
    git(...STATUS_ARGS),
  ]);
  if (top.code !== 0 || common.code !== 0) {
    // Only git's own "no" means no repo; anything else is asked again later.
    if (isNotGitRepoError(top.code !== 0 ? top.stderr : common.stderr)) return null;
    throw Error("git did not answer");
  }
  const root = lines(top), repo = lines(common);
  const parsed = status.code === 0 ? parsePorcelainV2(status.stdout) : { branch: null, ahead: 0, behind: 0, changed: 0 };
  return buildGitRecord({ root, repo, on, parsed });
}
