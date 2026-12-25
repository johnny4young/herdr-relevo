// Land from the Inbox: merge a PR, follow the workflows its merge starts, then remove its worktree when nothing
// is lost. Mixed into Inbox, so `this` is the Inbox.
import { div } from "gpui-kit";
import { exec, notify, panes, run, shared, setShared, spaces } from "herdr";
import { ARM_MS, landLine, mergeFlag, redRun, runsPhase } from "./lib/land.js";
import { localBranch } from "./lib/prmenu.js";
import { ago } from "./lib/time.js";
import { ignoredSummary } from "./lib/trees.js";
import { scanWorktrees, removalCheck, removeWorktree, runIn } from "./worktrees.js";
import { headOf, logRemoval } from "./worktree-actions.js";
import { icon, openUrl } from "./ui.js";
import { taskBag } from "./lib/tasks.js";

export const LANDING = "relevo.landing";
const TICK_MS = 20000;
// A queued auto-merge can wait on a review for hours: past its first minutes, GitHub is asked every two minutes.
const QUEUED_FAST = 300, QUEUED_EVERY = 120;
// A landing still checking after this was cut off (the window closed mid-merge): it goes, and the PR shows again.
const CHECKING_FOR = 120;
// Done or failed cards stay this long, then go; a failed one is read again this often, so a rerun that passes lands it.
const KEPT = 86400, FAILED_EVERY = 120;
// How long a landed worktree waits for its space's programs to stop: STOP_WAITS × STOP_STEP ms.
const STOP_WAITS = 20, STOP_STEP = 500;

// An agent at work, or waiting for your answer, keeps its worktree.
const agentNote = (list) => {
  if (list.some((p) => p.status === "working")) return "kept its worktree: an agent is working there";
  return list.some((p) => p.status === "blocked") ? "kept its worktree: an agent is waiting for you there" : null;
};

const first = (r) => (r?.stderr ?? "").trim().split("\n")[0];

export class LandViews {
  startLand(cx) {
    taskBag(this).track(cx.timer.every(TICK_MS, (cx) => this.landTick(cx)));
  }

  landing() {
    return this.snap?.landing ?? shared(LANDING) ?? {};
  }

  // Every shared write redraws every mod, so a poll that found the same state writes nothing.
  setLanding(url, entry) {
    const now = shared(LANDING) ?? {}, next = { ...now };
    if (entry) next[url] = { ...next[url], ...entry };
    else delete next[url];
    if (JSON.stringify(next) !== JSON.stringify(now)) setShared(LANDING, next);
  }

  // The first click arms the button, a second within ARM_MS lands.
  armed(key) {
    return this.arming?.key === key && Date.now() - this.arming.at < ARM_MS;
  }

  arm(key, cx, go) {
    if (this.armed(key)) {
      this.arming = null;
      go();
    } else {
      this.arming = { key, at: Date.now() };
      taskBag(this).replace("arm", cx.timer.after(ARM_MS + 50, (cx) => cx.notify()));
    }
    cx.notify();
  }

  land(pr, auto, cx) {
    if (this.landing()[pr.url]) return;
    this.advanceFrom = this.sel;
    // The card turns into a landing at once; the checks and the merge take a few seconds.
    this.setLanding(pr.url, {
      repo: pr.repo, number: pr.number, title: pr.title, branch: localBranch(pr), oid: pr.headRefOid, base: pr.baseRefName,
      clone: this.clones[pr.repo] ?? null, phase: "checking", at: Math.round(Date.now() / 1000),
    });
    cx.notify();
    cx.spawn(async (cx) => {
      const name = `${pr.repo.split("/")[1]} #${pr.number}`;
      const undo = () => { this.setLanding(pr.url, null); if (!taskBag(this).closed) cx.notify(); };
      // The card can be minutes old: new commits since then are news to look at, not a merge error.
      const now = await exec("gh", ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "headRefOid,state"]);
      let head = null;
      try {
        head = JSON.parse(now.stdout);
      } catch {
        undo();
        return notify({ title: `Could not read ${name}`, body: first(now), level: "warning" });
      }
      if (head.state !== "OPEN" || head.headRefOid !== pr.headRefOid) {
        undo();
        notify({
          title: head.state !== "OPEN" ? `${name} is ${head.state.toLowerCase()}` : `${name} has new commits`,
          body: head.state !== "OPEN" ? undefined : "Nothing was merged. Look at them, then Land again.",
          level: "warning",
        });
        return this.scanPRs(cx);
      }
      const args = ["pr", "merge", String(pr.number), "--repo", pr.repo, mergeFlag(pr.repository), "--match-head-commit", pr.headRefOid];
      const r = await exec("gh", auto ? [...args, "--auto"] : args);
      if (r.code !== 0) {
        undo();
        return notify({ title: `Could not merge ${name}`, body: first(r), level: "warning" });
      }
      this.setLanding(pr.url, { phase: auto ? "queued" : "merging", at: Math.round(Date.now() / 1000) });
      await this.landTick(cx);
    });
  }

  async landTick(cx) {
    if (this.landBusy || !Object.keys(this.landing()).length) return;
    this.landBusy = true;
    const before = JSON.stringify(shared(LANDING) ?? {});
    this.landAsked ??= {};
    try {
      const now = Date.now() / 1000;
      for (const [url, e] of Object.entries(this.landing())) {
        if (e.phase === "landed" || e.phase === "failed") {
          if (now - (e.done ?? e.at) > KEPT) { this.setLanding(url, null); continue; }
          if (e.phase === "landed" || !e.sha || now - (this.landAsked[url] ?? 0) < FAILED_EVERY) continue;
        }
        if (e.phase === "checking") {
          if (now - e.at > CHECKING_FOR) this.setLanding(url, null);
          continue;
        }
        if (e.phase === "queued" && now - e.at > QUEUED_FAST && now - (this.landAsked[url] ?? 0) < QUEUED_EVERY) continue;
        this.landAsked[url] = now;
        // One broken row must not stall the others.
        try {
          if (e.phase === "queued" || e.phase === "merging") await this.checkMerge(url, e, cx);
          else if (e.phase === "ci" || e.phase === "failed") await this.checkRuns(url, e, now, cx);
        } catch (err) {
          console.error(`relevo: landing ${url}`, err);
        }
      }
      for (const url of Object.keys(this.landAsked)) if (!this.landing()[url]) delete this.landAsked[url];
    } finally {
      this.landBusy = false;
      if (!taskBag(this).closed && JSON.stringify(shared(LANDING) ?? {}) !== before) cx.notify();
    }
  }

  async checkMerge(url, e, cx) {
    const r = await exec("gh", ["pr", "view", String(e.number), "--repo", e.repo, "--json", "state,mergeCommit,mergedAt"]);
    if (r.code !== 0) return;
    let pr;
    try { pr = JSON.parse(r.stdout); } catch { return; }
    if (pr.state === "MERGED") {
      const sha = pr.mergeCommit?.oid ?? null;
      const mergedAt = Math.round((Date.parse(pr.mergedAt) || Date.now()) / 1000);
      if (!sha) {
        const note = await this.cleanUp(e, cx);
        this.setLanding(url, { phase: "landed", mergedAt, note, done: Math.round(Date.now() / 1000) });
        notify({ title: `Landed · ${e.repo.split("/")[1]} #${e.number}`, body: note ?? undefined, level: "success" });
        return this.scanPRs(cx);
      }
      this.setLanding(url, { phase: "ci", sha, mergedAt });
      notify({ title: `Merged · ${e.repo.split("/")[1]} #${e.number}`, body: "Following the workflows it starts", level: "success" });
      this.scanPRs(cx);
    } else if (pr.state === "CLOSED") {
      this.setLanding(url, { phase: "failed", note: "Closed without merging", done: Math.round(Date.now() / 1000) });
    }
  }

  async checkRuns(url, e, now, cx) {
    if (!e.sha) {
      const note = await this.cleanUp(e, cx);
      this.setLanding(url, { phase: "landed", note, done: Math.round(now) });
      return notify({ title: `Landed · ${e.repo.split("/")[1]} #${e.number}`, body: note ?? undefined, level: "success" });
    }
    const runs = await this.runList(e.repo, ["--commit", e.sha]);
    if (!runs) return;
    let newer = [];
    if (runs.some(redRun)) {
      const base = e.base ?? await this.baseOf(url, e);
      if (base) newer = await this.runList(e.repo, ["--branch", base]) ?? [];
    }
    const at = runsPhase(runs, e.mergedAt, now, newer);
    const name = `${e.repo.split("/")[1]} #${e.number}`;
    if (at.phase === "failed") {
      if (e.phase !== "failed") notify({ title: `${at.failed.name} failed · ${name}`, body: "After the merge", level: "warning", action: { name: "relevo.panel-reviews" } });
      return this.setLanding(url, { ...at, done: e.phase === "failed" ? e.done : Math.round(now) });
    }
    if (at.phase === "ci") return this.setLanding(url, at);
    const kept = await this.cleanUp(e, cx);
    const note = [at.moved.length ? `${at.moved.join(", ")} passed on a newer commit` : null, kept].filter(Boolean).join(" · ") || null;
    this.setLanding(url, { ...at, note, done: Math.round(now) });
    notify({ title: `Landed · ${name}`, body: note ?? undefined, level: "success" });
  }

  async runList(repo, scope) {
    const r = await exec("gh", ["run", "list", "--repo", repo, ...scope, "--json", "name,status,conclusion,url,headSha,createdAt", "--limit", "30"]);
    if (r.code !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
  }

  // Landings saved before the base branch was kept ask GitHub once.
  async baseOf(url, e) {
    const r = await exec("gh", ["pr", "view", String(e.number), "--repo", e.repo, "--json", "baseRefName"]);
    let base = null;
    try { base = JSON.parse(r.stdout).baseRefName ?? null; } catch { return null; }
    if (base) this.setLanding(url, { base });
    return base;
  }

  // Only a worktree whose HEAD is the commit that merged, with nothing uncommitted or ignored worth keeping, goes.
  async cleanUp(e, cx) {
    if (!e.clone || !e.branch) return null;
    const w = (await scanWorktrees(true, { scratch: true }).catch(() => [])).find((x) => x.branch === e.branch && x.main === e.clone && x.path !== x.main);
    if (!w) return null;
    if (await headOf(w) !== e.oid) return "kept its worktree: it has commits the PR doesn't";
    if (await runIn(w.path).catch(() => true)) return "kept its worktree: a run is open there";
    const inside = (p) => p.cwd === w.path || p.cwd?.startsWith(`${w.path}/`);
    const before = panes().filter(inside);
    if (agentNote(before)) return agentNote(before);
    const seen = new Set(before.map((p) => p.pane));
    const check = await removalCheck({ ...w, landed: true, allowIdleAgents: true });
    if (check.error) return `kept its worktree: ${check.error}`;
    if (check.ignored.length) return `kept its worktree: has ${ignoredSummary(check.ignored)}`;
    // Read live again, before closing anything: a second space on the folder, or one the check didn't see, keeps it.
    const onFolder = spaces().filter((s) => !s.machine && s.folder === w.path);
    if (onFolder.some((s) => s.id !== check.space)) return "kept its worktree: open in a terminal";
    const space = onFolder[0];
    const own = new Set((space?.tabs ?? []).map((x) => x.id));
    const here = panes().filter(inside);
    if (agentNote(here)) return agentNote(here);
    const foreign = here.filter((p) => !own.has(p.tab));
    if (foreign.some((p) => !p.program?.agent || !seen.has(p.pane))) return "kept its worktree: open in a terminal";
    for (const p of foreign) run("pane.close", { pane: p.pane });
    if (space) run("space.close", { id: space.id, confirmed: true });
    // Its programs stop before the folder goes, so a dev server can't leave a half-deleted checkout behind.
    for (let i = 0; i < STOP_WAITS && panes().some(inside); i++) await cx.sleep(STOP_STEP);
    if (panes().some(inside)) return "kept its worktree: its programs are still stopping";
    const again = await removalCheck({ ...w, landed: true });
    if (again.error) return `kept its worktree: ${again.error}`;
    if (again.ignored.length) return `kept its worktree: has ${ignoredSummary(again.ignored)}`;
    if (await headOf(w) !== e.oid) return "kept its worktree: it has commits the PR doesn't";
    if (panes().some(inside) || spaces().some((s) => !s.machine && s.folder === w.path && s.id !== space?.id)) {
      return "kept its worktree: open in a terminal";
    }
    const err = await removeWorktree(w, e.oid);
    if (err) return `kept its worktree: ${err}`;
    if (!await logRemoval(w, e.oid, "Land")) notify({ title: "Removed, but not written to deletions.log", body: w.path, level: "warning" });
    return "worktree removed";
  }

  // What a landing row can do, for its buttons, its keys and its keycaps alike. ✓ only clears the row, so it has no key.
  landActions(url, e) {
    const failed = e.phase === "failed", landed = e.phase === "landed";
    const run = failed && /^https:\/\//.test(e.failed?.url ?? "") ? { id: `land-run-${url}`, label: "Open run", run: () => openUrl(e.failed.url), kind: "go" } : null;
    const pr = { id: `land-pr-${url}`, key: "o", label: "Open PR", run: () => openUrl(url) };
    return {
      main: run ?? pr,
      actions: [pr, e.phase === "queued" ? { id: `land-cancel-${url}`, label: "Cancel", run: (cx) => this.cancelAuto(url, e, cx), disabled: this.cancellingAuto?.has(url), tip: "Turns auto-merge off" } : null],
      mark: failed || landed ? { id: `land-done-${url}`, label: [icon("check")], run: () => this.setLanding(url, null), tip: "Remove from the list" } : null,
    };
  }

  landCard(t, url, e) {
    const failed = e.phase === "failed", landed = e.phase === "landed";
    return this.item(t, `land-${url}`, {
      turn: failed ? "me" : landed ? "ready" : "flight", kind: "land", title: `${e.repo.split("/")[1]} #${e.number}`, reason: landLine(e),
      tip: e.title, age: ago(e.done ?? e.at, true),
      lines: [div().min_w(0).truncate().text_size(13).text_color(t.foreground).child(e.title)],
      ...this.landActions(url, e),
    });
  }

  cancelAuto(url, e, cx) {
    this.cancellingAuto ??= new Set();
    if (this.cancellingAuto.has(url)) return;
    this.cancellingAuto.add(url);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["pr", "merge", String(e.number), "--repo", e.repo, "--disable-auto"]);
        if (r.code !== 0) return notify({ title: "Could not turn auto-merge off", body: first(r), level: "warning" });
        this.setLanding(url, null);
      } finally {
        this.cancellingAuto.delete(url);
        if (!taskBag(this).closed) cx.notify();
      }
    });
  }
}
