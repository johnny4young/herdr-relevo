import { ASKED, asksInProse } from "./lib/agent-ask.js";
import { REVIEWER_SESSION_LABEL } from "./lib/agent-wait.js";
import * as herdr from "herdr";
import { agents, exec, panes, terminals, playSound, notify as toast, shared, setShared, window, focused, settings } from "herdr";
import { accountOf, knownAccount, routing } from "./accounts.js";
import { contextOfPath, inFocus } from "./context.js";
import * as config from "./config.js";
import { CONTEXTS, FALLBACK } from "./config.js";
import { runsOut, clock, FIVE_HOURS, WEEK, windowLabel } from "./lib/time.js";
import { bestAlternate, isWaitStrategy, movedRoute, shouldPreferWait } from "./lib/quota-routing.js";
import { limitResetAt, limitWait } from "./lib/limit-wait.js";
import { caoWait } from "./lib/cao.js";
import { handoffModel, waitTargets } from "./handoff.js";
import { newResults } from "./lib/run-alerts.js";
import { batchScope } from "./lib/workflow-preferences.js";
import { VERDICT } from "./lib/run-words.js";
import { lastReview } from "./lib/workflow-navigation.js";
import { HANDOFF_AT, staleQuotaAge } from "./lib/account-status.js";
import { MCP_WAIT_REASON, stopReason } from "./lib/elsewhere.js";
import { cacheState, kTokens } from "./lib/pulse.js";
import { AGENT_CONTEXT, freshContext } from "./usage-scan.js";
import {
  agentTag, cacheTag, bgTag, quotaTag, reviewTag, prEntityId, prTag, prTagsFor, agentTags, rowTags,
  mergedTag, resultTag, batchTag, isRelevoTag, legacyGroup,
} from "./lib/system-alerts.js";
import { isLinux, notifyFallback } from "./lib/platform.js";

const ALERTED = "relevo.alerted";
const KNOWN = "relevo.reviews.known";
const HERDR_APP = "dev.herdr.app";

// terminal-notifier lets a click bring Herdr forward and run the alert's action; osascript can only show it.
// Only a find is kept, so installing it later works without a restart.
let tools = null;
let nextGen = 0;
// Alerts sent to the OS, by tag; `rows` are the Reviews rows that show the same news. Every view shares it.
const posted = new Map();
const usesNotifier = () => config.ALERTS_VIA === "terminal-notifier" && window()?.platform === "macos";
const hasSystemNotify = () => typeof herdr.systemNotify === "function" && !usesNotifier();
const hostHandlesSystemToast = () => hasSystemNotify() && settings()?.notifications === "system";

function isFocusedAgent(foc, address, a) {
  if (!foc) return false;
  const activeTerm = foc.shown ?? foc.terminal;
  if (foc.agent || activeTerm) return foc.agent === address || activeTerm === address;
  return Boolean(a?.pane && foc.pane === a.pane);
}

// Each caller looks for itself: a lookup from a view that closes never answers.
export const findTools = async () => tools ?? exec("sh", ["-c", 'printf "%s\\n%s\\n" "$(command -v terminal-notifier)" "$(command -v herdr-app)"'])
  .then((r) => {
    const [notifier, app] = r.stdout.split("\n");
    const found = { notifier: notifier || null, app: app || null };
    if (found.notifier) tools = found;
    return found;
  }, () => ({ notifier: null, app: null }));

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
  if (isLinux()) return notifyFallback(title, body);
  const { notifier, app } = await findTools();
  // Bail if this alert was dismissed or superseded while tool discovery was pending.
  if (tag && posted.get(tag)?.gen !== gen) return;
  if (!notifier) return notifyFallback(title, body);
  const click = clickCommand(app, action), grp = safeGroup(group);
  exec(notifier, ["-title", safeArg(title), "-message", safeArg(body || " "), "-activate", HERDR_APP,
    ...(click ? ["-execute", click] : []), ...(grp ? ["-group", grp] : [])]).catch(() => {});
}

async function takeBack(tag) {
  if (isLinux()) return;
  const { notifier } = await findTools(), grp = safeGroup(legacyGroup(tag));
  if (notifier && grp && !posted.has(tag)) exec(notifier, ["-remove", grp]).catch(() => {});
}

function takeDown(tag, native) {
  if (!native) return void takeBack(tag);
  try { herdr.withdrawSystemNotification?.(tag); } catch {}
}

// Withdraws an alert this run of the mod posted.
export function dismissPosted(tag) {
  const entry = posted.get(tag);
  if (!entry) return false;
  posted.delete(tag);
  takeDown(tag, entry.native);
  return true;
}

// Dismisses each posted `prefix` tag whose id is `gone`.
function dismissWhere(prefix, gone) {
  for (const tag of [...posted.keys()]) if (tag.startsWith(prefix) && gone(tag.slice(prefix.length))) dismissPosted(tag);
}

// The alerts whose news the row `id` shows.
export function dismissRowAlerts(id) {
  rowTags(id).forEach(dismissPosted);
  for (const [tag, { rows }] of [...posted]) if (rows.includes(id)) dismissPosted(tag);
}

// Also withdraws one posted before Herdr restarted or Relevo was updated, which `posted` no longer has.
export function withdrawTag(tag) {
  if (!dismissPosted(tag) && isRelevoTag(tag)) takeDown(tag, hasSystemNotify());
}

export function resetAlertsForTest() {
  posted.clear();
  tools = null;
  nextGen = 0;
}

// Herdr's toast only shows inside its window, so with another app in front the alert also goes to the OS.
// Uses systemNotify when Herdr has it and ALERTS_VIA doesn't rule it out, else terminal-notifier or osascript.
function banner(title, body = "", action = null, tag = null, rows = []) {
  if (window()?.active !== false) {
    // News seen in the window replaces an older alert still in the OS.
    dismissPosted(tag);
    return;
  }
  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle) return;
  const cleanTag = tag || `notice:${cleanTitle.slice(0, 48)}`;
  const gen = ++nextGen;
  if (hasSystemNotify()) {
    const payload = { tag: cleanTag, title: cleanTitle, ...(body ? { body: String(body) } : {}) };
    try {
      herdr.systemNotify(payload);
      posted.set(cleanTag, { native: true, gen, rows });
      return;
    } catch { /* fall through to legacy banner */ }
  }
  if (tag) posted.set(tag, { native: false, gen, rows });
  void legacyBanner(title, body, action, tag ? legacyGroup(tag) : null, tag, gen);
}

function notify(n, tag = null, rows = []) {
  toast(n);
  if (!hostHandlesSystemToast()) banner(n.title, n.body, n.action, tag, rows);
}

const asking = (x) => !x.waiting && (x.status === "blocked" || Boolean(x.stop || x.mcp || x.ask));

// An agent that starts asking or finishes while Herdr is behind another app; the window has its own marks.
export class AgentWatch {
  constructor() {
    this.before = null;
  }

  // Says whether a plan limit has just stopped an agent.
  tick(snap = null, nowSec = Date.now() / 1000) {
    const now = new Map((snap?.agentsList ?? agents()).map((a) => [a.address, a]));
    const terms = new Map((snap?.termsList ?? terminals()).map((k) => [k.address, k]));
    const contexts = shared(AGENT_CONTEXT) ?? {};
    const foc = window()?.active !== false ? focused() : null;
    dismissWhere("agent:", (address) => !now.has(address));
    dismissWhere("quota-wait:", (rest) => !waitTargets(rest.slice(0, rest.lastIndexOf("."))).length);
    for (const [address, a] of now) if (isFocusedAgent(foc, address, a)) agentTags(address).forEach(dismissPosted);
    const snapOf = (address, a) => {
      const term = terms.get(address), labels = term?.labels;
      const stopErr = labels?.["agent.stop"] || null;
      const limitWaits = limitWait(labels, { status: a.status, turn: term?.turn, now: nowSec }).kind === "waiting";
      const ask = !limitWaits && asksInProse(a, labels, contexts[address]) ? ASKED : null;
      const waiting = limitWaits || (!ask && Boolean(caoWait(labels, a.status)));
      const stop = stopErr && !waiting ? stopReason(stopErr) : null;
      const mcp = labels?.["agent.mcp"] ? MCP_WAIT_REASON : null;
      // As in waitTargets: at rest, so Wait can mark it.
      const limited = stopErr === "rate_limit" && !waiting && !["working", "blocked"].includes(a.status);
      return { status: a.status, stop, mcp, waiting, limited, ask };
    };
    const next = new Map([...now].map(([address, a]) => [address, snapOf(address, a)]));
    const stopped = Boolean(this.before) && [...next].some(([address, cur]) => cur.limited && this.before.get(address)?.limited === false);
    if (this.before) {
      const folders = new Map((snap?.panesList ?? panes()).map((p) => [p.pane, p.cwd]));
      for (const [address, a] of now) {
        const was = this.before.get(address), cur = next.get(address), tag = agentTag(address);
        if (!was || (was.status === cur.status && was.stop === cur.stop && was.mcp === cur.mcp && was.ask === cur.ask && was.waiting === cur.waiting)) continue;
        const asks = asking(cur);
        // Answered, resumed or left to wait from anywhere: its banner goes too.
        if (!asks && asking(was)) withdrawTag(tag);
        else if (!asks) dismissPosted(tag);
        if (cur.waiting) continue;
        const labelUrgent = cur.status === "done" && asks;
        const statusChanged = was.status !== cur.status;
        if ((!statusChanged && !labelUrgent) || (cur.status !== "blocked" && cur.status !== "done") || !inFocus(contextOfPath(folders.get(a.pane)))) continue;
        // In system mode Herdr already says it is blocked or done, but not why it stopped.
        if (hostHandlesSystemToast() && statusChanged && !labelUrgent) continue;
        const name = a.tab_name || a.space_name || address;
        const body = cur.status === "blocked" ? (shared("relevo.reasons")?.[address] || cur.mcp) : (cur.stop ?? cur.mcp ?? (cur.ask ? shared("relevo.reasons")?.[address] ?? cur.ask : a.space_name));
        banner(asks ? `${name} needs you` : `${name} finished`, body,
          { name: "agent.focus", args: { terminal: address } }, tag);
      }
    }
    this.before = next;
    return stopped;
  }
}

// One alert per (agent, message) when a large (>=150k) 1h prompt cache has <=10 min left before expiring.
const CACHE_ALERTED = "relevo.cache.alerted";
export async function cacheExpiryAlerts(contexts, agentsList = agents(), panesList = panes(), nowSec = Date.now() / 1000) {
  if (!contexts) return;
  const due = [];
  const seen = { ...(shared(CACHE_ALERTED) ?? {}) };
  const paneCwd = new Map(panesList.map((p) => [p.pane, p.cwd]));
  const reviewerAddrs = new Set(terminals().filter((k) => k?.labels?.[REVIEWER_SESSION_LABEL]).map((k) => k.address));
  let changed = false;
  for (const a of agentsList) {
    if (reviewerAddrs.has(a.address)) {
      dismissPosted(cacheTag(a.address));
      continue;
    }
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
  const active = new Set(agentsList.filter((a) => !reviewerAddrs.has(a.address)).map((a) => a.address));
  for (const addr of Object.keys(seen)) {
    if (!active.has(addr)) { delete seen[addr]; changed = true; }
  }
  dismissWhere("cache:", (address) => !active.has(address));
  if (changed) setShared(CACHE_ALERTED, seen);
  // The shared reading stops while the window is inactive, so each one is read again before saying anything.
  for (const a of due) {
    const ctx = await freshContext(a.address), state = cacheState(ctx, a.status, nowSec);
    if (!state.expiring) {
      dismissPosted(cacheTag(a.address));
      continue;
    }
    setShared(CACHE_ALERTED, { ...shared(CACHE_ALERTED), [a.address]: ctx.at });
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
  }

  tick(snap = null) {
    const now = new Map((snap?.termsList ?? terminals()).filter((k) => k.state === "live").map((k) => [k.address, k]));
    const foc = window()?.active !== false ? focused() : null;
    dismissWhere("bg:", (address) => !now.has(address) || isFocusedAgent(foc, address, null));
    for (const [address, before] of this.waiting) {
      const k = now.get(address);
      if (!k || k.labels?.["agent.wait"] === "watch" || !inFocus(contextOfPath(k.cwd))) continue;
      playSound("sounds/bg-done.mp3");
      notify({
        title: "Background work finished",
        body: `${before.where ?? (String(k.cwd ?? "").split("/").pop() || "An agent")}: ${before.labels?.["agent.bg"] ?? ""}`.trim(),
        level: "success",
        action: { name: "agent.focus", args: { terminal: address } },
      }, bgTag(address));
    }
    this.waiting = new Map([...now].filter(([, k]) => k.labels?.["agent.wait"] === "watch"));
  }
}

// What an alert's click does: move the account's agent, to the account named when one has room.
const alternateOf = (key, quotas, routeOpts) => bestAlternate(key, FALLBACK, quotas, { ...routeOpts, model: handoffModel(key) });

function handoffOffer(key, alt, reset = "") {
  const detail = alt ? [alt.room != null ? `${alt.room}% room` : null, alt.reason, alt.age].filter(Boolean).join(" · ") : "";
  return {
    body: reset + (alt ? `Click to continue on ${accountOf(alt.key).label}${detail ? ` (${detail})` : ""}` : "Click to continue its agent with another account"),
    action: { name: `relevo.handoff-from-${key}` },
  };
}

// One soft alert per account window at 80% and another at 95%, again only after it resets.
// At 95% an account's alert offers to wait for reset or continue its agent on another account. Waiting for the reset, it
// only says when, and comes again with Wait once the limit stops an agent.
export function quotaAlerts(quotas, opts = {}) {
  const first = shared(ALERTED) == null, seen = { ...(shared(ALERTED) ?? {}) };
  const now = opts.now ?? Date.now() / 1000;
  const routeOpts = routing({ ...opts, now }), waits = isWaitStrategy(routeOpts.strategy);
  let changed = first;
  for (const [key, q] of Object.entries(quotas)) {
    const blockedId = `${key}.blocked`, known = knownAccount(key), blockedTag = quotaTag(key, "blocked", known && "handoff");
    const resetsAt = limitResetAt(q, now), canWait = Boolean(known && resetsAt && waitTargets(key).length);
    if (q?.blocked) {
      const { reason } = q.blocked;
      if (seen[blockedId] !== reason) {
        seen[blockedId] = reason;
        changed = true;
        const context = CONTEXTS.find((c) => c.account === key);
        if (!first && (!context || inFocus(context.key))) {
          playSound("sounds/quota.mp3");
          notify({
            title: `${accountOf(key).label} blocked · ${reason}`,
            level: "warning",
            // A block has no reset, so waiting for one still offers to move its agent.
            ...(known ? handoffOffer(key, alternateOf(key, quotas, movedRoute(routeOpts))) : {}),
          }, blockedTag);
        }
      }
      continue;
    }
    if (blockedId in seen) {
      delete seen[blockedId];
      withdrawTag(blockedTag);
      changed = true;
    }
    for (const [name, w] of [["5h", q?.h5], ["7d", q?.d7]]) {
      const full = w?.pct >= HANDOFF_AT, near = `${key}.${name}.full`;
      const id = waits && canWait && w?.resets === resetsAt ? `${key}.${name}.wait` : full ? near : `${key}.${name}`;
      // Some sources compute the reset from "now + remaining", so it drifts by seconds.
      const resets = Math.round((w?.resets ?? 0) / 3600);
      if (!w || w.pct < 80 || seen[id] === resets) continue;
      seen[id] = resets;
      if (full) seen[near] = resets;
      changed = true;
      const context = CONTEXTS.find((c) => c.account === key);
      if (first || (context && !inFocus(context.key))) continue;
      playSound("sounds/quota.mp3");
      const reset = resetsAt ? `Resets ${clock(resetsAt, now)}` : "";
      const alt = full && known && !waits ? alternateOf(key, quotas, routeOpts) : null;
      const click = !full || !known ? null : canWait && (!alt || shouldPreferWait({ strategy: routeOpts.strategy, resetsAt, now })) ? "wait" : waits ? "usage" : "handoff";
      const out = runsOut(w, name === "5h" ? FIVE_HOURS : w.span ?? WEEK, now);
      const when = w.pct >= 100 ? "" : out ? ` · 100% at ${clock(out, now)}` : "";
      const qAge = staleQuotaAge(q, routeOpts.now);
      const winLabel = name === "5h" ? name : windowLabel(w, name);
      notify({
        title: `${accountOf(key).label} at ${w.pct}% (${winLabel}${qAge ? `, ${qAge}` : ""})${when}`,
        level: "warning",
        ...(click === "wait" ? { body: `${reset} · Click to wait`, action: { name: `relevo.wait-from-${key}` } }
          : click === "usage" ? { body: reset, action: { name: "relevo.account-usage" } }
            : click === "handoff" ? handoffOffer(key, alt, reset && `${reset} · `) : {}),
      }, quotaTag(key, name, click));
      if (click === "wait") dismissPosted(quotaTag(key, name, "usage"));
    }
  }
  if (changed) setShared(ALERTED, seen);
}

// New review requests and contributors' PRs since the last look.
export function reviewAlerts(requested, contextOf) {
  const waiting = new Set(requested.map((p) => `pr-${p.url}`));
  for (const [tag, { rows }] of [...posted]) if (tag.startsWith("review:") && !rows.some((id) => waiting.has(id))) dismissPosted(tag);
  const stored = shared(KNOWN), known = new Set(stored ?? []);
  const fresh = requested.filter((p) => !known.has(p.url));
  if (fresh.length && stored != null) {
    const shown = fresh.filter((p) => inFocus(contextOf(p.repo)));
    if (shown.length) {
      playSound("sounds/review.mp3");
      notify({
        title: shown.length > 1 ? `${shown.length} PRs to review` : shown[0].unasked ? "New pull request" : "Review requested",
        body: shown.map((p) => `${p.repo.split("/")[1]} #${p.number} · ${p.title}`).join("\n"),
        level: "info",
        action: { name: "layout.show", args: { id: "panel" } },
      }, reviewTag(shown[0]), shown.map((p) => `pr-${p.url}`));
    }
  }
  if (fresh.length || stored == null) setShared(KNOWN, requested.map((p) => p.url));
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
  notify({ title: e.title, body: note, level: "success", action: { name: "relevo.panel-reviews" } }, mergedTag(e),
    [`pr-${e.url}`, `land-${e.url}`, ...(tree ? [`wt-${tree.path}`] : [])]);
}

export function prAlerts(events, contextOf) {
  const shown = events.filter((e) => inFocus(contextOf(e.repo)));
  if (shown.some((e) => LOUD.has(e.kind))) playSound("sounds/review.mp3");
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
  const stored = shared(NOTIFIED), { fresh, marks } = newResults(stored ?? null, tasks);
  const waitingIds = new Set(tasks.filter((task) => task.state === "needs_you").map((task) => task.id));
  dismissWhere("result:", (id) => !waitingIds.has(id));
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
  if (stored == null || JSON.stringify(stored) !== JSON.stringify(next)) setShared(NOTIFIED, next);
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
