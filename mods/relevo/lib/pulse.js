// What an agent's context says: its window, its model's name, how long its prompt cache lasts, and whether it went quiet.

const WINDOW = 200000, MID_WINDOW = 512000, LONG_WINDOW = 1000000;
export const STALL_MS = 5 * 60 * 1000;
// Rewriting less than this costs too little to interrupt anyone.
const HEAVY_TOKENS = 150000;
const HOUR_S = 3600, EXPIRING_S = 600;

// Claude models before 4.6 have the standard window; later ones, and Gemini, the long one. Gemini 4 and Helium have 512K.
const hasLongWindow = (model) => /^(?:gemini-|claude-(?!3|[a-z]+-(?:3|4-[0-5]|4-\d{8})(?!\d)))/.test(model ?? "");
const hasMidWindow = (model) => /^gemini-(?:4|helium)(?:-|$)/.test(model ?? "");

export const contextWindowFor = (model, context = 0) => {
  const window = hasMidWindow(model) ? MID_WINDOW : hasLongWindow(model) ? LONG_WINDOW : WINDOW;
  return context > window ? LONG_WINDOW : window;
};

const named = (word) => `${word[0].toUpperCase()}${word.slice(1)}`;
// claude-opus-5-5 -> Opus 5.5, gemini-4-neon-high -> Gemini 4 Neon, gemini-helium-high -> Gemini Helium.
export function formatModelName(id) {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/.exec(id ?? "");
  if (claude) return `${named(claude[1])} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  const gemini = /^gemini-(?:([\d.]+)-)?([a-z]+)(?:-(?:low|medium|high|xhigh|max))?$/.exec(id ?? "");
  return gemini ? `Gemini ${gemini[1] ? `${gemini[1]} ` : ""}${named(gemini[2])}` : id ?? "";
}

export const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n ?? 0));

// A resting agent's prompt cache: seconds left (null while it works, or when its CLI doesn't say how long it lasts),
// and whether a heavy one is about to expire or already did.
export function cacheState(ctx, status = "idle", nowSec = Date.now() / 1000) {
  if (!ctx || status === "working" || !Number.isFinite(ctx.at) || !Number.isFinite(ctx.ttl)) return { left: null, expiring: false, cold: false };
  const left = Math.max(0, ctx.at + ctx.ttl - nowSec), heavy = (ctx.context ?? 0) >= HEAVY_TOKENS;
  return { left, expiring: heavy && left > 0 && left <= EXPIRING_S && ctx.ttl >= HOUR_S, cold: heavy && left === 0 };
}

// Since when a working agent's screen and transcript have both stood still. A running command keeps a clock on screen.
export function quietSince(prev, screen, at, nowMs = Date.now()) {
  const sign = `${at}|${screen.trim()}`;
  return prev?.sign === sign ? prev : { sign, since: nowMs };
}
