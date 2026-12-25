// Detached Land Train coordinator: advances a repo's queued PRs in order in a single process, persisting state
// atomically so closing Reviews never cuts a train short.
import fs from "node:fs";
import path from "node:path";
import { atomic, privateDir } from "./store.mjs";
import { TRAINS_FILE, createTrain, verifyUpdateCommit } from "../lib/land-train.js";
import { waitForPrEvent } from "./pr-events.mjs";

const CI_POLL_MS = 15000;
const CI_MAX_TRIES = 40;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function trainsPath(appHome) {
  return path.join(appHome, TRAINS_FILE);
}

export function readTrains(appHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(trainsPath(appHome), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveTrain(appHome, train) {
  const file = trainsPath(appHome);
  privateDir(path.dirname(file));
  const all = readTrains(appHome);
  if (train) all[train.id] = { ...train, updatedAt: Math.round(Date.now() / 1000) };
  atomic(file, all);
  return all;
}

export function cancelTrain(appHome, id) {
  const all = readTrains(appHome);
  const t = all[id];
  if (!t) return null;
  t.status = "cancelled";
  saveTrain(appHome, t);
  return t;
}

async function readPr(host, repo, number) {
  const r = await host.exec("gh", ["pr", "view", String(number), "--repo", repo, "--json",
    "state,headRefOid,baseRefName,mergeStateStatus,mergeable,statusCheckRollup,mergeQueueEntry"]);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

async function readCommitParents(host, repo, sha) {
  const r = await host.exec("gh", ["api", `repos/${repo}/commits/${sha}`, "--jq", ".parents | map(.sha)"]);
  if (r.code !== 0) return [];
  try { return JSON.parse(r.stdout); } catch { return []; }
}

async function readBaseTip(host, repo, base) {
  const r = await host.exec("gh", ["api", `repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`, "--jq", ".object.sha"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

function rollupState(pr) {
  const checks = pr?.statusCheckRollup ?? [];
  if (!checks.length) return "SUCCESS";
  if (checks.some((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(c.conclusion || c.state))) return "FAILURE";
  if (checks.some((c) => c.status !== "COMPLETED" && c.state !== "SUCCESS" && c.state !== "NEUTRAL" && c.state !== "SKIPPED")) return "PENDING";
  return "SUCCESS";
}

async function waitForCi(host, repo, car, { useEvents = true } = {}) {
  let eventsOk = useEvents;
  for (let i = 0; i < CI_MAX_TRIES; i += 1) {
    const pr = await readPr(host, repo, car.number);
    if (!pr) return { ok: false, reason: "Could not read PR status" };
    if (pr.state === "MERGED") return { ok: true, alreadyMerged: true };
    if (pr.state !== "OPEN") return { ok: false, reason: `PR is ${pr.state.toLowerCase()}` };
    if (pr.mergeable === "CONFLICTING") return { ok: false, reason: "Merge conflict after update" };
    const ci = rollupState(pr);
    if (ci === "FAILURE") return { ok: false, reason: "CI failed after update" };
    if (ci === "SUCCESS" && ["CLEAN", "HAS_HOOKS", "UNKNOWN"].includes(pr.mergeStateStatus)) return { ok: true, pr };
    if (eventsOk && car.url) {
      const ev = await waitForPrEvent({ prUrl: car.url, timeout: "30s", exec: host.exec });
      if (ev.fallback) eventsOk = false;
      if (ev.kind === "event") continue;
    }
    await host.sleep(CI_POLL_MS);
  }
  return { ok: false, reason: "Timed out waiting for CI" };
}

export async function runLandTrain({ home: appHome, payload, host, useEvents = true }) {
  const { id, repo, base = "main", prs = [] } = payload ?? {};
  if (!id || !REPO_RE.test(String(repo ?? "")) || !Array.isArray(prs) || prs.length < 2) {
    throw Error("Land Train requires a repository and at least two PRs");
  }
  const train = createTrain({ id, repo, base, prs });
  saveTrain(appHome, train);

  for (let i = 0; i < train.cars.length; i += 1) {
    const latest = readTrains(appHome)[train.id];
    if (latest?.status === "cancelled") return latest;
    const car = train.cars[i];
    train.index = i;

    const current = await readPr(host, repo, car.number);
    if (!current) {
      car.status = "paused"; car.note = "Could not read PR"; train.status = "paused";
      saveTrain(appHome, train); return train;
    }
    if (current.state === "MERGED") {
      car.status = "landed"; saveTrain(appHome, train); continue;
    }
    if (current.mergeQueueEntry) {
      car.status = "paused"; car.note = "Already in GitHub Merge Queue"; train.status = "paused";
      saveTrain(appHome, train); return train;
    }
    if (current.state !== "OPEN" || (car.headRefOid && current.headRefOid !== car.headRefOid)) {
      car.status = "paused"; car.note = current.state !== "OPEN" ? `PR is ${current.state.toLowerCase()}` : "New commits pushed — review first";
      train.status = "paused"; saveTrain(appHome, train); return train;
    }

    // Subsequent cars (or behind branches) update onto the newly landed base tip, then verify the update commit parents.
    if (i > 0 || current.mergeStateStatus === "BEHIND") {
      car.status = "updating"; saveTrain(appHome, train);
      const baseTip = await readBaseTip(host, repo, base);
      const upd = await host.exec("gh", ["pr", "update-branch", String(car.number), "--repo", repo]);
      if (upd.code !== 0) {
        car.status = "paused"; car.note = upd.stderr?.trim().split("\n")[0] || "Branch update conflict";
        train.status = "paused"; saveTrain(appHome, train); return train;
      }
      const after = await readPr(host, repo, car.number);
      if (!after?.headRefOid) {
        car.status = "paused"; car.note = "Could not verify updated branch";
        train.status = "paused"; saveTrain(appHome, train); return train;
      }
      if (after.headRefOid !== car.headRefOid) {
        const parents = await readCommitParents(host, repo, after.headRefOid);
        const check = verifyUpdateCommit({ newHead: after.headRefOid, parents, expectedOldHead: car.headRefOid, expectedBaseTip: baseTip });
        if (!check.ok) {
          car.status = "paused"; car.note = check.reason;
          train.status = "paused"; saveTrain(appHome, train); return train;
        }
        car.headRefOid = after.headRefOid;
      }
      car.status = "ci"; saveTrain(appHome, train);
      const ci = await waitForCi(host, repo, car, { useEvents });
      if (!ci.ok) {
        car.status = "paused"; car.note = ci.reason;
        train.status = "paused"; saveTrain(appHome, train); return train;
      }
      if (ci.alreadyMerged) {
        car.status = "landed"; saveTrain(appHome, train); continue;
      }
    }

    car.status = "merging"; saveTrain(appHome, train);
    const merged = await host.exec("gh", ["pr", "merge", String(car.number), "--repo", repo, car.mergeFlag || "--squash", "--match-head-commit", car.headRefOid]);
    if (merged.code !== 0) {
      car.status = "paused"; car.note = merged.stderr?.trim().split("\n")[0] || "Could not merge";
      train.status = "paused"; saveTrain(appHome, train); return train;
    }
    car.status = "landed";
    saveTrain(appHome, train);
  }

  train.status = "landed";
  saveTrain(appHome, train);
  return train;
}
