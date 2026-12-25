// Live agent pulse, silent stall detection, model formatting, and prompt-cache guard; pure for tests.

export const WINDOW_200K = 200000;
export const WINDOW_1M = 1000000;
export const STALL_MS = 5 * 60 * 1000;
export const CACHE_GUARD_TOKENS = 150000;
export const CACHE_WARN_LEFT_S = 600;

// Claude models before 4.6 have the standard window; later ones, and Gemini, the long one.
export const hasLongWindow = (model) => /^(?:gemini-|claude-(?!3|[a-z]+-(?:3|4-[0-5]|4-\d{8})(?!\d)))/.test(model ?? "");

export function contextWindowFor(model, context = 0, explicit = null) {
  if (explicit && explicit > 0) return explicit;
  return context > WINDOW_200K || hasLongWindow(model) ? WINDOW_1M : WINDOW_200K;
}

// Formats Claude and Gemini model identifiers concisely for the Agents sidebar.
export function formatModelName(id) {
  const s = String(id ?? "");
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/.exec(s);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  const gemini = /^gemini-([\d.]+)-([a-z]+)(?:-(?:low|medium|high|xhigh))?$/i.exec(s);
  if (gemini) return `Gemini ${gemini[1]} ${gemini[2][0].toUpperCase()}${gemini[2].slice(1)}`;
  return s;
}

export const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n ?? 0));

// Prompt-cache state for a resting agent: detects expiring 1h caches (<=10m left) and cold heavy contexts (>=150k).
export function cacheState(ctx, status = "idle", nowSec = Date.now() / 1000) {
  if (!ctx || !Number.isFinite(ctx.at) || !Number.isFinite(ctx.ttl)) {
    return { left: null, warm: false, expiring: false, cold: false, heavy: false };
  }
  const heavy = (ctx.context ?? 0) >= CACHE_GUARD_TOKENS;
  if (status === "working") {
    return { left: null, warm: true, expiring: false, cold: false, heavy };
  }
  const left = Math.max(0, ctx.at + ctx.ttl - nowSec);
  const warm = left > 0;
  const expiring = warm && heavy && ctx.ttl >= 3600 && left <= CACHE_WARN_LEFT_S;
  const cold = !warm && heavy;
  return { left, warm, expiring, cold, heavy };
}

// Tracks silent stalls on working agents: unchanged terminal screen AND unchanged transcript timestamp for >= STALL_MS.
export function detectStall(prev, { screen = "", at = 0, status = "idle", nowMs = Date.now(), stallMs = STALL_MS } = {}) {
  if (status !== "working") return { screen: "", at: 0, since: 0, stalled: false, quietMs: 0 };
  const sig = `${String(screen ?? "").trim()}|${at || 0}`;
  if (!prev || prev.sig !== sig) {
    return { sig, screen, at, since: nowMs, stalled: false, quietMs: 0 };
  }
  const quietMs = Math.max(0, nowMs - prev.since);
  return { sig, screen, at, since: prev.since, stalled: quietMs >= stallMs, quietMs };
}
