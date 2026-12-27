// Reload-safe startup notice for QUOTA_POLLING default migration and Claude statusline checks.
import { appHome, checking, exec, home, notify, readTextFile, setShared, shared } from "herdr";
import * as config from "./config.js";
import { claudeAccounts } from "./accounts.js";
import { atomicWriteArgv } from "./lib/atomic-write.js";
import { configuredQuotaPolling } from "./lib/settings.js";
import { providerOf } from "./lib/providers.js";
import {
  QUOTA_NOTICE_CHECKED,
  QUOTA_NOTICE_FILE,
  classifyStatusline,
  decideQuotaNotice,
  mergeQuotaNoticeRecord,
  parseQuotaNoticeRecord,
  summarizeStatusline,
} from "./lib/quota-notice.js";

export async function checkStatuslineSetup(accounts = claudeAccounts()) {
  const userHome = home();
  const list = (accounts ?? []).filter((a) => providerOf(a).key === "claude" && a.claudeDir);
  const entries = await Promise.all(list.map(async (a) => {
    const snapFile = a.file ?? `quota-${a.key}.json`;
    const snapRaw = await readTextFile(`${userHome}/.cache/herdr-relevo/${snapFile}`).catch(() => null);
    if (classifyStatusline(snapRaw, null) === "snapshot") {
      return { key: a.key, label: a.label, status: "snapshot" };
    }
    const settingsRaw = await readTextFile(`${userHome}/${a.claudeDir}/settings.json`).catch(() => null);
    return { key: a.key, label: a.label, status: classifyStatusline(snapRaw, settingsRaw) };
  }));
  return summarizeStatusline(entries);
}

// Reads first, then marks shared state, launches one atomic write process, and notifies with no await in between.
export async function maybeNotifyQuotaMigration(cfg = config, accounts = null) {
  if (checking()) return null;
  const mode = configuredQuotaPolling(cfg);
  if (mode === "passive") return null;
  const tag = mode ?? "unset";
  const seen = shared(QUOTA_NOTICE_CHECKED);
  if (seen === tag || seen === "direct") return null;

  const file = `${appHome()}/${QUOTA_NOTICE_FILE}`;
  const raw = await readTextFile(file).catch(() => null);
  const record = parseQuotaNoticeRecord(raw);
  if (!decideQuotaNotice(cfg, record, null)) {
    if (shared(QUOTA_NOTICE_CHECKED) !== "direct") setShared(QUOTA_NOTICE_CHECKED, tag);
    return null;
  }

  let statusline = null;
  if (mode === null) {
    const list = accounts ?? (Array.isArray(cfg?.ACCOUNTS) ? cfg.ACCOUNTS : claudeAccounts());
    statusline = await checkStatuslineSetup(list);
  }
  const plan = decideQuotaNotice(cfg, record, statusline);
  if (!plan) return null;

  const latest = shared(QUOTA_NOTICE_CHECKED);
  if (latest === tag || latest === "direct") return null;
  setShared(QUOTA_NOTICE_CHECKED, tag);
  const nextText = mergeQuotaNoticeRecord(record, plan.recordPatch);
  const writing = exec("sh", atomicWriteArgv(file, nextText)).catch(() => null);
  notify({
    title: plan.title,
    body: plan.body,
    level: "info",
    timeout: 20000,
    action: { name: "relevo.settings" },
  });
  await writing;
  return plan;
}
