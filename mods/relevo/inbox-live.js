// What tells the Inbox to look again: agents, finished commands and the repos' git folders, with a slow timer behind
// them for edits nothing reports. Mixed into Inbox, so `this` is the Inbox.
import { agents, exec, panes, spaces, terminals, watchFolder, window } from "herdr";
import { ADDRESSED_LABEL } from "./lib/addressed.js";
import { ASK_LABEL } from "./lib/agent-ask.js";
import { WAIT_ARMED_LABEL, WAIT_GRACE_SECONDS, WAIT_RESET_LABEL, parseWaitReset } from "./lib/quota-routing.js";
import { capMap } from "./lib/cache.js";
import { LOCAL_EVERY, TREES_EVERY, endedFolders, gitStateChanged, isDue, repoOf, runningCommands } from "./lib/refresh.js";
import { taskBag } from "./lib/tasks.js";

// GitHub needs a moment after a push or a merge, and agents that end together share one read.
const TURN_SETTLE = 4000;
const TURN_SCAN_GAP = 20000;
const FOLLOW_EVERY = 3000;
const FOLLOW_STUCK = 30000;
// A commit is many writes, and they arrive in batches.
const WATCH_SETTLE = 2000;

export class LiveViews {
  startLive(cx) {
    this.dirty = new Set();
    this.wanted = new Set();
    this.looping = new Set();
    this.watches = new Map();
    this.gitDirs = new Map();
    this.localAt = 0;
    this.treesAt = 0;
    const ps = panes();
    this.commands = runningCommands(ps);
    this.live = this.liveSigns(ps);
    taskBag(this).track(cx.timer.every(1500, (cx) => this.watchLive(cx)));
  }

  // In-memory only: no git and no redraw unless a scan finds something new.
  liveSigns(ps) {
    const cwd = new Map(ps.map((p) => [p.pane, p.cwd]));
    const terms = new Map(terminals().map((k) => [k.address, k]));
    const list = agents(), nowSec = Date.now() / 1000;
    return {
      list,
      agents: list.map((a) => {
        const k = terms.get(a.address);
        const wRaw = k?.labels?.[WAIT_RESET_LABEL] ?? "";
        const wParsed = parseWaitReset(wRaw);
        const wExpired = wParsed && wParsed.resetsAt > 0 && nowSec >= wParsed.resetsAt + WAIT_GRACE_SECONDS ? "1" : "0";
        return `${a.address}:${a.status}:${cwd.get(a.pane) ?? ""}:${k?.turn ?? ""}:${k?.labels?.[ADDRESSED_LABEL] ?? ""}:${k?.labels?.["agent.stop"] ?? ""}:${k?.labels?.["agent.mcp"] ?? ""}:${k?.labels?.[ASK_LABEL] ?? ""}:${wRaw}:${k?.labels?.[WAIT_ARMED_LABEL] ?? ""}:${k?.labels?.["agent.resume"] ?? ""}:${wExpired}`;
      }).join("|"),
      spaces: spaces().map((s) => s.folder).join("|"),
      working: new Set(list.filter((a) => a.status === "working").map((a) => a.address)),
      resting: new Set(list.filter((a) => a.status === "idle" || a.status === "done").map((a) => a.address)),
    };
  }

  // Whether an agent whose folder is a GitHub repo just finished a turn: it may have pushed, opened or merged a PR.
  turnEnded(was, now) {
    const repos = new Map((this.places ?? []).map((p) => [p.address, p.repo]));
    return [...was.working].some((address) => now.resting.has(address) && repos.get(address));
  }

  // Events always count; the fallback waits for the window, since no one reads the cards behind other apps.
  watchLive(cx) {
    this.takeDeepAsk?.(cx);
    this.takeRunStart?.(cx);
    this.dropGoneReply?.(cx);
    if (this.takeSettled?.()) { this.publish(); cx.notify(); }
    const ps = panes(), now = this.liveSigns(ps), was = this.live, running = runningCommands(ps);
    this.trackAway(now.list, cx);
    const repos = endedFolders(this.commands, running).map((f) => repoOf(f, this.tops.values())).filter(Boolean);
    for (const top of repos) this.dirty.add(top);
    this.live = now;
    this.commands = running;
    const at = Date.now(), active = window()?.active !== false;
    if (this.turnEnded(was, now)) this.prsDue = at + TURN_SETTLE;
    if (this.prsDue && at >= this.prsDue && !this.scanningPRs && at - (this.scanStarted ?? 0) >= TURN_SCAN_GAP) {
      this.prsDue = 0;
      this.scanPRs(cx);
    }
    if (now.agents !== was.agents || repos.length || isDue(this.localAt, LOCAL_EVERY, at, active)) this.scanLocal(cx);
    if (now.spaces !== was.spaces || isDue(this.treesAt, TREES_EVERY, at, active)) this.scanTrees(cx);
    if (this.glance?.shouldPollScreenAnswers?.(at)) this.consumeScreenAnswers?.(cx);
    this.followPrompts(cx);
  }

  // A waiting agent moves to the next question of a form without changing status, so while it waits its
  // screen is read again every few seconds and the card follows it. A read stuck past FOLLOW_STUCK is let go.
  followPrompts(cx) {
    if (window()?.active === false && !this.glance?.shouldPollScreenAnswers?.()) return;
    const at = Date.now();
    if (at - (this.followedAt ?? 0) < (this.following ? FOLLOW_STUCK : FOLLOW_EVERY)) return;
    const waiting = (this.local ?? []).filter((i) => i.kind === "blocked" && !this.sending(i.agent.address));
    if (!waiting.length) return;
    this.following = true;
    this.followedAt = at;
    taskBag(this).replace("follow-prompts", cx.spawn(async (cx) => {
      try {
        const shown = (p) => JSON.stringify([p?.dialog, p?.question, p?.cursor, p?.options.map((o) => [o.label, o.checked])]);
        let changed = false;
        for (const i of waiting) {
          const before = shown(this.prompts.get(i.agent.address)?.prompt);
          if (await this.rereadPrompt(i.agent.address) && shown(this.prompts.get(i.agent.address)?.prompt) !== before) changed = true;
          if (taskBag(this).closed) return;
        }
        if (changed) {
          this.publish();
          cx.notify();
        }
      } finally {
        this.following = false;
      }
    }));
  }

  // The git folders of the repos with a resting agent; a linked worktree shares its checkout's.
  async watchRepos(tops, cx) {
    const dirs = new Set();
    for (const top of tops) {
      if (!this.gitDirs.has(top)) {
        const r = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: top });
        this.gitDirs.set(top, r.code === 0 ? r.stdout.trim() : "");
      }
      if (this.gitDirs.get(top)) dirs.add(this.gitDirs.get(top));
    }
    this.wanted = dirs;
    capMap(this.gitDirs, 200);
    for (const [dir, pending] of this.watches ?? []) {
      if (!dirs.has(dir)) {
        pending?.cancel?.();
        this.watches.delete(dir);
      }
    }
    for (const dir of dirs) this.watchRepo(dir, cx);
  }

  stopWatches() {
    this.wanted?.clear();
    for (const pending of this.watches?.values() ?? []) pending?.cancel?.();
    this.watches?.clear();
  }

  watchRepo(dir, cx) {
    if (this.looping.has(dir)) return;
    this.looping.add(dir);
    taskBag(this).track(cx.spawn(async (cx) => {
      try {
        while (this.wanted.has(dir) && !taskBag(this).closed) {
          const pending = watchFolder(dir);
          this.watches?.set(dir, pending);
          const changed = await pending;
          if (this.watches?.get(dir) === pending) this.watches.delete(dir);
          if (!this.wanted.has(dir) || taskBag(this).closed || !gitStateChanged(dir, changed)) continue;
          await cx.sleep(WATCH_SETTLE);
          if (taskBag(this).closed) return;
          for (const [top, d] of this.gitDirs) if (d === dir) this.dirty.add(top);
          this.scanLocal(cx);
        }
      } catch {
        // The folder is gone; the next scan watches it again if a repo still uses it.
      } finally {
        this.watches?.delete(dir);
        this.looping.delete(dir);
      }
    }));
  }
}
