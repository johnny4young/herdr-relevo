// Ages, durations and quota windows; pure, so the tests can run them under Node.

export const FIVE_HOURS = 5 * 3600, WEEK = 7 * 86400;

// `short` drops the "ago", for the age at a row's edge.
export function ago(seconds, short = false, now = Date.now() / 1000) {
  const s = Math.max(0, Math.floor(now - seconds)), end = short ? "" : " ago";
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m${end}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${end}`;
  return `${Math.floor(s / 86400)}d${end}`;
}

// Herdr 0.1.19+ AgentInfo.since in seconds, or null when the core omits it or its clock runs ahead of this one.
const nativeSince = (a, now = Date.now() / 1000) => {
  const s = typeof a?.since === "number" && Number.isFinite(a.since) && a.since > 0 ? a.since / 1000 : null;
  return s !== null && s <= now ? s : null;
};

// When each agent entered its status (seconds). Gone agents stay a while: the list is empty right after a start.
const SINCE_KEPT = 30 * 86400;
export function nextSince(was, agents, now) {
  const listed = new Set(agents.map((a) => a.address)), next = {};
  for (const [key, at] of Object.entries(was)) {
    if (!listed.has(key.slice(0, key.lastIndexOf(":"))) && now - at < SINCE_KEPT) next[key] = at;
  }
  for (const a of agents) {
    const key = `${a.address}:${a.status}`;
    const native = nativeSince(a, now);
    next[key] = native === null ? was[key] ?? now : Math.floor(native);
  }
  return next;
}

export const duration = (s) => (s < 3600
  ? `${Math.round(s / 60)}m`
  : `${Math.floor(s / 3600)}h ${String(Math.round((s % 3600) / 60)).padStart(2, "0")}m`);

export function windowOf(pct, resets, length, now = Date.now() / 1000) {
  if (pct == null) return null;
  // One that ended says nothing about the current window.
  if (resets && resets < now) return null;
  const long = length > 8 * 86400 ? { span: length } : {};
  const pace = resets ? Math.min(1, Math.max(0, 1 - (resets - now) / length)) : null;
  return { pct: Math.round(pct), resets, pace, ...long };
}

export function fromClaude(json, now = Date.now() / 1000) {
  const r = json?.rate_limits ?? {};
  return {
    updated: json?.updated || null,
    h5: windowOf(r.five_hour?.used_percentage, r.five_hour?.resets_at, FIVE_HOURS, now),
    d7: windowOf(r.seven_day?.used_percentage, r.seven_day?.resets_at, r.seven_day?.window_seconds ?? WEEK, now),
    ...(r.blocked ? { blocked: r.blocked } : {}),
    ...(r.notice ? { notice: r.notice } : {}),
  };
}

// The long window is weekly for Claude; a provider can report a longer one (Codex: about 30 days).
export const windowLabel = (w, fallback) => (w?.span > 8 * 86400 ? `${Math.round(w.span / 86400)}d` : fallback);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Spelled out: Herdr's runtime ignores toLocaleString's options.
export const weekday = (d) => DAYS[d.getDay()];
export const monthDay = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;
const pad = (n) => String(n).padStart(2, "0");

export function clock(seconds, now = Date.now() / 1000) {
  const d = new Date(seconds * 1000), ref = new Date(now * 1000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === ref.toDateString()) return time;
  if (seconds - now >= 6 * 86400 || d.getDay() === ref.getDay()) return `${monthDay(d)} ${time}`;
  return `${weekday(d)} ${time}`;
}

export const resetClock = (w, now = Date.now() / 1000) => (w?.resets ? clock(w.resets, now) : null);

// Claude goes on by itself after a reset within a day, unless that is off.
export function resumesLabel(seconds, now = Date.now() / 1000, byItself = true) {
  const when = clock(seconds, now);
  if (!byItself || seconds - now > 24 * 3600) return `resets ${when} · needs you then`;
  const sameDay = new Date(seconds * 1000).toDateString() === new Date(now * 1000).toDateString();
  return sameDay ? `resumes at ${when}` : `resumes ${when}`;
}

// When a window reaches 100% at the pace used so far, or null when it lasts until it resets.
// Too early in a window (under 10 minutes) the pace says nothing yet.
export function runsOut(w, length, now = Date.now() / 1000) {
  if (!w?.resets || w.pace == null || !w.pct || w.pct >= 100) return null;
  const elapsed = w.pace * length;
  if (elapsed < 600) return null;
  const at = now + (100 - w.pct) * (elapsed / w.pct);
  return at < w.resets ? at : null;
}

// Minutes until a window is full at the pace used so far, or null when it resets first.
// Its length comes from its own pace, so the 5h, weekly and longer windows need no table.
export function fullIn(w, now = Date.now() / 1000) {
  if (!w?.resets || w.pace == null || w.pace >= 1 || w.resets <= now) return null;
  const at = runsOut(w, (w.resets - now) / (1 - w.pace), now);
  return at == null ? null : Math.max(1, Math.round((at - now) / 60));
}

export function resetText(w) {
  if (!w?.resets) return w ? "No active window" : "No data yet";
  const d = new Date(w.resets * 1000), now = new Date();
  const day = d.toDateString() === now.toDateString() ? "today" : DAYS[d.getDay()];
  const s = Math.max(0, w.resets - Date.now() / 1000);
  const left = s >= 86400
    ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
    : `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
  return `Resets ${day} ${pad(d.getHours())}:${pad(d.getMinutes())} · in ${left}`;
}
