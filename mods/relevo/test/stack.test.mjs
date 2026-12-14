import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as nodeExecFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import { detectMergedBase, isPermanentBranch, isStackedPR, restackNotice } from "../lib/stack.js";
import { restackBranch } from "../runtime/stack.mjs";
import { QUIET } from "../runtime/worktree.mjs";

const execFile = promisify(nodeExecFile);
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

async function runRealGit(cwd, args) {
  try {
    const res = await execFile("git", ["-C", cwd, ...QUIET, ...args], { env: GIT_ENV, encoding: "utf8" });
    return { code: 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } catch (e) {
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
  }
}

function setupStackedRepo(dir, { conflict = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "base.txt"), "v1\n");
  fs.writeFileSync(path.join(dir, "shared.txt"), "line1\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "initial"]);

  // Parent feature branch feat/parent
  git(dir, ["checkout", "-q", "-b", "feat/parent"]);
  fs.writeFileSync(path.join(dir, "parent.txt"), "parent work 1\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "parent commit 1"]);
  fs.writeFileSync(path.join(dir, "parent.txt"), "parent work 2\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "parent commit 2"]);
  const parentTip = git(dir, ["rev-parse", "HEAD"]);

  // Child stacked branch feat/child on top of feat/parent
  git(dir, ["checkout", "-q", "-b", "feat/child"]);
  if (conflict) {
    fs.writeFileSync(path.join(dir, "shared.txt"), "child edit\n");
  } else {
    fs.writeFileSync(path.join(dir, "child.txt"), "child work\n");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "child commit"]);

  // Squash-merge feat/parent into main and delete feat/parent
  git(dir, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(dir, "parent.txt"), "parent work 2\n");
  if (conflict) fs.writeFileSync(path.join(dir, "shared.txt"), "main conflicting edit\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "feat: parent (#10)"]);
  git(dir, ["branch", "-D", "feat/parent"]);

  return { parentTip };
}

function setupStackedWithRemote(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const bareDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(bareDir, { recursive: true });
  git(bareDir, ["init", "--bare", "-q", "-b", "main"]);
  const { parentTip } = setupStackedRepo(repoDir, { conflict: false });
  git(repoDir, ["remote", "add", "origin", bareDir]);
  git(repoDir, ["push", "-q", "origin", "main", "feat/child"]);
  return { root, bareDir, repoDir, parentTip };
}

test("detectMergedBase ignores permanent branches and still-existing remote branches", () => {
  assert.equal(isPermanentBranch("develop"), true);
  assert.equal(isPermanentBranch("release/2.0"), true);
  assert.equal(isPermanentBranch("feat/parent"), false);

  const pr = { number: 11, headRefName: "feat/child", baseRefName: "feat/parent", isDraft: false, isCrossRepository: false };
  assert.equal(isStackedPR(pr), true);
  assert.equal(isStackedPR({ ...pr, baseRefName: "develop" }), false);
  assert.equal(isStackedPR({ ...pr, baseRefName: "trunk" }, "trunk"), false);

  const mergedParent = [{ number: 10, state: "MERGED", headRefName: "feat/parent", baseRefName: "main", headRefOid: "a".repeat(40), isCrossRepository: false }];
  assert.equal(detectMergedBase({ pr, basePRs: mergedParent, remoteBaseExists: true }), null);
  // Newest PR closed without merging overrides an older merged PR with the same branch name.
  assert.equal(detectMergedBase({ pr, basePRs: [{ number: 12, state: "CLOSED", headRefName: "feat/parent", baseRefName: "main" }, ...mergedParent], remoteBaseExists: false }), null);
  assert.deepEqual(detectMergedBase({ pr, basePRs: mergedParent, remoteBaseExists: false }), {
    from: "feat/parent", into: "main", tip: "a".repeat(40), prNumber: 10,
  });
});

test("restackNotice reports distinct warnings when local branch is left unchanged", () => {
  const move = { from: "feat/parent", into: "main" };
  const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

  const clean = restackNotice("app #11", move, { ok: true, rebased: sha });
  assert.equal(clean.level, "success");
  assert.equal(clean.body, "Rebased cleanly (a1b2c3d)");

  const skippedWt = restackNotice("app #11", move, {
    ok: true,
    rebased: sha,
    localSkipped: "checked-out-elsewhere",
    localWorktree: "/tmp/wt-child",
  });
  assert.equal(skippedWt.level, "warning");
  assert.match(skippedWt.body, /Rebased remotely \(a1b2c3d\)/);
  assert.match(skippedWt.body, /local branch left unchanged/);
  assert.match(skippedWt.body, /\/tmp\/wt-child/);

  const skippedMoved = restackNotice("app #11", move, { ok: true, rebased: sha, localSkipped: "local-moved" });
  assert.equal(skippedMoved.level, "warning");
  assert.match(skippedMoved.body, /moved during restack/);

  const skippedAndPrErr = restackNotice("app #11", move, {
    ok: true,
    rebased: sha,
    localSkipped: "checked-out-elsewhere",
    prError: "API 500",
  });
  assert.equal(skippedAndPrErr.level, "warning");
  assert.match(skippedAndPrErr.body, /checked out in a worktree/);
  assert.match(skippedAndPrErr.body, /API 500/);

  const prErrOnly = restackNotice("app #11", move, { ok: true, rebased: sha, prError: "API 500" });
  assert.equal(prErrOnly.level, "warning");
  assert.equal(prErrOnly.body, "Rebased, but: API 500");

  const skippedFallback = restackNotice("app #11", move, { ok: true, rebased: sha, localSkipped: "worktree-check-failed" });
  assert.equal(skippedFallback.level, "warning");
  assert.equal(skippedFallback.body, "Rebased remotely (a1b2c3d); local branch left unchanged");

  const conflict = restackNotice("app #11", move, { ok: false, conflict: ["a.js", "b.js"] });
  assert.equal(conflict.level, "warning");
  assert.equal(conflict.title, "Restack conflict · app #11");
  assert.match(conflict.body, /a\.js, b\.js/);

  const aborted = restackNotice("app #11", move, {
    ok: false,
    todo: "feat/child has unpushed local commits; push them or restack manually",
  });
  assert.equal(aborted.level, "warning");
  assert.equal(aborted.title, "Could not restack · app #11");
  assert.match(aborted.body, /unpushed local commits/);
});

test("restackBranch cleanly rebases only child commits onto squash-merged main and retargets PR", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-stack-ok-")));
  try {
    const { parentTip } = setupStackedRepo(tmp, { conflict: false });

    const ghCalls = [];
    const res = await restackBranch({
      repoDir: tmp,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.fork, parentTip);
    assert.equal(res.localSkipped, undefined);
    assert.equal(ghCalls.length, 1);
    assert.deepEqual(ghCalls[0], ["pr", "edit", "11", "--repo", "acme/app", "--base", "main"]);

    // Only the 1 child commit should sit above main (parent commits were NOT replayed).
    const count = Number(git(tmp, ["rev-list", "--count", "main..feat/child"]));
    assert.equal(count, 1);
    assert.equal(git(tmp, ["log", "-1", "--format=%s", "feat/child"]), "child commit");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("restackBranch aborts cleanly on conflict without retargeting PR", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-stack-conflict-")));
  try {
    const { parentTip } = setupStackedRepo(tmp, { conflict: true });
    const beforeHead = git(tmp, ["rev-parse", "feat/child"]);
    const ghCalls = [];

    const res = await restackBranch({
      repoDir: tmp,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, false);
    assert.equal(res.retargeted, false);
    assert.equal(ghCalls.length, 0, "PR must not be retargeted when rebase conflicts");
    assert.ok(res.conflict.includes("shared.txt"));
    assert.equal(git(tmp, ["rev-parse", "feat/child"]), beforeHead, "rebase --abort must restore original HEAD");
    assert.equal(fs.existsSync(path.join(tmp, ".git", "rebase-merge")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("restackBranch aborts early without pushing when local branch has unpushed commits", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-unpushed-");
  try {
    const remoteBefore = git(bareDir, ["rev-parse", "refs/heads/feat/child"]);
    // Add a local unpushed commit on feat/child.
    git(repoDir, ["checkout", "-q", "feat/child"]);
    fs.writeFileSync(path.join(repoDir, "local-only.txt"), "unpushed work\n");
    git(repoDir, ["add", "local-only.txt"]);
    git(repoDir, ["commit", "--no-verify", "-q", "-m", "unpushed local commit"]);
    const localBefore = git(repoDir, ["rev-parse", "feat/child"]);
    git(repoDir, ["checkout", "-q", "main"]);

    const gitCalls = [];
    const ghCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: async (cwd, args) => {
        gitCalls.push(args);
        return runRealGit(cwd, args);
      },
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, false);
    assert.equal(res.retargeted, false);
    assert.match(res.todo, /unpushed local commits/);
    assert.equal(ghCalls.length, 0, "PR must not be retargeted when unpushed commits exist");
    assert.equal(gitCalls.some((a) => a[0] === "worktree" && a[1] === "add"), false, "must abort before creating temp worktree");
    assert.equal(gitCalls.some((a) => a[0] === "push"), false, "must not push");
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), localBefore, "local commit must be preserved");
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), remoteBefore, "remote branch must stay untouched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch pushes and retargets without moving local ref when branch is checked out in a second worktree", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-wt2-");
  try {
    const wt2 = path.join(root, "wt-child");
    git(repoDir, ["worktree", "add", "-q", wt2, "feat/child"]);
    const wt2Real = fs.realpathSync(wt2);
    const localBefore = git(repoDir, ["rev-parse", "refs/heads/feat/child"]);

    const ghCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, "checked-out-elsewhere");
    assert.equal(res.localWorktree, wt2Real);
    assert.equal(ghCalls.length, 1);

    // Remote received the cleanly rebased commit.
    const remoteAfter = git(bareDir, ["rev-parse", "refs/heads/feat/child"]);
    assert.equal(remoteAfter, res.rebased);
    assert.notEqual(remoteAfter, localBefore);
    assert.equal(Number(git(bareDir, ["rev-list", "--count", "refs/heads/main..refs/heads/feat/child"])), 1);

    // Local ref and second worktree stayed untouched and consistent.
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), localBefore);
    assert.equal(git(wt2, ["rev-parse", "HEAD"]), localBefore);
    assert.equal(git(wt2, ["status", "--porcelain"]), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch skips moving local ref when branch is checked out in main clone with a remote", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-main-wt-");
  try {
    git(repoDir, ["checkout", "-q", "feat/child"]);
    const localBefore = git(repoDir, ["rev-parse", "refs/heads/feat/child"]);

    const ghCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, "checked-out-elsewhere");
    assert.equal(res.localWorktree, fs.realpathSync(repoDir));
    assert.equal(ghCalls.length, 1);
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), localBefore);
    assert.equal(git(repoDir, ["status", "--porcelain"]), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch moves local ref when equal to or behind remote and not checked out anywhere", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-equal-");
  try {
    const ghCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, undefined);
    assert.equal(res.localWorktree, undefined);
    assert.equal(ghCalls.length, 1);
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(Number(git(repoDir, ["rev-list", "--count", "main..feat/child"])), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch moves local ref when behind remote (strict ancestor) and not checked out anywhere", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-behind-");
  try {
    // Advance remote feat/child via a second clone so local feat/child stays behind remote.
    const peerDir = path.join(root, "peer");
    git(root, ["clone", "-q", bareDir, peerDir]);
    git(peerDir, ["config", "user.email", "test@example.com"]);
    git(peerDir, ["config", "user.name", "Test"]);
    git(peerDir, ["checkout", "-q", "feat/child"]);
    fs.writeFileSync(path.join(peerDir, "child-2.txt"), "remote follow-up\n");
    git(peerDir, ["add", "child-2.txt"]);
    git(peerDir, ["commit", "--no-verify", "-q", "-m", "remote child commit 2"]);
    git(peerDir, ["push", "-q", "origin", "feat/child"]);

    const ghCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, undefined);
    assert.equal(ghCalls.length, 1);
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(Number(git(repoDir, ["rev-list", "--count", "main..feat/child"])), 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch succeeds for remote-only branch without creating a local branch", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-remote-only-");
  try {
    git(repoDir, ["branch", "-D", "feat/child"]);

    const ghCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, undefined);
    assert.equal(res.localWorktree, undefined);
    assert.equal(ghCalls.length, 1);
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    const localCheck = await runRealGit(repoDir, ["rev-parse", "--verify", "--quiet", "refs/heads/feat/child"]);
    assert.notEqual(localCheck.code, 0, "must not create a local branch that did not exist");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch CAS update-ref preserves local branch if it moves concurrently during rebase", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-cas-");
  try {
    let concurrentOid = null;
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: async (cwd, args) => {
        const out = await runRealGit(cwd, args);
        // Simulate a concurrent local commit landing on feat/child right after push.
        if (args[0] === "push" && out.code === 0 && !concurrentOid) {
          const oldHead = git(repoDir, ["rev-parse", "refs/heads/feat/child"]);
          const tree = git(repoDir, ["rev-parse", `${oldHead}^{tree}`]);
          concurrentOid = git(repoDir, ["commit-tree", tree, "-p", oldHead, "-m", "concurrent local commit"]);
          git(repoDir, ["update-ref", "refs/heads/feat/child", concurrentOid, oldHead]);
        }
        return out;
      },
      execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, "local-moved");
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), concurrentOid, "CAS must preserve concurrent local commit");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch disables rebase.updateRefs so checked-out worktrees stay untouched when config enables it", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-updaterefs-");
  try {
    git(repoDir, ["config", "rebase.updateRefs", "true"]);
    const wt2 = path.join(root, "wt-child");
    git(repoDir, ["worktree", "add", "-q", wt2, "feat/child"]);
    const localBefore = git(repoDir, ["rev-parse", "refs/heads/feat/child"]);

    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.retargeted, true);
    assert.equal(res.localSkipped, "checked-out-elsewhere");
    assert.equal(res.localWorktree, fs.realpathSync(wt2));
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), localBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch refuses without retargeting when push is false and local update is skipped", async () => {
  const { root, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-nopush-");
  try {
    const wt2 = path.join(root, "wt-child");
    git(repoDir, ["worktree", "add", "-q", wt2, "feat/child"]);
    const ghCalls = [];

    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: false,
      execGit: runRealGit,
      execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });

    assert.equal(res.ok, false);
    assert.equal(res.retargeted, false);
    assert.equal(res.localSkipped, "checked-out-elsewhere");
    assert.equal(ghCalls.length, 0, "must not retarget PR when rebase was neither pushed nor persisted locally");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch detects a branch paused mid-rebase in a detached linked worktree", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-midrebase-");
  try {
    const wt2 = path.join(root, "wt-child");
    git(repoDir, ["worktree", "add", "-q", wt2, "feat/child"]);
    const localBefore = git(repoDir, ["rev-parse", "refs/heads/feat/child"]);
    // Simulate a paused rebase in wt2: detached HEAD + rebase-merge/head-name pointing at refs/heads/feat/child.
    git(wt2, ["checkout", "-q", "--detach", "HEAD"]);
    const wt2GitDir = path.resolve(wt2, git(wt2, ["rev-parse", "--git-dir"]));
    fs.mkdirSync(path.join(wt2GitDir, "rebase-merge"), { recursive: true });
    fs.writeFileSync(path.join(wt2GitDir, "rebase-merge", "head-name"), "refs/heads/feat/child\n");

    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      prNumber: 11,
      prRepo: "acme/app",
      push: true,
      execGit: runRealGit,
      execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.localSkipped, "checked-out-elsewhere");
    assert.equal(res.localWorktree, fs.realpathSync(wt2));
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/feat/child"]), res.rebased);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), localBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch leaves a branch that a paused rebase --update-refs will move", async () => {
  const { root, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-pausedrefs-");
  try {
    const wt2 = path.join(root, "wt-top");
    git(repoDir, ["worktree", "add", "-q", "-b", "feat/top", wt2, "feat/child"]);
    git(wt2, ["commit", "--no-verify", "-q", "--allow-empty", "-m", "top commit"]);
    const localBefore = git(repoDir, ["rev-parse", "refs/heads/feat/child"]);
    const wt2GitDir = path.resolve(wt2, git(wt2, ["rev-parse", "--git-dir"]));
    assert.throws(() => git(wt2, ["rebase", "-q", "--update-refs", "--keep-empty", "--force-rebase", "--exec", "false", "feat/child~1"]));
    assert.match(fs.readFileSync(path.join(wt2GitDir, "rebase-merge", "update-refs"), "utf8"), /refs\/heads\/feat\/child/);

    const res = await restackBranch({
      repoDir, branch: "feat/child", fromBase: "feat/parent", intoBase: "main", tip: parentTip, prNumber: 11, prRepo: "acme/app",
      push: true, execGit: runRealGit, execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.localSkipped, "checked-out-elsewhere");
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/feat/child"]), localBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch can be retried after the push worked but the retarget failed", async () => {
  const { root, bareDir, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-retry-");
  try {
    const wt2 = path.join(root, "wt-child");
    git(repoDir, ["worktree", "add", "-q", wt2, "feat/child"]);
    const restack = (gh) => restackBranch({
      repoDir, branch: "feat/child", fromBase: "feat/parent", intoBase: "main", tip: parentTip, prNumber: 11, prRepo: "acme/app",
      push: true, execGit: runRealGit, execGh: async () => gh,
    });
    const first = await restack({ code: 1, stdout: "", stderr: "HTTP 502" });
    assert.equal(first.ok, true);
    assert.equal(first.retargeted, false);

    const retry = await restack({ code: 0, stdout: "", stderr: "" });
    assert.equal(retry.ok, true, retry.todo);
    assert.equal(retry.retargeted, true);
    assert.equal(Number(git(bareDir, ["rev-list", "--count", "main..feat/child"])), 1);

    // A commit the remote has no copy of still stops it.
    fs.writeFileSync(path.join(wt2, "more.txt"), "more\n");
    git(wt2, ["add", "more.txt"]);
    git(wt2, ["commit", "--no-verify", "-q", "-m", "unpushed"]);
    assert.match((await restack({ code: 0, stdout: "", stderr: "" })).todo, /unpushed local commits/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch local-only mode protects dirty working tree and colliding untracked files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-stack-localonly-"));
  try {
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir);
    git(repoDir, ["init", "-q", "-b", "main"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    git(repoDir, ["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "base\n");
    git(repoDir, ["add", "a.txt"]);
    git(repoDir, ["commit", "--no-verify", "-q", "-m", "base"]);

    git(repoDir, ["checkout", "-q", "-b", "feat/parent"]);
    fs.writeFileSync(path.join(repoDir, "p.txt"), "parent\n");
    git(repoDir, ["add", "p.txt"]);
    git(repoDir, ["commit", "--no-verify", "-q", "-m", "parent"]);
    const parentTip = git(repoDir, ["rev-parse", "HEAD"]);

    git(repoDir, ["checkout", "-q", "-b", "feat/child"]);
    fs.writeFileSync(path.join(repoDir, "c.txt"), "child\n");
    git(repoDir, ["add", "c.txt"]);
    git(repoDir, ["commit", "--no-verify", "-q", "-m", "child"]);
    const childBefore = git(repoDir, ["rev-parse", "HEAD"]);

    // Advance main with a new tracked file `collision.txt`.
    git(repoDir, ["checkout", "-q", "main"]);
    fs.writeFileSync(path.join(repoDir, "p.txt"), "parent\n");
    fs.writeFileSync(path.join(repoDir, "collision.txt"), "from main\n");
    git(repoDir, ["add", "p.txt", "collision.txt"]);
    git(repoDir, ["commit", "--no-verify", "-q", "-m", "squash parent + collision"]);

    // Check out feat/child with an untracked file at collision.txt -> reset --keep must refuse to clobber it.
    git(repoDir, ["checkout", "-q", "feat/child"]);
    fs.writeFileSync(path.join(repoDir, "collision.txt"), "my precious untracked file\n");

    const resUntracked = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      push: false,
      execGit: runRealGit,
      execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    assert.equal(resUntracked.ok, false);
    assert.equal(resUntracked.localSkipped, "reset-failed");
    assert.equal(fs.readFileSync(path.join(repoDir, "collision.txt"), "utf8"), "my precious untracked file\n");
    assert.equal(git(repoDir, ["rev-parse", "HEAD"]), childBefore);

    // Dirty tracked file -> fails with localSkipped: "dirty".
    fs.rmSync(path.join(repoDir, "collision.txt"));
    fs.writeFileSync(path.join(repoDir, "c.txt"), "dirty edit\n");
    const resDirty = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      push: false,
      execGit: runRealGit,
      execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    assert.equal(resDirty.ok, false);
    assert.equal(resDirty.localSkipped, "dirty");
    assert.equal(fs.readFileSync(path.join(repoDir, "c.txt"), "utf8"), "dirty edit\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restackBranch fails closed when inspecting local ref returns an unexpected git error", async () => {
  const { root, repoDir, parentTip } = setupStackedWithRemote("relevo-stack-ref-err-");
  try {
    const gitCalls = [];
    const res = await restackBranch({
      repoDir,
      branch: "feat/child",
      fromBase: "feat/parent",
      intoBase: "main",
      tip: parentTip,
      push: true,
      execGit: async (cwd, args) => {
        gitCalls.push(args);
        if (args[0] === "rev-parse" && args.includes("refs/heads/feat/child^{commit}")) {
          return { code: 128, stdout: "", stderr: "fatal: packed-refs unreadable" };
        }
        return runRealGit(cwd, args);
      },
      execGh: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    assert.equal(res.ok, false);
    assert.match(res.todo, /could not inspect local branch/);
    assert.equal(gitCalls.some((a) => a[0] === "worktree" && a[1] === "add"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
