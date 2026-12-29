// Pre-flight quota risk and alternate-account routing shared by Inbox, Runs, Deep review and Handoff alerts.
import { fullIn, windowLabel } from "./time.js";

export const NEAR_FULL = 90;
export const TIGHT_MINUTES = 15;
export const NEAR_RESET_MINUTES = 30;
export const AUTO_RESUME_MAX_SECONDS = 24 * 3600;
export const WAIT_RESET_LABEL = "relevo.wait-reset";
export const WAIT_ARMED_LABEL = "relevo.wait-armed";
export const WAIT_GRACE_SECONDS = 60;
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

// Effective reset timestamp (seconds) for a near-full or full account, or null if unknown/expired.
export function limitResetAt(q, now = Date.now() / 1000, { minPct = 0 } = {}) {
  if (!q) return null;
  const future = (w) => (Number.isFinite(w?.resets) && w.resets > now ? w : null);
  const h5 = future(q.h5), d7 = future(q.d7);
  const fulls = [h5, d7].filter((w) => w && (w.pct ?? 0) >= 100);
  if (fulls.length) return Math.max(...fulls.map((w) => w.resets));
  if (minPct > 0) {
    const hot = [h5, d7].filter((w) => w && (w.pct ?? 0) >= minPct);
    if (!hot.length) return null;
    if (hot.length === 1) return hot[0].resets;
    if (h5 && h5.resets - now <= AUTO_RESUME_MAX_SECONDS) return h5.resets;
    return Math.max(...hot.map((w) => w.resets));
  }
  const primary = (q.h5?.pct ?? -1) >= (q.d7?.pct ?? -1) ? q.h5 : q.d7;
  const secondary = primary === q.h5 ? q.d7 : q.h5;
  if (future(primary)) return primary.resets;
  if (future(secondary) && ((secondary.pct ?? 0) >= NEAR_FULL || !primary)) return secondary.resets;
  return null;
}

export const isResetNear = (resetsAt, now = Date.now() / 1000, thresholdMinutes = NEAR_RESET_MINUTES) =>
  Number.isFinite(resetsAt) && resetsAt > now && (resetsAt - now) <= thresholdMinutes * 60;

export const shouldPreferWait = ({ strategy = "least-used", resetsAt = null, now = Date.now() / 1000, thresholdMinutes = NEAR_RESET_MINUTES } = {}) =>
  isWaitStrategy(strategy) || isResetNear(resetsAt, now, thresholdMinutes);

export const waitResetValue = (resetsAt = 0, markedAt = Math.floor(Date.now() / 1000), turn = 0) =>
  `${Math.max(0, Math.round(resetsAt || 0))}:${Math.max(0, Math.round(markedAt || 0))}:${Math.max(0, Number(turn) || 0)}`;

export function parseWaitReset(raw) {
  const m = /^(\d+):(\d+):(\d+)$/.exec(String(raw ?? ""));
  if (!m) return null;
  const markedAt = Number(m[2]);
  if (!markedAt) return null;
  return { resetsAt: Number(m[1]), markedAt, turn: Number(m[3]) };
}

export const waitArmedValue = (resetsAt = 0) => `${Math.max(0, Math.round(resetsAt || 0))}`;

export function parseWaitArmed(raw) {
  const m = /^(\d+)$/.exec(String(raw ?? ""));
  return m ? { resetsAt: Number(m[1]) } : null;
}

export function waitResetState(waitRaw, armedRaw, { stopError = null, resume = null, status = null, turn = 0, now = Date.now() / 1000, grace = WAIT_GRACE_SECONDS } = {}) {
  const wait = parseWaitReset(waitRaw);
  const armed = parseWaitArmed(armedRaw);
  const hasAny = Boolean(waitRaw) || Boolean(armedRaw);
  const resumeFailed = resume === "stale" || resume === "disabled";
  if (stopError === "rate_limit" && !resumeFailed) {
    if (wait) {
      if (status === "working" || (Number.isFinite(turn) && turn > wait.turn)) return { kind: "clear" };
      if (wait.resetsAt > 0 && now >= wait.resetsAt + grace) return { kind: "expired", ...wait };
      return { kind: "active", ...wait };
    }
    if (armed) {
      if (armed.resetsAt === 0 || now < armed.resetsAt + grace) return { kind: "promote", resetsAt: armed.resetsAt };
      return { kind: "clear" };
    }
    return hasAny ? { kind: "clear" } : { kind: "none" };
  }
  if (!resumeFailed && armed && (armed.resetsAt === 0 || now < armed.resetsAt + grace)) {
    return { kind: "armed", resetsAt: armed.resetsAt, clearWait: Boolean(waitRaw) };
  }
  return hasAny ? { kind: "clear" } : { kind: "none" };
}

export const isFable = (model) => /\bfable\b/i.test(model ?? "");
export const fableLimit = (limits, key, model, now = Date.now() / 1000) => (isFable(model) && limits?.[key]?.resets > now ? limits[key] : null);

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
  const pct = Math.round(usedOf(q)), win = tightWindow(q);
  if (pct >= 100) return { level: "full", pct, minutes: 0, window: win, reason: `is full (${win})` };
  if (fable) return { level: "fable", pct, minutes: 0, window: "7d", reason: "Fable limit reached" };
  const m5 = fullIn(q.h5, now), m7 = fullIn(q.d7, now);
  const minutes = [m5, m7].filter((m) => m != null).sort((a, b) => a - b)[0] ?? null;
  if (minutes !== null && minutes <= tightMinutes) {
    const w = m5 === minutes ? "5h" : windowLabel(q.d7, "7d");
    return { level: "tight", pct, minutes, window: w, reason: `fills in ${minutes}m (${w})` };
  }
  if (pct >= nearFull) return { level: "near", pct, minutes, window: win, reason: `is at ${pct}% (${win})` };
  return null;
}

function expiringScore(q, now) {
  if (!q) return -1;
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
        rank: q ? usedOf(q) : 100,
        score: mode === "expiring-first" ? expiringScore(q, now) : 0,
      };
    });
  items.sort((a, b) => {
    if (mode === "expiring-first" && Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return a.rank - b.rank || a.i - b.i;
  });
  return items.map(({ k, q }) => {
    const reason = mode === "expiring-first" ? expiringReason(q, now) : null;
    return {
      key: k,
      room: q ? Math.max(0, Math.round(100 - usedOf(q))) : null,
      ...(reason ? { reason } : {}),
    };
  });
}

// Best alternate account with comfortable room, preferring known lowest usage over unknown.
export function bestAlternate(key, candidates, quotas, opts = {}) {
  return rankAlternates(key, candidates, quotas, opts)[0] ?? null;
}
