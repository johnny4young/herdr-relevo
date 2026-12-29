export const QUOTA_STALE_SECONDS = 30 * 60;
export const QUOTA_WARN = 80;
// From here an account's agent is offered another account, before it stops.
export const HANDOFF_AT = 95;
const DOT_COUNT = 20;
import { ago, fullIn, windowLabel } from './time.js';
const WINDOW_LABEL = { h5: '5h', d7: '7d' };

export function quotaRingDots(pct) {
  const count = Number.isFinite(pct) ? Math.round(Math.max(0, Math.min(100, pct)) / 5) : 0;
  return Array.from({ length: DOT_COUNT }, (_, index) => {
    const angle = -Math.PI / 2 + 2 * Math.PI * index / DOT_COUNT;
    return { index, x: Math.round(8 + 6.5 * Math.cos(angle) - 1), y: Math.round(8 + 6.5 * Math.sin(angle) - 1), active: index < count };
  });
}

// The window closest to its limit is the one that stops work, across top-level or grouped quotas.
export function tightestWindow(quota) {
  const from = (q) => ['h5', 'd7'].filter((name) => Number.isFinite(q?.[name]?.pct)).map((name) => ({ name, ...q[name] }));
  const windows = quota?.groups?.length > 1 ? quota.groups.flatMap(from) : from(quota);
  return windows.sort((a, b) => b.pct - a.pct)[0] ?? null;
}

export const isWindowExhaustedBlock = (quota) => Boolean(quota?.blocked?.exhausted);
// Display reason for a blocked account; ordinary 100% exhaustion keeps its window readout until reset passes.
export function blockedDisplayReason(quota, window = tightestWindow(quota)) {
  if (!quota?.blocked) return null;
  if (isWindowExhaustedBlock(quota)) return window && window.pct >= 100 ? null : 'waiting for a new reading';
  return quota.blocked.reason || 'usage not allowed';
}

export function quotaFreshness(quota, now = Date.now() / 1000) {
  if (!tightestWindow(quota) && !quota?.blocked && !quota?.notice) return 'unknown';
  if (!Number.isFinite(quota.updated) || now - quota.updated > QUOTA_STALE_SECONDS) return 'stale';
  return 'fresh';
}

// An account's reading, worked out once per draw: how fresh it is, the window that stops it first, and whether to warn.
export function quotaSummary(quota, now = Date.now() / 1000) {
  const freshness = quotaFreshness(quota, now), window = tightestWindow(quota);
  const known = freshness !== 'unknown', pct = window?.pct;
  const blocked = quota?.blocked ?? null, notice = quota?.notice ?? null;
  const warn = Boolean(blocked) || (known && Number.isFinite(pct) && pct >= QUOTA_WARN);
  return {
    freshness, known, stale: freshness === 'stale', window, pct, warn,
    ...(blocked ? { blocked } : {}),
    ...(notice ? { notice } : {}),
  };
}

export function quotaStatusText(quota, freshness = quotaFreshness(quota)) {
  const window = tightestWindow(quota);
  const blockReason = blockedDisplayReason(quota, window);
  if (blockReason) return `${blockReason}${freshness === 'stale' ? ' (stale)' : ''}`;
  if (!window) return quota?.notice ? `${quota.notice}${freshness === 'stale' ? ' (stale)' : ''}` : 'Usage unavailable';
  const reset = Number.isFinite(window.resets) ? ` · resets ${new Date(window.resets * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '';
  const base = `${windowLabel(window, WINDOW_LABEL[window.name])} ${Math.round(window.pct)}% used${freshness === 'stale' ? ' (stale)' : ''}${reset}`;
  return quota?.notice ? `${base} · ${quota.notice}` : base;
}

export function readAge(updated, now = Date.now() / 1000) {
  if (!Number.isFinite(updated)) return 'read time unknown';
  const age = ago(updated, false, now);
  return age === 'now' ? 'read just now' : `read ${age}`;
}

export function staleQuotaAge(quota, now = Date.now() / 1000) {
  return quotaFreshness(quota, now) === 'stale' ? readAge(quota.updated, now) : null;
}

// The one thing to say beside an account's name: what stops work first, then what the reading is worth.
export function accountNote(quota, { focused = false, now = Date.now() / 1000, summary = quotaSummary(quota, now) } = {}) {
  const { freshness, window: tight } = summary;
  const blockReason = blockedDisplayReason(quota, tight);
  if (blockReason) {
    return { kind: 'blocked', text: freshness === 'stale' ? `${blockReason} · ${readAge(quota.updated, now)}` : blockReason };
  }
  if (quota?.notice) {
    return { kind: 'notice', text: freshness === 'stale' ? `${quota.notice} · ${readAge(quota.updated, now)}` : quota.notice };
  }
  if (freshness === 'stale') return { kind: 'stale', text: `stale · ${readAge(quota.updated, now)}` };
  if (freshness === 'fresh') {
    const minutes = [quota.h5, quota.d7].map((w) => fullIn(w, now)).filter((m) => m != null && m <= 60).sort((a, b) => a - b)[0];
    if (minutes != null) return { kind: 'full-soon', text: `full in ${minutes} min at this pace` };
  }
  if (focused) return { kind: 'focused', text: 'focused repository' };
  if (tight?.name === 'd7' && tight.pct >= 50) return { kind: 'long', text: `${windowLabel(tight, 'weekly')} window is the tight one` };
  return null;
}
