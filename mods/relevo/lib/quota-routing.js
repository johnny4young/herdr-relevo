// Pre-flight quota risk and alternate-account routing shared by Inbox, Runs, Deep review and Handoff alerts.
import { staleQuotaAge } from "./account-status.js";
import { marginOf } from "./margin.js";
import { fullIn, windowLabel } from "./time.js";

export const NEAR_FULL = 90;
export const TIGHT_MINUTES = 15;
export const NEAR_RESET_MINUTES = 30;
export const AUTO_RESUME_MAX_SECONDS = 24 * 3600;
export const QUOTA_STRATEGIES = ["least-used", "expiring-first", "wait-for-reset"];
export const ROUTING_PAUSED = "relevo.quota.paused";
// { account: { at, resets, terminal } }: the accounts out of Fable, with room for every other model.
export const FABLE_LIMITS = "relevo.quota.fable";

const EXPIRING_REASON_HOURS = 24;
const EXPIRING_MIN_FREE = 10;
const FALLBACK_HORIZON_HOURS = 7 * 24;

export const usedOf = (q) => Math.max(q?.h5?.pct ?? 0, q?.d7?.pct ?? 0);
export const tightWindow = (q) => ((q?.h5?.pct ?? 0) >= (q?.d7?.pct ?? 0) ? "5h" : windowLabel(q?.d7, "7d"));
export const quotaStrategy = (cfg) => (QUOTA_STRATEGIES.includes(cfg?.QUOTA_STRATEGY) ? cfg.QUOTA_STRATEGY : "least-used");
export const isWaitStrategy = (strategy) => strategy === "wait-for-reset";

// Where an agent goes when it has to move anyway: a pause, a block or the person's choice.
export const movedRoute = (route) => (isWaitStrategy(route.strategy) ? { ...route, strategy: "least-used" } : route);

export const isResetNear = (resetsAt, now = Date.now() / 1000, thresholdMinutes = NEAR_RESET_MINUTES) =>
  Number.isFinite(resetsAt) && resetsAt > now && (resetsAt - now) <= thresholdMinutes * 60;

export const shouldPreferWait = ({ strategy = "least-used", resetsAt = null, now = Date.now() / 1000, thresholdMinutes = NEAR_RESET_MINUTES } = {}) =>
  resetsAt > now && (isWaitStrategy(strategy) || isResetNear(resetsAt, now, thresholdMinutes));

export const isFable = (model) => /\bfable\b/i.test(model ?? "");
export const fableLimit = (limits, key, model, now = Date.now() / 1000) => (isFable(model) && limits?.[key]?.resets > now ? limits[key] : null);
// Matches FABLE_JQ in hooks/relevo-labels.sh.
export const FABLE_LIMIT_TEXT = /\bfable(?: [0-9.]+)?(?: weekly)? limit\b/i;

function assistantText(message) {
  if (typeof message === "string") return message;
  if (Array.isArray(message?.content)) {
    return message.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  }
  return typeof message?.content === "string" ? message.content : "";
}

// Last meaningful turn in a Claude JSONL session transcript tail. Only structured API error records count as limits.
export function transcriptTurn(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (!e || typeof e !== "object" || e.isSidechain === true) continue;
    const ms = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    const at = Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    if (e.type === "user" && !e.isMeta) return { kind: "user", at };
    if (e.type !== "assistant") continue;
    if (e.isApiErrorMessage === true) {
      const msg = assistantText(e.message);
      const err = String(e.error ?? "").toLowerCase();
      const rateLimit = err === "rate_limit" || (!err && e.message?.model === "<synthetic>" && FABLE_LIMIT_TEXT.test(msg));
      if (!rateLimit) return { kind: "error", at, error: err || "error" };
      return { kind: FABLE_LIMIT_TEXT.test(msg) ? "fable_limit" : "rate_limit", at, text: msg };
    }
    if (e.message?.model && e.message.model !== "<synthetic>") {
      return { kind: "answer", at, model: e.message.model };
    }
  }
  return null;
}

export const normalizePaused = (raw) =>
  new Set((Array.isArray(raw) || raw instanceof Set ? [...raw] : []).filter((k) => typeof k === "string" && k));

export function togglePaused(raw, key) {
  const next = normalizePaused(raw);
  if (typeof key === "string" && key) {
    if (next.has(key)) next.delete(key);
    else next.add(key);
  }
  return [...next].sort();
}

// Short reset hint when an account's weekly window has room that would expire soon.
export function expiringReason(q, now = Date.now() / 1000) {
  const d7 = q?.d7;
  if (!d7 || !Number.isFinite(d7.resets) || d7.resets <= now) return null;
  const secs = d7.resets - now;
  const free = Math.max(0, 100 - (d7.pct ?? 0));
  if (secs / 3600 > EXPIRING_REASON_HOURS || free <= EXPIRING_MIN_FREE) return null;
  if (secs < 3600) {
    const mins = Math.max(1, Math.round(secs / 60));
    return mins >= 60 ? "resets in 1h" : `resets in ${mins}m`;
  }
  return `resets in ${Math.round(secs / 3600)}h`;
}

// Returns null while an account has comfortable room, else why starting new work there is risky.
export function quotaRisk(q, { nearFull = NEAR_FULL, tightMinutes = TIGHT_MINUTES, now = Date.now() / 1000, fable = null } = {}) {
  if (!q && !fable) return null;
  if (q?.blocked) return { level: "blocked", pct: Math.round(usedOf(q)), minutes: 0, window: null, reason: `is blocked (${q.blocked.reason})` };
  const pct = Math.round(usedOf(q)), win = tightWindow(q), age = staleQuotaAge(q, now);
  const winNote = (w) => (age ? `${w}, ${age}` : w);
  if (pct >= 100) return { level: "full", pct, minutes: 0, window: win, reason: `is full (${winNote(win)})` };
  if (fable) return { level: "fable", pct, minutes: 0, window: "7d", reason: "Fable limit reached" };
  const m5 = fullIn(q.h5, now), m7 = fullIn(q.d7, now);
  const minutes = [m5, m7].filter((m) => m != null).sort((a, b) => a - b)[0] ?? null;
  if (minutes !== null && minutes <= tightMinutes) {
    const w = m5 === minutes ? "5h" : windowLabel(q.d7, "7d");
    return { level: "tight", pct, minutes, window: w, reason: `fills in ${minutes}m (${winNote(w)})` };
  }
  if (pct >= nearFull) return { level: "near", pct, minutes, window: win, reason: `is at ${pct}% (${winNote(win)})` };
  return null;
}

function expiringScore(q, now) {
  if (marginOf(q) == null) return -1;
  const d7 = q.d7;
  if (d7 && Number.isFinite(d7.resets) && d7.resets > now) {
    const hoursLeft = Math.max((d7.resets - now) / 3600, 1 / 60);
    const free = Math.max(0, 100 - (d7.pct ?? 0));
    return free / hoursLeft;
  }
  return Math.max(0, 100 - usedOf(q)) / FALLBACK_HORIZON_HOURS;
}

// Eligible alternates with comfortable room, ordered by strategy (known before unknown).
export function rankAlternates(key, candidates, quotas, opts = {}) {
  const { strategy = "least-used", now = Date.now() / 1000, disabled = null, model = null, limits = null, ...riskOpts } = opts;
  const mode = QUOTA_STRATEGIES.includes(strategy) ? strategy : "least-used";
  if (mode === "wait-for-reset") return [];
  const excluded = normalizePaused(disabled);
  const items = [...new Set(candidates)]
    .filter((k) => k && k !== key && !excluded.has(k) && !quotaRisk(quotas?.[k], { ...riskOpts, now, fable: fableLimit(limits, k, model, now) }))
    .map((k, i) => {
      const q = quotas?.[k];
      return {
        k, i, q,
        rank: 100 - (marginOf(q) ?? 0),
        score: mode === "expiring-first" ? expiringScore(q, now) : 0,
      };
    });
  items.sort((a, b) => {
    if (mode === "expiring-first" && Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return a.rank - b.rank || a.i - b.i;
  });
  return items.map(({ k, q }) => {
    const reason = mode === "expiring-first" ? expiringReason(q, now) : null;
    const age = staleQuotaAge(q, now), room = marginOf(q);
    return {
      key: k,
      room: room == null ? null : Math.max(0, Math.round(room)),
      ...(reason ? { reason } : {}),
      ...(age ? { age } : {}),
    };
  });
}

// Best alternate account with comfortable room, preferring known lowest usage over unknown.
export function bestAlternate(key, candidates, quotas, opts = {}) {
  return rankAlternates(key, candidates, quotas, opts)[0] ?? null;
}
