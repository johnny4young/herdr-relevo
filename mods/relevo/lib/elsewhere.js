// Claude Code sessions in terminals outside Herdr, from the notes the hook leaves; pure, so tests can feed it.
import { projectFromPath } from "./usage-scan.js";

const APPS = { Apple_Terminal: "Terminal", "iTerm.app": "iTerm", vscode: "VS Code", ghostty: "Ghostty", WezTerm: "WezTerm", WarpTerminal: "Warp", tmux: "tmux", zed: "Zed" };
// A transcript written this recently, after the last note, means a turn is running.
const FRESH_S = 120;
const basename = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();

export const MCP_WAIT_REASON = "waiting for a response from an MCP server";
export const BG_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
export const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ELSEWHERE_MARK_TTL_S = 7 * 24 * 3600;
export const elsewhereKey = (s) => `elsewhere:${s.id}`;
export const isElsewhereSettled = (s, marks) => (marks?.[elsewhereKey(s)] ?? 0) >= s.at;
const MCP_NOTIFICATIONS = new Set(["elicitation_dialog", "elicitation_url_dialog"]);
const STOP_REASONS = {
  rate_limit: "stopped by limit",
  billing_error: "stopped by billing error",
  authentication_failed: "authentication failed",
  max_output_tokens: "stopped by output limit",
  server_error: "stopped by server error",
};

export function stopReason(error) {
  if (!error) return null;
  return Object.hasOwn(STOP_REASONS, error) ? STOP_REASONS[error] : "stopped by error";
}

function blockedReason(note) {
  if (note.event === "PermissionRequest") return `asks to use ${note.tool || "a tool"}`;
  if (note.event === "StopFailure") return stopReason(note.error || "error");
  if (note.event === "Notification") {
    if (MCP_NOTIFICATIONS.has(note.notification_type)) return MCP_WAIT_REASON;
    if (note.notification_type === "quota_auto_resume_stale" || note.notification_type === "quota_auto_resume_disabled") return stopReason("rate_limit");
  }
  return "";
}

// A note, its transcript's modification time (s) and what the transcript says, as a session row.
export function elsewhereSession(note, mtime, activity, now = Date.now() / 1000) {
  if (!note?.session) return null;
  const fresh = mtime && now - mtime < FRESH_S, moved = mtime && mtime > note.at + 2;
  const needsIfBlocked = blockedReason(note);
  const state = fresh && moved ? "working"
    : needsIfBlocked ? "blocked"
      : note.event === "Stop" ? "review"
        : fresh ? "working" : "idle";
  return {
    id: note.session, cwd: note.cwd || null, project: projectFromPath(note.cwd) ?? basename(note.cwd),
    app: APPS[note.app] ?? note.app ?? "", bundle: note.bundle || null, at: Math.round(Math.max(note.at ?? 0, mtime ?? 0)), state,
    needs: state === "blocked" ? needsIfBlocked : "", doing: activity?.doing ?? null, said: activity?.said ?? null,
  };
}

function toSec(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value > 1e12 ? value / 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num / 1000 : num;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  }
  return 0;
}

function mapBackgroundState(entry) {
  const st = typeof entry?.state === "string" ? entry.state.trim().toLowerCase() : "";
  const status = typeof entry?.status === "string" ? entry.status.trim().toLowerCase() : "";
  const waitingFor = typeof entry?.waitingFor === "string" ? entry.waitingFor.trim() : "";
  const err = typeof entry?.error === "string" ? entry.error.trim() : "";
  // A state this parser doesn't know yet falls back to status.
  if (st) {
    if (st === "blocked") return { state: "blocked", needs: waitingFor || "needs input", detail: "" };
    if (st === "failed") return { state: "blocked", needs: err || waitingFor || "failed", detail: "" };
    if (st === "done" || st === "completed") return { state: "review", needs: "", detail: "" };
    if (st === "stopped") return { state: "review", needs: "", detail: "stopped" };
    if (st === "working" || st === "running" || st === "busy") return { state: "working", needs: "", detail: "" };
  }
  if (status === "waiting" || status === "needs_input") return { state: "blocked", needs: waitingFor || "needs input", detail: "" };
  if (status === "busy" || status === "working" || status === "running") return { state: "working", needs: "", detail: "" };
  return { state: "idle", needs: "", detail: "" };
}

// Parses `claude agents --all --json` stdout into background rows + live interactive session IDs.
export function parseBackgroundAgents(stdout, { account = null, marker = null } = {}) {
  const empty = { sessions: [], interactiveIds: [] };
  if (typeof stdout !== "string" || !stdout.trim()) return empty;
  let body = stdout;
  if (marker != null) {
    const lines = stdout.split(/\r?\n/);
    const idx = lines.findIndex((line) => line.trim() === marker);
    if (idx === -1) return empty;
    body = lines.slice(idx + 1).join("\n");
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch { return empty; }
  if (!Array.isArray(parsed)) return empty;
  const sessions = [], interactiveIds = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const rawSid = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
    const sessionId = SESSION_UUID.test(rawSid) ? rawSid : null;
    if (entry.kind === "interactive") {
      if (sessionId) interactiveIds.push(sessionId);
      continue;
    }
    if (entry.kind !== "background") continue;
    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    const jobId = BG_JOB_ID.test(rawId) ? rawId : (!rawId && BG_JOB_ID.test(rawSid) ? rawSid : null);
    if (!jobId) continue;
    const id = sessionId || jobId;
    const cwd = typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd.trim() : null;
    const title = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null;
    const project = (cwd && (projectFromPath(cwd) ?? basename(cwd))) || title || jobId;
    const { state, needs, detail } = mapBackgroundState(entry);
    const times = [entry.completedAt, entry.updatedAt, entry.lastActivityAt, entry.startedAt].map(toSec).filter((t) => t > 0);
    sessions.push({
      id, jobId, sessionId, cwd, project, title, app: "Background", bundle: null, account, background: true,
      at: times.length ? Math.round(Math.max(...times)) : 0, state, needs, detail, doing: null, said: null,
    });
  }
  return { sessions, interactiveIds };
}

const asSet = (v) => (v instanceof Set ? v : new Set(v ?? []));

// Merges hook notes with background CLI sessions, deduplicating Desktop, live interactive, and attached tabs.
export function mergeElsewhereSessions(
  hookSessions,
  bgSessions,
  { desktopCliIds = new Set(), attachedBgIds = new Set(), interactiveIds = new Set(), prevById = null, now = Date.now() / 1000 } = {},
) {
  const desktop = asSet(desktopCliIds), attached = asSet(attachedBgIds), interactive = asSet(interactiveIds);
  const hookById = new Map();
  for (const h of hookSessions ?? []) {
    if (!h?.id || desktop.has(h.id)) continue;
    hookById.set(h.id, h);
  }
  const seenBg = new Set(), mergedBg = [];
  for (const bg of bgSessions ?? []) {
    if (!bg?.id || seenBg.has(bg.id)) continue;
    seenBg.add(bg.id);
    if ((bg.sessionId && desktop.has(bg.sessionId)) || desktop.has(bg.id)) continue;
    if ((bg.sessionId && interactive.has(bg.sessionId)) || interactive.has(bg.id)) continue;
    if (attached.has(bg.jobId) || attached.has(bg.id)) continue;
    const hook = hookById.get(bg.id) ?? (bg.sessionId ? hookById.get(bg.sessionId) : null);
    if (hook) hookById.delete(hook.id);
    const prev = prevById?.get?.(bg.id) ?? null;
    const baseAt = Math.max(bg.at ?? 0, hook?.at ?? 0);
    // Without any timestamp the first poll's time sticks, so an Addressed mark still covers it.
    let at = Math.round(Math.max(baseAt, bg.transcriptMtime ?? 0, prev?.at ?? 0)) || Math.floor(now);
    if (prev && (prev.state !== bg.state || (prev.needs ?? "") !== (bg.needs ?? "")) && at <= prev.at) {
      at = Math.max(Math.floor(now), prev.at + 1);
    }
    const { transcriptMtime: _tm, ...cleanBg } = bg;
    mergedBg.push({
      ...cleanBg,
      cwd: bg.cwd || hook?.cwd || null,
      project: bg.project || hook?.project || bg.jobId,
      title: bg.title || hook?.title || null,
      app: "Background",
      bundle: null,
      background: true,
      at,
      doing: bg.doing ?? hook?.doing ?? null,
      said: bg.said ?? hook?.said ?? null,
    });
  }
  return [...hookById.values(), ...mergedBg].sort((a, b) => b.at - a.at);
}
