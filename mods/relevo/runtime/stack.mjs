// Stacked PR restack execution: temporary worktree rebase --onto, safe lease push, then PR retarget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { QUIET } from "./worktree.mjs";
import { outsideGit, personsPrograms, sandboxGit } from "./run-git.mjs";
import { isValidRefName, rebasePlan } from "../lib/stack.js";

const execFile = promisify(nodeExecFile);
const SHA = /^[0-9a-f]{40}$/;

function realPathOrRaw(p) {
  if (!p) return null;
  try { return fs.realpathSync(p); } catch { return p; }
}

// Git's own check for a branch some worktree uses, also mid-rebase or mid-bisect: a dry-run fetch of the branch onto itself
// writes nothing and is refused, naming the worktree.
async function branchUse(repoDir, branch, execGit) {
  const ref = `refs/heads/${branch}`;
  const r = await execGit(repoDir, ["fetch", "--dry-run", "--no-tags", "--no-write-fetch-head", "--quiet", ".", `+${ref}:${ref}`]);
  if (r.code === 0) return { free: true };
  return { free: false, path: /'(\/[^\n]*)'\s*$/.exec(r.stderr)?.[1] ?? null };
}

const commonOf = async (cwd) => fs.realpathSync(path.resolve(cwd, (await sandboxGit(cwd, [...QUIET, "rev-parse", "--git-common-dir"])).stdout.trim()));
// The temporary worktree holds the agents' files: git runs sandboxed there, and `writes` (with the repository's objects,
// refs and worktree records) is what a step may change. Fetch and push run outside, from the main checkout, which a
// relative remote is relative to. The rebase runs outside too, with no hook and only the person's own programs, so
// that it merges by the attributes and signs as they would; and so does moving the person's own checkout.
async function defaultExecGit(cwd, args, writes = null) {
  try {
    const common = await commonOf(cwd), command = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c");
    if (command === "fetch" || command === "push") {
      return await outsideGit(path.basename(common) === ".git" ? path.dirname(common) : common, [...QUIET, ...args], { timeout: 45000, env: { GIT_DIR: common } });
    }
    if (command === "rebase" || command === "reset") {
      const own = await personsPrograms(cwd, { signs: command === "rebase" });
      // A filter of the repository's own would leave the person's files unfiltered: they move it themselves.
      if (command === "reset" && /(^| )'filter\./.test(own)) return { code: 1, stdout: "", stderr: "This repository's own config names a filter; move the branch yourself" };
      return await outsideGit(cwd, [...QUIET, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { timeout: 45000, env: own ? { GIT_CONFIG_PARAMETERS: own } : {} });
    }
    const grant = writes && ["objects", "refs", "logs", "packed-refs", "packed-refs.lock", "reftable", "worktrees", "config", "config.lock"]
      .map((p) => path.join(common, p)).concat(writes);
    const res = await sandboxGit(cwd, [...QUIET, ...args], { timeout: 45000, writes: grant ?? [] });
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
    // After a restack whose retarget failed, local still has the old commits: rebased copies of them on the remote don't count.
    const own = anc.code === 1 && SHA.test(tip ?? "")
      ? await execGit(repoDir, ["rev-list", "--count", "--cherry-pick", "--right-only", `${headCommit}...${initialLocalOid}`, `^${tip}`]) : null;
    const copied = own?.code === 0 && own.stdout.trim() === "0";
    if (anc.code === 1 && !copied) {
      return {
        ok: false,
        retargeted: false,
        todo: `${branch} has unpushed local commits; push them or restack manually`,
        from: fromBase,
        to: intoBase,
      };
    }
    if (anc.code !== 0 && anc.code !== 1) {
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
    const add = await execGit(repoDir, ["worktree", "add", "--detach", wtDir, headCommit], [tmpDir]);
    if (add.code !== 0) {
      return { ok: false, todo: `could not create temporary worktree: ${add.stderr.trim().split("\n")[0]}`, from: fromBase, to: intoBase };
    }
    added = true;
    // Keep rebase isolated to the detached HEAD even when the user enables rebase.updateRefs.
    const rebased = await execGit(wtDir, ["-c", "rebase.updateRefs=false", ...plan.argv], [tmpDir]);
    if (rebased.code !== 0) {
      const diff = await execGit(wtDir, ["diff", "--name-only", "--diff-filter=U"]);
      const files = diff.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
      await execGit(wtDir, ["rebase", "--abort"], [tmpDir]);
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
    // Each commit the rebase replays, in order, signed or not, against what it made. Merges and commits already
    // upstream aren't replayed; when the two lists don't pair up, every new one must be signed if any old one was.
    const signatures = async (...range) => {
      const r = await execGit(wtDir, ["log", "--reverse", "--format=raw", ...range]);
      if (r.code !== 0) return null;
      return r.stdout.split(/^commit /m).filter(Boolean).map((one) => /^gpgsig(-sha256)? /m.test(one));
    };
    const before = await signatures("--no-merges", "--cherry-pick", "--right-only", `${targetRef}...${headCommit}`, `^${fork}`);
    const after = await signatures(`${targetRef}..${newHead}`);
    if (!before || !after) return { ok: false, todo: "could not read the commits' signatures; rebase it yourself", from: fromBase, to: intoBase };
    const lost = before.length === after.length ? before.some((was, i) => was && !after[i]) : before.some(Boolean) && after.some((now) => !now);
    if (lost) return { ok: false, todo: "restacking would drop the commits' signatures; turn on commit.gpgSign or rebase it yourself", from: fromBase, to: intoBase };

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
      const use = await branchUse(repoDir, branch, execGit);
      if (!use.free && !use.path) {
        localSkipped = "worktree-check-failed";
      } else {
        if (!use.free) {
          const resolvedWt = realPathOrRaw(use.path);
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
              const reset = await execGit(repoDir, ["reset", "--keep", newHead], [resolvedRepo]);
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
          const updated = await execGit(repoDir, ["update-ref", "--no-deref", `refs/heads/${branch}`, newHead, initialLocalOid], []);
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
    if (added) await execGit(repoDir, ["worktree", "remove", "--force", wtDir], [tmpDir]).catch(() => null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
