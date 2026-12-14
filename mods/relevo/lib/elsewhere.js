// Claude Code sessions in terminals outside Herdr, from the notes the hook leaves; pure, so tests can feed it.
import { projectFromPath } from "./usage-scan.js";

const APPS = { Apple_Terminal: "Terminal", "iTerm.app": "iTerm", vscode: "VS Code", ghostty: "Ghostty", WezTerm: "WezTerm", WarpTerminal: "Warp", tmux: "tmux", zed: "Zed" };
// A transcript written this recently, after the last note, means a turn is running.
const FRESH_S = 120;
const basename = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();

export const MCP_WAIT_REASON = "waiting for a response from an MCP server";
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
    if (note.notification_type === "quota_auto_resume_stale") return stopReason("rate_limit");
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
