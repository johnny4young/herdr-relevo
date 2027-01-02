// Pure migration notice decisions, persisted record helpers, and statusline setup checks.
import { configuredQuotaPolling } from "./settings.js";
import { WEEK } from "./time.js";

export const QUOTA_NOTICE_FILE = "relevo-install/quota-notice.json";
export const QUOTA_NOTICE_CHECKED = "relevo.quota.notice.checked";
export const STATUSLINE_DOCS_URL = "https://github.com/johnny4young/herdr-relevo#claude-statusline-snapshots";
export const MIGRATED_NOTICE_BODY = "Relevo no longer reads your Claude login to get the quota. Quota now comes from the status line. Choose Direct in Settings to go back.";
export const DIRECT_EXPLANATION = "Relevo currently reads local credentials to get the quota.";
export const directConfirmWarning = (linux) => `Direct mode reads each Claude account's OAuth token from ${linux ? "its .credentials.json" : "macOS Keychain"} (and ~/.codex/auth.json if codex app-server is unavailable) to query provider usage endpoints. Providers may restrict third-party use of login tokens.`;

export function parseQuotaNoticeRecord(raw) {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function mergeQuotaNoticeRecord(record, patch, at = Date.now()) {
  return `${JSON.stringify({ ...(record && typeof record === "object" ? record : {}), ...patch, at }, null, 2)}\n`;
}

// Classifies one Claude account's statusline setup without ever exposing settings.json contents.
// After a week every window in a snapshot has ended, so nothing is refreshing it.
export function classifyStatusline(snapshotRaw, settingsRaw, now = Date.now() / 1000) {
  if (typeof snapshotRaw === "string" && snapshotRaw.trim()) {
    try {
      const snap = JSON.parse(snapshotRaw);
      const rl = snap?.rate_limits;
      if (snap && typeof snap === "object" && !Array.isArray(snap)
        && Number.isFinite(snap.updated) && now - snap.updated <= WEEK
        && rl && typeof rl === "object" && !Array.isArray(rl)
        && (Number.isFinite(rl.five_hour?.used_percentage) || Number.isFinite(rl.seven_day?.used_percentage))) {
        return "snapshot";
      }
    } catch { /* fall through to settings check */ }
  }
  if (typeof settingsRaw === "string" && settingsRaw.trim()) {
    try {
      const s = JSON.parse(settingsRaw);
      const cmd = typeof s?.statusLine === "string" ? s.statusLine : s?.statusLine?.command;
      if (typeof cmd === "string" && cmd.trim()) return "statusline-only";
    } catch { /* ignore invalid settings.json */ }
  }
  return "missing";
}

export function summarizeStatusline(entries) {
  const missing = entries.filter((e) => e.status === "missing").map((e) => e.label || e.key);
  const unverified = entries.filter((e) => e.status === "statusline-only").map((e) => e.label || e.key);
  const ready = entries.length === 0 || (missing.length === 0 && unverified.length === 0);
  if (ready) return { ready: true, missing, unverified, message: null };
  const parts = [];
  if (missing.length) {
    parts.push(`Statusline snapshot not set up for ${missing.join(", ")} — bars stay empty in Passive mode until configured.`);
  }
  if (unverified.length) {
    parts.push(`No recent statusline snapshot for ${unverified.join(", ")} — run a Claude session or check setup.`);
  }
  return { ready: false, missing, unverified, message: parts.join(" ") };
}

export function decideQuotaNotice(cfg, record = {}, statusline = null) {
  const mode = configuredQuotaPolling(cfg);
  if (mode === "passive") return null;
  if (mode === null) {
    if (record?.migratedNoticeShown) return null;
    const body = statusline && !statusline.ready
      ? `${MIGRATED_NOTICE_BODY} Open Settings for statusline setup steps.`
      : MIGRATED_NOTICE_BODY;
    return {
      kind: "migrated",
      title: "Quota polling moved to Passive",
      body,
      recordPatch: { migratedNoticeShown: true },
    };
  }
  if (record?.directConfirmed || record?.directNoticeShown) return null;
  return {
    kind: "direct-legacy",
    title: "Quota polling is set to Direct",
    body: `${DIRECT_EXPLANATION} Choose Passive in Settings to stop reading your login.`,
    recordPatch: { directNoticeShown: true },
  };
}
