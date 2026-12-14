// Stacked PR restack execution: temporary worktree rebase --onto, safe lease push, then PR retarget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { QUIET } from "./worktree.mjs";
import { isValidRefName, parseWorktreeList, rebasePlan } from "../lib/stack.js";

const execFile = promisify(nodeExecFile);
const SHA = /^[0-9a-f]{40}$/;

function realPathOrRaw(p) {
  if (!p) return null;
  try { return fs.realpathSync(p); } catch { return p; }
}

function readTrimmed(filePath) {
  try { return fs.readFileSync(filePath, "utf8").trim(); } catch { return null; }
}

// Checks both direct branch attachment and detached worktrees paused mid-rebase or mid-bisect on `branch`.
async function activeWorktreeForBranch(porcelain, branch, execGit) {
  const entries = parseWorktreeList(porcelain);
  const fullRef = `refs/heads/${branch}`;
  const direct = entries.find((e) => e.branch === fullRef);
  if (direct) return direct.path;
  for (const entry of entries) {
    if (!entry.detached) continue;
    const gd = await execGit(entry.path, ["rev-parse", "--git-dir"]);
    if (gd.code !== 0) continue;
    const gitDir = path.resolve(entry.path, gd.stdout.trim());
    const rebaseHead = readTrimmed(path.join(gitDir, "rebase-merge", "head-name"))
      ?? readTrimmed(path.join(gitDir, "rebase-apply", "head-name"));
    if (rebaseHead === fullRef) return entry.path;
    const bisectBranch = readTrimmed(path.join(gitDir, "BISECT_START"));
    if (bisectBranch === branch) return entry.path;
  }
  return null;
}

async function defaultExecGit(cwd, args) {
  try {
    const res = await execFile("git", ["-C", cwd, ...QUIET, ...args], {
      encoding: "utf8", timeout: 45000, maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } catch (e) {
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
  }
}

async function defaultExecGh(args, cwd) {
  try {
    const res = await execFile("gh", args, { cwd, encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    return { code: 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } catch (e) {
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
  }
}

// Finds the last commit shared between headRef and its old base (survives squash-merges).
export async function findForkPoint(repoDir, headRef, { tip = null, oldBase = null, basePrNumber = null, remote = "origin", hasRemote = false, execGit = defaultExecGit } = {}) {
  const candidates = [];
  if (SHA.test(tip ?? "")) {
    const local = await execGit(repoDir, ["rev-parse", "--verify", "--quiet", `${tip}^{commit}`]);
    if (local.code !== 0 && hasRemote) {
      await execGit(repoDir, ["fetch", "--no-tags", remote, tip]);
      if (Number.isInteger(basePrNumber) && basePrNumber > 0) {
        await execGit(repoDir, ["fetch", "--no-tags", remote, `refs/pull/${basePrNumber}/head`]);
      }
    }
    candidates.push(tip);
  }
  if (isValidRefName(oldBase)) {
    candidates.push(`refs/heads/${oldBase}`);
    if (isValidRefName(remote)) candidates.push(`refs/remotes/${remote}/${oldBase}`);
  }
  for (const ref of candidates) {
    const verified = await execGit(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (verified.code !== 0) continue;
    const mb = await execGit(repoDir, ["merge-base", headRef, verified.stdout.trim()]);
    const sha = mb.stdout.trim();
    if (mb.code === 0 && SHA.test(sha)) return sha;
  }
  return null;
}

// Rebases only the stacked branch's own commits onto intoBase inside a temporary detached worktree,
// pushes with explicit lease (when push=true), and only retargets the GitHub PR after rebase+push succeed.
export async function restackBranch({
  repoDir, branch, fromBase, intoBase, tip = null, expectedHeadOid = null, basePrNumber = null,
  prNumber = null, prRepo = null, remote = "origin", push = false, execGit = defaultExecGit, execGh = defaultExecGh,
}) {
  if (!repoDir || !path.isAbsolute(repoDir) || !fs.existsSync(repoDir)) throw Error("Repository folder is missing");
  if (!isValidRefName(branch) || !isValidRefName(intoBase) || (fromBase && !isValidRefName(fromBase))) {
    throw Error("Invalid branch name for restack");
  }
  if (!isValidRefName(remote)) throw Error("Invalid remote name");
  if (expectedHeadOid !== null && !SHA.test(expectedHeadOid)) throw Error("Invalid expectedHeadOid");

  const hasRemote = (await execGit(repoDir, ["remote", "get-url", remote])).code === 0;
  let targetRef = `refs/heads/${intoBase}`;
  let startRef = `refs/heads/${branch}`;
  let leaseOid = expectedHeadOid;

  if (hasRemote) {
    const fetchBase = await execGit(repoDir, ["fetch", "--no-tags", remote, `+refs/heads/${intoBase}:refs/remotes/${remote}/${intoBase}`]);
    if (fetchBase.code !== 0) {
      return { ok: false, todo: `could not fetch ${remote}/${intoBase}: ${fetchBase.stderr.trim().split("\n")[0]}`, from: fromBase, to: intoBase };
    }
    targetRef = `refs/remotes/${remote}/${intoBase}`;
    const fetchHead = await execGit(repoDir, ["fetch", "--no-tags", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
    if (fetchHead.code !== 0) {
      return { ok: false, todo: `could not fetch ${remote}/${branch}: ${fetchHead.stderr.trim().split("\n")[0]}`, from: fromBase, to: intoBase };
    }
    startRef = `refs/remotes/${remote}/${branch}`;
    const remoteOid = (await execGit(repoDir, ["rev-parse", "--verify", "--quiet", `${startRef}^{commit}`])).stdout.trim();
    if (!SHA.test(remoteOid)) return { ok: false, todo: `remote branch ${branch} not found`, from: fromBase, to: intoBase };
    if (expectedHeadOid && remoteOid !== expectedHeadOid) {
      return { ok: false, todo: `${branch} has newer commits on ${remote}; refresh before restacking`, from: fromBase, to: intoBase };
    }
    leaseOid = remoteOid;
  }

  const headCommit = (await execGit(repoDir, ["rev-parse", "--verify", "--quiet", `${startRef}^{commit}`])).stdout.trim();
  if (!SHA.test(headCommit)) return { ok: false, todo: `branch ${branch} was not found`, from: fromBase, to: intoBase };

  const localRes = await execGit(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  const missingLocal = localRes.code === 1 && !localRes.stderr.trim();
  let initialLocalOid = null;
  if (!missingLocal) {
    const localOid = localRes.code === 0 ? localRes.stdout.trim() : "";
    if (localRes.code !== 0 || !SHA.test(localOid)) {
      const detail = localRes.stderr.trim().split("\n")[0];
      return {
        ok: false,
        retargeted: false,
        todo: `could not inspect local branch ${branch}${detail ? `: ${detail}` : ""}`,
        from: fromBase,
        to: intoBase,
      };
    }
    initialLocalOid = localOid;
  }
  if (hasRemote && initialLocalOid) {
    // Abort before creating a temporary worktree if local has commits not yet on the remote tip.
    const anc = await execGit(repoDir, ["merge-base", "--is-ancestor", initialLocalOid, headCommit]);
    if (anc.code === 1) {
      return {
        ok: false,
        retargeted: false,
        todo: `${branch} has unpushed local commits; push them or restack manually`,
        from: fromBase,
        to: intoBase,
      };
    }
    if (anc.code !== 0) {
      const detail = anc.stderr.trim().split("\n")[0];
      return {
        ok: false,
        retargeted: false,
        todo: `could not verify local branch ${branch}${detail ? `: ${detail}` : ""}`,
        from: fromBase,
        to: intoBase,
      };
    }
  }

  const fork = await findForkPoint(repoDir, headCommit, { tip, oldBase: fromBase, basePrNumber, remote, hasRemote, execGit });
  const plan = rebasePlan({ targetRef, forkPoint: fork });
  if (!plan) {
    return { ok: false, todo: `could not determine fork point from ${fromBase}; rebase manually with git rebase --onto`, from: fromBase, to: intoBase };
  }

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-restack-")));
  const wtDir = path.join(tmpDir, "wt");
  let added = false;
  try {
    const add = await execGit(repoDir, ["worktree", "add", "--detach", wtDir, headCommit]);
    if (add.code !== 0) {
      return { ok: false, todo: `could not create temporary worktree: ${add.stderr.trim().split("\n")[0]}`, from: fromBase, to: intoBase };
    }
    added = true;
    // Keep rebase isolated to the detached HEAD even when the user enables rebase.updateRefs.
    const rebased = await execGit(wtDir, ["-c", "rebase.updateRefs=false", ...plan.argv]);
    if (rebased.code !== 0) {
      const diff = await execGit(wtDir, ["diff", "--name-only", "--diff-filter=U"]);
      const files = diff.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
      await execGit(wtDir, ["rebase", "--abort"]);
      return {
        ok: false,
        retargeted: false,
        conflict: files.length ? files : [rebased.stderr.trim().split("\n").pop() || "git rebase failed"],
        command: plan.command,
        fork,
        from: fromBase,
        to: intoBase,
      };
    }
    const newHead = (await execGit(wtDir, ["rev-parse", "HEAD"])).stdout.trim();
    if (!SHA.test(newHead)) return { ok: false, todo: "rebase did not produce a valid commit", from: fromBase, to: intoBase };

    const didPush = Boolean(push && hasRemote);
    if (didPush) {
      const lease = leaseOid ? `--force-with-lease=refs/heads/${branch}:${leaseOid}` : "--force-with-lease";
      const pushed = await execGit(wtDir, ["push", lease, remote, `${newHead}:refs/heads/${branch}`]);
      if (pushed.code !== 0) {
        return { ok: false, retargeted: false, todo: `push rejected: ${pushed.stderr.trim().split("\n")[0].slice(0, 240)}`, from: fromBase, to: intoBase };
      }
    }

    // Only move the local ref when it existed before restacking, is not checked out in any worktree, and did not move concurrently.
    let localSkipped = null;
    let localWorktree = null;
    let localUpdated = false;
    if (initialLocalOid) {
      const wtList = await execGit(repoDir, ["worktree", "list", "--porcelain", "-z"]);
      if (wtList.code !== 0) {
        localSkipped = "worktree-check-failed";
      } else {
        const checkedOut = await activeWorktreeForBranch(wtList.stdout, branch, execGit);
        if (checkedOut) {
          const resolvedWt = realPathOrRaw(checkedOut);
          const resolvedRepo = realPathOrRaw(repoDir);
          if (!hasRemote && resolvedWt === resolvedRepo) {
            const statusRes = await execGit(repoDir, ["status", "--porcelain", "--untracked-files=no"]);
            const symRes = await execGit(repoDir, ["symbolic-ref", "--quiet", "HEAD"]);
            const curHead = (await execGit(repoDir, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
            const onBranch = symRes.code === 0 && symRes.stdout.trim() === `refs/heads/${branch}`;
            if (statusRes.code !== 0 || statusRes.stdout.trim()) {
              localSkipped = "dirty";
              localWorktree = resolvedWt;
            } else if (!onBranch || curHead !== initialLocalOid) {
              localSkipped = "local-moved";
            } else {
              // reset --keep refuses to overwrite local modifications or colliding untracked files.
              const reset = await execGit(repoDir, ["reset", "--keep", newHead]);
              if (reset.code === 0) localUpdated = true;
              else {
                localSkipped = "reset-failed";
                localWorktree = resolvedWt;
              }
            }
          } else {
            localSkipped = "checked-out-elsewhere";
            localWorktree = resolvedWt;
          }
        } else {
          const updated = await execGit(repoDir, ["update-ref", "--no-deref", `refs/heads/${branch}`, newHead, initialLocalOid]);
          if (updated.code === 0) {
            localUpdated = true;
          } else {
            const curRef = (await execGit(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])).stdout.trim();
            localSkipped = curRef && curRef !== initialLocalOid ? "local-moved" : "update-failed";
          }
        }
      }
    }

    if (!didPush && !localUpdated) {
      const reason = localSkipped === "checked-out-elsewhere"
        ? `${branch} is checked out in ${localWorktree || "another worktree"}; commit or push before restacking`
        : localSkipped === "dirty"
          ? `${branch} has uncommitted changes; commit or stash before restacking`
          : localSkipped === "reset-failed"
            ? `could not update ${branch} cleanly (untracked or local files would be overwritten)`
            : localSkipped === "local-moved"
              ? `${branch} moved during restack; retry`
              : `could not update local branch ${branch}`;
      return {
        ok: false,
        retargeted: false,
        todo: reason,
        from: fromBase,
        to: intoBase,
        ...(localSkipped ? { localSkipped } : {}),
        ...(localWorktree ? { localWorktree } : {}),
      };
    }

    // Only retarget on GitHub once rebase (and push or local update) has persisted.
    let retargeted = false;
    let prError = null;
    if (Number.isInteger(prNumber) && prNumber > 0 && typeof prRepo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(prRepo)) {
      const edited = await execGh(["pr", "edit", String(prNumber), "--repo", prRepo, "--base", intoBase], repoDir);
      if (edited.code === 0) retargeted = true;
      else prError = (edited.stderr || "gh pr edit failed").trim().split("\n")[0].slice(0, 240);
    }

    return {
      ok: true,
      pushed: didPush,
      retargeted,
      rebased: newHead,
      fork,
      command: plan.command,
      from: fromBase,
      to: intoBase,
      ...(localSkipped ? { localSkipped } : {}),
      ...(localWorktree ? { localWorktree } : {}),
      ...(prError ? { prError } : {}),
    };
  } finally {
    if (added) await execGit(repoDir, ["worktree", "remove", "--force", wtDir]).catch(() => null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
