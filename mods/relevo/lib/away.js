// What happened while you were away: pure, so the tests can feed it a whole absence.
import { FIVE_HOURS, WEEK } from "./time.js";

export const AWAY_AFTER = 10 * 60 * 1000;

// A stretch away starts when the window goes behind or the app stops ticking (the Mac slept).
export const leftAt = ({ active, now, lastTick }) => {
  if (lastTick && now - lastTick >= AWAY_AFTER) return lastTick;
  return active ? null : now;
};

const RESTING = new Set(["done", "idle"]);

// Claude rounds a window's start down to the hour.
const START_SLACK = 3600;

// Points of a window spent since `was`. One unknown then counts from 0, unless its reset says it was already open.
function spentIn(name, was, q, since) {
  const w = q?.[name];
  if (!w || !was) return 0;
  if (was[name]) return w.pct - was[name].pct;
  const length = name === "h5" ? FIVE_HOURS : w.span ?? WEEK;
  return w.resets && w.resets - length < since / 1000 - START_SLACK ? 0 : w.pct;
}

// agents: [{ address, status }]; worked: addresses seen working while away; quotas: { key: { h5, d7 } }.
export function awaySummary({ since, now, agents, worked, events, quotasBefore, quotasNow, labels = {} }) {
  const finished = agents.filter((a) => worked.has(a.address) && RESTING.has(a.status)).map((a) => a.address);
  const waiting = agents.filter((a) => a.status === "blocked").map((a) => a.address);
  // Newest first; a tie keeps the later push on top, so a poll's merge sits above its CI change.
  const newest = [...events].reverse().sort((x, y) => (y.at ?? 0) - (x.at ?? 0));
  const seen = new Set(), prs = [];
  for (const e of newest) {
    if (seen.has(e.title)) continue;
    seen.add(e.title);
    prs.push({ title: e.title, url: e.url, kind: e.kind, at: e.at ?? null });
  }
  const quota = [];
  for (const [key, q] of Object.entries(quotasNow ?? {})) {
    const was = quotasBefore?.[key], h5 = spentIn("h5", was, q, since), d7 = spentIn("d7", was, q, since);
    if (h5 > 0 || d7 > 0) quota.push({ key, label: labels[key] ?? key, h5: Math.max(0, h5), d7: Math.max(0, d7) });
  }
  if (!finished.length && !waiting.length && !prs.length && !quota.length) return null;
  return { since, now, finished, waiting, prs, quota };
}

// Seconds of agent time inside [since, now] from ledger rows ({ start, end } in seconds).
export const timeWithin = (rows, since, now) =>
  rows.reduce((sum, r) => sum + Math.max(0, Math.min(r.end, now) - Math.max(r.start, since)), 0);
