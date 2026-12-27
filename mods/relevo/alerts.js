import { ASKED, asksInProse } from "./lib/agent-ask.js";
import * as herdr from "herdr";
import { accountOf, knownAccount, routing } from "./accounts.js";
import { contextOfPath, inFocus } from "./context.js";
import { CONTEXTS, FALLBACK } from "./config.js";
import { runsOut, clock, FIVE_HOURS, WEEK, windowLabel } from "./lib/time.js";
import { bestAlternate } from "./lib/quota-routing.js";
import { newResults } from "./lib/run-alerts.js";
import { batchScope } from "./lib/workflow-preferences.js";
import { VERDICT } from "./lib/run-words.js";
import { lastReview } from "./lib/workflow-navigation.js";
import { HANDOFF_AT } from "./lib/account-status.js";
import { MCP_WAIT_REASON, stopReason } from "./lib/elsewhere.js";
import { cacheState, kTokens } from "./lib/pulse.js";
import { AGENT_CONTEXT, freshContext } from "./usage-scan.js";
import {
  agentTag, cacheTag, bgTag, quotaTag, reviewTag, prEntityId, prTag, prTagsFor,
  mergedTag, resultTag, batchTag, isRelevoTag, legacyGroup,
} from "./lib/system-alerts.js";

const ALERTED = "relevo.alerted";
const KNOWN = "relevo.reviews.known";
const BANNER = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
const HERDR_APP = "dev.herdr.app";

// terminal-notifier lets a click bring Herdr forward and run the alert's action; osascript can only show it.
// Only a find is kept, so installing it later works without a restart.
let tools = null;
let toolsPending = null;
let nextGen = 0;
const posted = new Map();
const hasSystemNotify = () => typeof herdr.systemNotify === "function";
const hostHandlesSystemToast = () => hasSystemNotify() && herdr.settings?.()?.notifications === "system";

function isFocusedAgent(foc, address, a) {
  if (!foc) return false;
  const activeTerm = foc.shown ?? foc.terminal;
  if (foc.agent || activeTerm) return foc.agent === address || activeTerm === address;
  return Boolean(a?.pane && foc.pane === a.pane);
}

const findTools = () => {
  if (tools) return Promise.resolve(tools);
  if (!toolsPending) {
    toolsPending = herdr.exec("sh", ["-c", 'printf "%s\\n%s\\n" "$(command -v terminal-notifier)" "$(command -v herdr-app)"'])
      .then((r) => {
        const [notifier, app] = r.stdout.split("\n");
        const found = { notifier: notifier || null, app: app || null };
        if (found.notifier) tools = found;
        return found;
      }, () => ({ notifier: null, app: null }))
      .finally(() => { toolsPending = null; });
  }
  return toolsPending;
};

const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

// The shell command a click runs: the same Herdr command the toast's own action would.
export function clickCommand(app, action) {
  if (!app || !action?.name || !/^[\w.:-]+$/.test(action.name)) return null;
  return [quote(app), "do", action.name, ...(action.args ? [quote(JSON.stringify(action.args))] : [])].join(" ");
}

const safeArg = (s) => {
  const v = String(s ?? "");
  return v.startsWith("-") ? ` ${v}` : v;
};
const safeGroup = (g) => (typeof g === "string" && /^[A-Za-z0-9_.:/-]+$/.test(g) && !g.startsWith("-") ? g : null);

async function legacyBanner(title, body = "", action = null, group = null, tag = null, gen = null) {
  const { notifier, app } = await findTools();
  // Bail if this alert was dismissed or superseded while tool discovery was pending.
  if (tag && posted.get(tag)?.gen !== gen) return;
  if (!notifier) return herdr.exec("osascript", ["-e", BANNER, "--", String(title ?? ""), String(body ?? "")]).catch(() => {});
  const click = clickCommand(app, action), grp = safeGroup(group);
  herdr.exec(notifier, ["-title", safeArg(title), "-message", safeArg(body || " "), "-activate", HERDR_APP,
    ...(click ? ["-execute", click] : []), ...(grp ? ["-group", grp] : [])]).catch(() => {});
}

async function takeBack(group) {
  const { notifier } = await findTools(), grp = safeGroup(group);
  if (notifier && grp) herdr.exec(notifier, ["-remove", grp]).catch(() => {});
}

// Guarded withdrawal for automatic resolution/focus paths: only removes tags posted by this copy.
export function dismissPosted(tag) {
  if (typeof tag !== "string" || !tag) return false;
  const entry = posted.get(tag);
  if (!entry) return false;
  posted.delete(tag);
  if (entry.mode === "native" && typeof herdr.withdrawSystemNotification === "function") {
    try { herdr.withdrawSystemNotification(tag); } catch {}
  } else if (entry.mode === "legacy") {
    void takeBack(legacyGroup(tag));
  }
  return true;
}

// Unconditional withdrawal for notification click handling, where another copy or prior run may have posted the tag.
export function withdrawTag(tag) {
  if (typeof tag !== "string" || !tag) return;
  const entry = posted.get(tag);
  if (!entry && !isRelevoTag(tag)) return;
  posted.delete(tag);
  if (entry?.mode !== "legacy" && typeof herdr.withdrawSystemNotification === "function") {
    try { herdr.withdrawSystemNotification(tag); } catch {}
  } else if (entry?.mode === "legacy") {
    void takeBack(legacyGroup(tag));
  }
}

export function resetAlertsForTest() {
  posted.clear();
  tools = null;
  toolsPending = null;
  nextGen = 0;
}

// Herdr's toast only shows inside its window, so with another app in front the alert also goes to the OS.
// Uses native systemNotify on Herdr 0.1.22+, falling back to terminal-notifier/osascript on older builds or error.
function banner(title, body = "", action = null, tag = null) {
  if (herdr.window?.()?.active !== false) return false;
  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle) return false;
  const cleanTag = tag || `notice:${cleanTitle.slice(0, 48)}`;
  const gen = ++nextGen;
  if (hasSystemNotify()) {
    const payload = { tag: cleanTag, title: cleanTitle, ...(body ? { body: String(body) } : {}) };
    try {
      herdr.systemNotify(payload);
      posted.set(cleanTag, { mode: "native", gen });
      return true;
    } catch { /* fall through to legacy banner */ }
  }
  if (tag) posted.set(tag, { mode: "legacy", gen });
  void legacyBanner(title, body, action, tag ? legacyGroup(tag) : null, tag, gen);
  return true;
}

function notify(n, tag = null) {
  herdr.notify(n);
  if (hostHandlesSystemToast()) return false;
  return banner(n.title, n.body, n.action, tag);
}

// An agent that starts asking or finishes while Herdr is behind another app; the window has its own marks.
export class AgentWatch {
  constructor() {
    this.asked = new Set();
    this.posted = new Set();
  }

  tick(snap = null) {
    const now = new Map((snap?.agentsList ?? herdr.agents()).map((a) => [a.address, a]));
    const terms = new Map((snap?.termsList ?? herdr.terminals()).map((k) => [k.address, k]));
    const contexts = herdr.shared(AGENT_CONTEXT) ?? {};
    const activeWin = herdr.window?.()?.active !== false;
    const foc = activeWin ? herdr.focused?.() : null;
    for (const address of [...this.posted]) {
      if (!now.has(address) || (activeWin && isFocusedAgent(foc, address, now.get(address)))) {
        dismissPosted(agentTag(address));
        this.posted.delete(address);
        this.asked.delete(address);
      }
    }
    const snapOf = (address, a) => {
      const labels = terms.get(address)?.labels;
      const stop = labels?.["agent.stop"] ? stopReason(labels["agent.stop"]) : null;
      const mcp = labels?.["agent.mcp"] ? MCP_WAIT_REASON : null;
      return { status: a.status, stop, mcp, ask: asksInProse(a, labels, contexts[address]) ? ASKED : null };
    };
    const next = new Map([...now].map(([address, a]) => [address, snapOf(address, a)]));
    if (this.before) {
      const folders = new Map((snap?.panesList ?? herdr.panes()).map((p) => [p.pane, p.cwd]));
      for (const [address, a] of now) {
        const was = this.before.get(address), cur = next.get(address), tag = agentTag(address);
        if (!was || (was.status === cur.status && was.stop === cur.stop && was.mcp === cur.mcp && was.ask === cur.ask)) continue;
        const asks = cur.status === "blocked" || Boolean(cur.stop) || Boolean(cur.mcp) || Boolean(cur.ask);
        // Answered or resumed from anywhere: its banner goes too.
        if ((was.status === "blocked" || this.asked.has(address) || (this.posted.has(address) && cur.status !== "done")) && !asks) {
          this.asked.delete(address);
          this.posted.delete(address);
          dismissPosted(tag);
        }
        const labelUrgent = cur.status === "done" && (Boolean(cur.stop) || Boolean(cur.mcp) || Boolean(cur.ask));
        const statusChanged = was.status !== cur.status;
        if ((!statusChanged && !labelUrgent) || (cur.status !== "blocked" && cur.status !== "done") || !inFocus(contextOfPath(folders.get(a.pane)))) continue;
        if (asks) this.asked.add(address);
        else this.asked.delete(address);
        // Herdr core already posts OS notifications for Blocked/Done status transitions in system mode.
        if (hostHandlesSystemToast() && statusChanged) continue;
        const name = a.tab_name || a.space_name || address;
        const body = cur.status === "blocked" ? (herdr.shared("relevo.reasons")?.[address] || cur.mcp) : (cur.stop ?? cur.mcp ?? (cur.ask ? herdr.shared("relevo.reasons")?.[address] ?? cur.ask : a.space_name));
        const sent = banner(asks ? `${name} needs you` : `${name} finished`, body,
          { name: "agent.focus", args: { terminal: address } }, tag);
        if (sent) this.posted.add(address);
      }
    }
    this.before = next;
  }
}

// One alert per (agent, message) when a large (>=150k) 1h prompt cache has <=10 min left before expiring.
const CACHE_ALERTED = "relevo.cache.alerted";
export async function cacheExpiryAlerts(contexts, agentsList = herdr.agents(), panesList = herdr.panes(), nowSec = Date.now() / 1000) {
  if (!contexts) return;
  const due = [];
  const seen = { ...(herdr.shared(CACHE_ALERTED) ?? {}) };
  const paneCwd = new Map(panesList.map((p) => [p.pane, p.cwd]));
  let changed = false;
  for (const a of agentsList) {
    const ctx = contexts[a.address];
    if (!ctx) {
      dismissPosted(cacheTag(a.address));
      continue;
    }
    const state = cacheState(ctx, a.status, nowSec);
    if (!state.expiring) dismissPosted(cacheTag(a.address));
    if (!(state.expiring || state.cold) || seen[a.address] === ctx.at) continue;
    const cwd = paneCwd.get(a.pane) ?? a.cwd;
    if (!inFocus(contextOfPath(cwd))) continue;
    seen[a.address] = ctx.at;
    changed = true;
    due.push(a);
  }
  const active = new Set(agentsList.map((a) => a.address));
  for (const addr of Object.keys(seen)) {
    if (!active.has(addr)) { delete seen[addr]; changed = true; }
  }
  for (const tag of [...posted.keys()]) {
    if (tag.startsWith("cache:") && !active.has(tag.slice(6))) dismissPosted(tag);
  }
  if (changed) herdr.setShared(CACHE_ALERTED, seen);
  // The shared reading stops while the window is inactive, so each one is read again before saying anything.
  for (const a of due) {
    const ctx = await freshContext(a.address), state = cacheState(ctx, a.status, nowSec);
    if (!state.expiring) {
      dismissPosted(cacheTag(a.address));
      continue;
    }
    herdr.setShared(CACHE_ALERTED, { ...herdr.shared(CACHE_ALERTED), [a.address]: ctx.at });
    const name = a.tab_name || a.space_name || a.address;
    const mins = Math.max(1, Math.ceil(state.left / 60));
    notify({
      title: `${name} prompt cache expires in ${mins}m`,
      body: `${kTokens(ctx.context)} context will rewrite on the next message unless you reply soon.`,
      level: "warning",
      action: { name: "agent.focus", args: { terminal: a.address } },
    }, cacheTag(a.address));
  }
}

// A background task (⧗) that finished: the hook clears agent.wait on the next Stop.
export class BackgroundWatch {
  constructor() {
    this.waiting = new Map();
    this.posted = new Set();
  }

  tick(snap = null) {
    const now = new Map((snap?.termsList ?? herdr.terminals()).filter((k) => k.state === "live").map((k) => [k.address, k]));
    const activeWin = herdr.window?.()?.active !== false;
    const foc = activeWin ? herdr.focused?.() : null;
    for (const address of [...this.posted]) {
      if (!now.has(address) || (activeWin && isFocusedAgent(foc, address, null))) {
        dismissPosted(bgTag(address));
        this.posted.delete(address);
      }
    }
    for (const [address, before] of this.waiting) {
      const k = now.get(address);
      if (!k || k.labels?.["agent.wait"] === "watch" || !inFocus(contextOfPath(k.cwd))) continue;
      herdr.playSound("sounds/bg-done.mp3");
      const sent = notify({
        title: "Background work finished",
        body: `${before.where ?? (String(k.cwd ?? "").split("/").pop() || "An agent")}: ${before.labels?.["agent.bg"] ?? ""}`.trim(),
        level: "success",
        action: { name: "agent.focus", args: { terminal: address } },
      }, bgTag(address));
      if (sent) this.posted.add(address);
    }
    this.waiting = new Map([...now].filter(([, k]) => k.labels?.["agent.wait"] === "watch"));
  }
}

// One soft alert per account window at 80% and another at 95%, again only after it resets.
// At 95% an account's alert offers to continue its agent with another account, before it stops.
export function quotaAlerts(quotas, opts = {}) {
  const first = herdr.shared(ALERTED) == null, seen = { ...(herdr.shared(ALERTED) ?? {}) };
  const routeOpts = routing(opts);
  let changed = first;
  for (const [key, q] of Object.entries(quotas)) {
    for (const [name, w] of [["5h", q?.h5], ["7d", q?.d7]]) {
      const full = w?.pct >= HANDOFF_AT, id = `${key}.${name}${full ? ".full" : ""}`;
      // Some sources compute the reset from "now + remaining", so it drifts by seconds.
      const resets = Math.round((w?.resets ?? 0) / 3600);
      if (!w || w.pct < 80 || seen[id] === resets) continue;
      seen[id] = resets;
      changed = true;
      const context = CONTEXTS.find((c) => c.account === key);
      if (first || (context && !inFocus(context.key))) continue;
      herdr.playSound("sounds/quota.mp3");
      const handoff = full && knownAccount(key);
      const alt = handoff ? bestAlternate(key, FALLBACK, quotas, routeOpts) : null;
      const detail = alt ? [alt.room != null ? `${alt.room}% room` : null, alt.reason ?? null].filter(Boolean).join(" · ") : "";
      const out = runsOut(w, name === "5h" ? FIVE_HOURS : w.span ?? WEEK);
      const when = w.pct >= 100 ? "" : out ? ` · 100% at ${clock(out)}` : "";
      notify({
        title: `${accountOf(key).label} at ${w.pct}% (${name === "5h" ? name : windowLabel(w, name)})${when}`,
        level: "warning",
        ...(handoff
          ? {
            body: alt
              ? `Click to continue on ${accountOf(alt.key).label}${detail ? ` (${detail})` : ""}`
              : "Click to continue its agent with another account",
            action: { name: `relevo.handoff-from-${key}` },
          }
          : {}),
      }, quotaTag(key, name, handoff));
    }
  }
  if (changed) herdr.setShared(ALERTED, seen);
}

// New review requests and contributors' PRs since the last look.
export function reviewAlerts(requested, contextOf) {
  if (!requested.length) dismissPosted(reviewTag());
  const stored = herdr.shared(KNOWN), known = new Set(stored ?? []);
  const fresh = requested.filter((p) => !known.has(p.url));
  if (fresh.length && stored != null) {
    const shown = fresh.filter((p) => inFocus(contextOf(p.repo)));
    if (shown.length) {
      herdr.playSound("sounds/review.mp3");
      notify({
        title: shown.length > 1 ? `${shown.length} PRs to review` : shown[0].unasked ? "New pull request" : "Review requested",
        body: shown.map((p) => `${p.repo.split("/")[1]} #${p.number} · ${p.title}`).join("\n"),
        level: "info",
        action: { name: "layout.show", args: { id: "panel" } },
      }, reviewTag());
    }
  }
  if (fresh.length || stored == null) herdr.setShared(KNOWN, requested.map((p) => p.url));
}

// Changes on your PRs; the click opens the Inbox.
const LOUD = new Set(["ci-failed", "threads", "changes"]);
const LEVEL = { "ci-failed": "warning", changes: "warning", threads: "info", "ci-passed": "success", approved: "success" };

// A merged PR whose worktree is still here offers to clean it up from the Inbox.
export function mergedAlert(e, tree, contextOf) {
  for (const tag of prTagsFor(e)) dismissPosted(tag);
  if (!inFocus(contextOf(e.repo))) return;
  const note = !tree ? undefined : tree.dirty ? `${tree.branch}: its worktree has uncommitted changes`
    : `${tree.branch}: its worktree can go, Remove is in the Inbox`;
  notify({ title: e.title, body: note, level: "success", action: { name: "relevo.panel-reviews" } }, mergedTag(e));
}

export function prAlerts(events, contextOf) {
  const shown = events.filter((e) => inFocus(contextOf(e.repo)));
  if (shown.some((e) => LOUD.has(e.kind))) herdr.playSound("sounds/review.mp3");
  for (const e of shown) notify({ title: e.title, level: LEVEL[e.kind], action: { name: "relevo.panel-reviews" } }, prTag(e));
}

export function reconcilePrAlerts(prState) {
  const byId = new Map([...(prState ?? [])].map(([url, state]) => [prEntityId({ url }), state]));
  for (const tag of [...posted.keys()]) {
    const match = /^pr:(.+):(ci|threads|decision)$/.exec(tag);
    if (!match) continue;
    const [, id, topic] = match;
    const state = byId.get(id);
    if (
      !state
      || (topic === "threads" && state.threads === 0)
      || (topic === "decision" && state.decision !== "CHANGES_REQUESTED" && state.decision !== "APPROVED")
    ) dismissPosted(tag);
  }
}

// A run result that now waits on you; the click opens Reviews with that result selected.
const NOTIFIED = "relevo.runs.notified";
export function runResultAlerts(tasks) {
  const stored = herdr.shared(NOTIFIED), { fresh, marks } = newResults(stored ?? null, tasks);
  const waitingIds = new Set(tasks.filter((task) => task.state === "needs_you").map((task) => task.id));
  for (const tag of [...posted.keys()]) {
    if (tag.startsWith("result:") && !waitingIds.has(tag.slice(7))) dismissPosted(tag);
  }
  const shown = fresh.filter((t) => inFocus(contextOfPath(batchScope(t))));
  for (const task of shown) {
    const review = lastReview(task), who = task.reviewer?.label ?? task.reviewer?.address, verdict = VERDICT[review?.report.status];
    notify({
      title: `Result ready · ${task.title}`,
      body: who && verdict ? `${who} ${verdict.toLowerCase()}` : undefined,
      level: "success", action: { name: `relevo.reveal-result-${task.id}` },
    }, resultTag(task.id));
  }
  // Merged with what another Relevo copy stored, so an older read can't drop a mark; marks of gone tasks go.
  const ids = new Set(tasks.map((task) => task.id));
  const next = [...new Set([...marks, ...(stored ?? []).filter((m) => ids.has(String(m).split("@")[0]))])];
  if (stored == null || JSON.stringify(stored) !== JSON.stringify(next)) herdr.setShared(NOTIFIED, next);
}

// Several results accepted at once; the click opens their run.
export function batchAlert(tasks, goalId) {
  const repos = [...new Set(tasks.map((task) => batchScope(task)?.split("/").pop()).filter(Boolean))];
  notify({
    title: `Batch accepted · ${tasks.length} ${tasks.length === 1 ? "result" : "results"}`,
    body: [repos.join(", "), tasks.map((task) => task.title).slice(0, 3).join(" · ")].filter(Boolean).join(" · "),
    level: "success", timeout: 6000, action: { name: `relevo.workflow-${goalId}` },
  }, batchTag(goalId));
}
