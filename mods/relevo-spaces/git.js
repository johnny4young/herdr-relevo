// One folder's git: its repo, branch, ahead/behind and how many files changed. null: not a repo.
import { exec } from "herdr";
import { refusal, sandbox } from "./trusted-git.js";
import { parsePorcelainV2 } from "./lib/porcelain.js";

export { parsePorcelainV2 };

const run = sandbox(exec);

const base = (path) => path.replace(/\/+$/, "").split("/").pop();
const lines = (r) => r.stdout.replace(/\n$/, "");

export async function readGit(cwd, on = null, known = null) {
  const git = (...args) => run(["git", ...args], { cwd, on });
  const untrusted = (why) => ({ name: null, top: cwd, repo: JSON.stringify([on, cwd]), gitDir: null, linked: false, ...known, branch: null, ahead: 0, behind: 0, changed: 0, refused: why });
  const statusArgs = ["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=all"];
  // Known repo refreshes run a single git status call instead of 5 subprocesses.
  if (known?.top && known?.gitDir) {
    const status = await git(...statusArgs), { refused: _, ...kept } = known;
    if (refusal(status)) return untrusted(refusal(status));
    if (status.code !== 0) {
      if (/not a git repository/i.test(status.stderr ?? "")) return null;
      throw Error("git did not answer");
    }
    return { ...kept, ...parsePorcelainV2(status.stdout) };
  }
  // Two rev-parse reads on first discovery: a folder name may itself contain a newline.
  const [top, common, status] = await Promise.all([
    git("rev-parse", "--path-format=absolute", "--show-toplevel"),
    git("rev-parse", "--path-format=absolute", "--git-common-dir"),
    git(...statusArgs),
  ]);
  if (refusal(top) ?? refusal(status)) return untrusted(refusal(top) ?? refusal(status));
  if (top.code !== 0 || common.code !== 0) {
    // Only git's own "no" means no repo; anything else is asked again later.
    if (/not a git repository/i.test(top.code !== 0 ? top.stderr : common.stderr)) return null;
    throw Error("git did not answer");
  }
  const root = lines(top), repo = lines(common);
  const parsed = status.code === 0 ? parsePorcelainV2(status.stdout) : { branch: null, ahead: 0, behind: 0, changed: 0 };
  return {
    name: repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, ""),
    ...parsed,
    top: root, repo: JSON.stringify([on, repo]), gitDir: repo, linked: repo !== `${root}/.git`,
  };
}
