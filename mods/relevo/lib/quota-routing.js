// Pre-flight quota risk and alternate-account routing shared by Inbox, Runs, Deep review and Handoff alerts.
import { FIVE_HOURS, WEEK, fullIn, windowLabel } from "./time.js";

export const NEAR_FULL = 90;
export const TIGHT_MINUTES = 15;
export const QUOTA_STRATEGIES = ["least-used", "expiring-first"];
export const ROUTING_PAUSED = "relevo.quota.paused";
export const MODEL_LIMITS = "relevo.quota.models";
export const MODEL_LIMIT_SEEN = "relevo.quota.models.seen";
export const SEPARATE_WEEKLY_MODELS = new Set(["fable"]);
export const MAX_STOP_AGE = 1800;

const EXPIRING_REASON_HOURS = 24;
const EXPIRING_MIN_FREE = 10;
const FALLBACK_HORIZON_HOURS = 7 * 24;
const MODEL_FAMILY_RE = /(?:^|[-_/:])(fable|opus|sonnet|haiku)(?:[-_.[\s]|$)/i;

export const usedOf = (q) => Math.max(q?.h5?.pct ?? 0, q?.d7?.pct ?? 0);
export const tightWindow = (q) => ((q?.h5?.pct ?? 0) >= (q?.d7?.pct ?? 0) ? "5h" : windowLabel(q?.d7, "7d"));
export const quotaStrategy = (cfg) => (QUOTA_STRATEGIES.includes(cfg?.QUOTA_STRATEGY) ? cfg.QUOTA_STRATEGY : "least-used");

export function modelFamily(model) {
  if (typeof model !== "string") return null;
  const s = model.trim().toLowerCase();
  if (!s || s === "ambiguous" || s === "<synthetic>") return null;
  const m = MODEL_FAMILY_RE.exec(s);
  return m ? m[1].toLowerCase() : null;
}

export function separateWeeklyModel(model) {
  const fam = modelFamily(model);
  return fam && SEPARATE_WEEKLY_MODELS.has(fam) ? fam : null;
}

export function modelLimitLabel(family) {
  const fam = modelFamily(family) ?? (typeof family === "string" ? family.trim().toLowerCase() : "");
  return fam ? fam[0].toUpperCase() + fam.slice(1) : "";
}

export function normalizeModelLimits(raw, now = Date.now() / 1000) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [account, families] of Object.entries(raw)) {
    if (typeof account !== "string" || !account || !families || typeof families !== "object") continue;
    const kept = {};
    for (const [rawFam, mark] of Object.entries(families)) {
      const fam = separateWeeklyModel(rawFam);
      if (!fam || !mark || typeof mark !== "object") continue;
      if (!Number.isFinite(mark.at) || !Number.isFinite(mark.resets) || mark.resets <= now) continue;
      kept[fam] = {
        at: mark.at,
        resets: mark.resets,
        ...(mark.estimated ? { estimated: true } : {}),
        ...(mark.inferred ? { inferred: true } : {}),
      };
    }
    if (Object.keys(kept).length) out[account] = kept;
  }
  return out;
}

export function modelLimitFor(raw, account, model, now = Date.now() / 1000) {
  const fam = separateWeeklyModel(model);
  if (!fam || typeof account !== "string" || !account) return null;
  const mark = raw?.[account]?.[fam];
  if (!mark || !Number.isFinite(mark.at) || !Number.isFinite(mark.resets) || mark.resets <= now) return null;
  return {
    account,
    family: fam,
    label: modelLimitLabel(fam),
    at: mark.at,
    resets: mark.resets,
    estimated: Boolean(mark.estimated),
    inferred: Boolean(mark.inferred),
  };
}

export function accountModelLimits(raw, account, now = Date.now() / 1000) {
  if (typeof account !== "string" || !account) return [];
  const entries = raw?.[account];
  if (!entries || typeof entries !== "object") return [];
  return Object.keys(entries)
    .sort()
    .map((fam) => modelLimitFor(raw, account, fam, now))
    .filter(Boolean);
}

export function shouldMarkModelLimit({ model, quota, stopAt, limitKind = "unknown", now = Date.now() / 1000 } = {}) {
  if (!separateWeeklyModel(model)) return false;
  if (!Number.isFinite(stopAt) || stopAt <= 0 || now - stopAt > MAX_STOP_AGE) return false;
  if (limitKind === "session" || limitKind === "weekly" || limitKind === "throttle") return false;
  if (limitKind === "model") return true;
  const hasWindow = Number.isFinite(quota?.h5?.pct) || Number.isFinite(quota?.d7?.pct);
  if (!hasWindow) return false;
  if ((quota.h5?.pct ?? 0) >= 100 || (quota.d7?.pct ?? 0) >= 100) return false;
  if (Number.isFinite(quota.h5?.resets) && quota.h5.resets - FIVE_HOURS > stopAt) return false;
  if (quota.h5?.pct === 0 && !quota.h5?.resets && (!Number.isFinite(quota.updated) || quota.updated < stopAt)) return false;
  if (usedOf(quota) >= NEAR_FULL && !(Number.isFinite(quota.updated) && quota.updated >= stopAt)) return false;
  return true;
}

export function setModelLimit(raw, account, model, quota, { stopAt = Date.now() / 1000, now = Date.now() / 1000, inferred = false } = {}) {
  const next = normalizeModelLimits(raw, now);
  const fam = separateWeeklyModel(model);
  if (!fam || typeof account !== "string" || !account) return next;
  const d7Reset = quota?.d7?.resets;
  const hasReset = Number.isFinite(d7Reset) && d7Reset > now;
  const resets = hasReset ? d7Reset : now + WEEK;
  const at = Number.isFinite(stopAt) ? stopAt : now;
  next[account] = {
    ...(next[account] ?? {}),
    [fam]: { at, resets, ...(hasReset ? {} : { estimated: true }), ...(inferred ? { inferred: true } : {}) },
  };
  return next;
}

export function clearModelLimit(raw, account, model = null, now = Date.now() / 1000) {
  const next = normalizeModelLimits(raw, now);
  if (typeof account !== "string" || !account || !next[account]) return next;
  if (model == null) {
    delete next[account];
    return next;
  }
  const fam = modelFamily(model) ?? String(model).trim().toLowerCase();
  delete next[account][fam];
  if (!Object.keys(next[account]).length) delete next[account];
  return next;
}

export function pruneModelLimitsForQuotas(raw, quotas, now = Date.now() / 1000) {
  const next = normalizeModelLimits(raw, now);
  for (const [account, families] of Object.entries(next)) {
    const q = quotas?.[account];
    const d7Reset = q?.d7?.resets;
    const standardFull = (q?.h5?.pct ?? 0) >= 100 || (q?.d7?.pct ?? 0) >= 100;
    for (const [fam, mark] of Object.entries(families)) {
      let cur = mark;
      if (mark.inferred && Number.isFinite(q?.updated) && q.updated >= mark.at) {
        // Retract an unconfirmed inferred mark only within MAX_STOP_AGE if a standard window hit 100%.
        if (standardFull && q.updated - mark.at <= MAX_STOP_AGE) {
          delete families[fam];
          continue;
        }
        cur = { at: mark.at, resets: mark.resets, ...(mark.estimated ? { estimated: true } : {}) };
        families[fam] = cur;
      }
      if (Number.isFinite(d7Reset) && d7Reset > now) {
        if (d7Reset > cur.resets + 3600) delete families[fam];
        else if (d7Reset < cur.resets) families[fam] = { at: cur.at, resets: d7Reset, ...(cur.inferred ? { inferred: true } : {}) };
      }
    }
    if (!Object.keys(families).length) delete next[account];
  }
  return next;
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
export function quotaRisk(q, { nearFull = NEAR_FULL, tightMinutes = TIGHT_MINUTES, now = Date.now() / 1000, modelLimit = null } = {}) {
  if (q) {
    const pct = Math.round(usedOf(q)), win = tightWindow(q);
    if (pct >= 100) return { level: "full", pct, minutes: 0, window: win, reason: `is full (${win})` };
  }
  if (modelLimit && Number.isFinite(modelLimit.resets) && modelLimit.resets > now) {
    const pct = q ? Math.round(usedOf(q)) : null;
    const label = modelLimit.label || modelLimitLabel(modelLimit.family);
    return { level: "model", pct, minutes: 0, window: modelLimit.family, model: modelLimit.family, reason: `${label} limit reached` };
  }
  if (!q) return null;
  const pct = Math.round(usedOf(q)), win = tightWindow(q);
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
  const { strategy = "least-used", now = Date.now() / 1000, disabled = null, model = null, modelLimits = null, ...riskOpts } = opts;
  const mode = QUOTA_STRATEGIES.includes(strategy) ? strategy : "least-used";
  const excluded = normalizePaused(disabled);
  const items = [...new Set(candidates)]
    .filter((k) => {
      if (!k || k === key || excluded.has(k)) return false;
      const modelLimit = modelLimitFor(modelLimits, k, model, now);
      return !quotaRisk(quotas?.[k], { ...riskOpts, now, modelLimit });
    })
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
