// Compact Glance feed builder, SSE throttling rules, window-visibility suppression, and strict action validation. Pure.
import { alertBadge } from "./machine-health.js";
import { isAskFresh } from "./asks.js";

export const GLANCE_FORMAT = 1;
export const GLANCE_DIR = ".local/state/relevo/glance";
export const GLANCE_FILE = `${GLANCE_DIR}/snapshot.json`;
export const GLANCE_TOKEN_FILE = `${GLANCE_DIR}/token`;
export const GLANCE_PID_FILE = `${GLANCE_DIR}/server.pid`;
export const GLANCE_FORWARD_CONFIG_FILE = `${GLANCE_DIR}/forward.json`;
export const GLANCE_FORWARD_PID_FILE = `${GLANCE_DIR}/forward.pid`;
export const GLANCE_FORWARD_STATE_FILE = `${GLANCE_DIR}/forward-state.json`;
export const GLANCE_DEFAULT_PORT = 7790;
export const GLANCE_FORWARD_DEFAULT_MAX_PER_MIN = 10;
export const GLANCE_FORWARD_MAX_PER_MIN_LIMIT = 60;
export const GLANCE_MAX_BYTES = 15360;
const GLANCE_PACK_BUDGET = GLANCE_MAX_BYTES - 128;
export const GLANCE_MAX_ITEMS = 40;
export const GLANCE_MAX_EVENTS = 12;
export const GLANCE_ASK_BODY_MAX = 240;
export const GLANCE_WINDOW_SUPPRESS_MS = 15_000;
export const GLANCE_CALM_MS = 60_000;
export const GLANCE_PING_MS = 25_000;
export const GLANCE_MAX_CLIENTS = 16;
export const GLANCE_ACTION_MAX_BYTES = 4096;

const KIND_ORDER = ["needs", "ready", "working", "done"];
const KIND_LABEL = { needs: "Needs me", ready: "Ready", working: "In flight", done: "Done" };
const KIND_RANK = { needs: 0, ready: 1, working: 2, done: 3 };
const SAFE_ASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const SAFE_SNOOZE_ID = /^(pr-https:\/\/[A-Za-z0-9._~:/?#@!+=%-]{1,220}|[A-Za-z0-9][A-Za-z0-9._:@/-]{0,160})$/;
const CTRL_RE = /[\x00-\x1f\x7f]/g;
const ANSWER_KEYS = new Set(["type", "askId", "choice", "note"]);
const SNOOZE_KEYS = new Set(["type", "id", "minutes", "label"]);

// Prepares the 0700 glance state directory while refusing symlinks.
export const PREPARE_GLANCE_DIR_SCRIPT = 'umask 077; [ ! -L "$1" ] || exit 1; mkdir -p -m 700 "$1" && [ -d "$1" ] && [ ! -L "$1" ] && chmod 700 "$1"';
export const FINALIZE_GLANCE_SNAPSHOT_SCRIPT = '[ ! -L "$1" ] && [ ! -L "$2" ] && chmod 600 "$1" && mv -f "$1" "$2" || { rm -f "$1"; exit 1; }';

const cleanText = (s) => String(s ?? "").replace(CTRL_RE, " ").replace(/\s+/g, " ").trim();

const clip = (s, n) => {
  const t = cleanText(s);
  return t.length <= n ? t : `${t.slice(0, Math.max(1, n - 1)).trimEnd()}…`;
};

// Pure-JS 64-bit FNV-1a pair in base36 so GPUI and Node compute identical deterministic hashes without node:crypto.
export function hashString(str) {
  const s = String(str ?? "");
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(36)}-${h2.toString(36)}`;
}

export function utf8Bytes(str) {
  const s = String(str ?? "");
  if (typeof globalThis.TextEncoder === "function") return new globalThis.TextEncoder().encode(s).length;
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

export function isWindowActive({ windowVisible = false, lastVisibleAt = null } = {}, now = Date.now()) {
  if (windowVisible === true) return true;
  return Number.isFinite(lastVisibleAt) && now >= lastVisibleAt && now - lastVisibleAt < GLANCE_WINDOW_SUPPRESS_MS;
}

// Hashes only alert-worthy signals (needs/ready counts + alert items/events) so working/done churn respects the calm throttle.
export function urgentHash(counts, items, events = []) {
  const urgentCounts = { needs: counts?.needs ?? 0, ready: counts?.ready ?? 0 };
  const alertItems = items.filter((i) => i.alert).map((i) => [i.key, i.title, i.body]);
  const alertEvents = events.filter((e) => e.alert).map((e) => [e.key, e.title, e.body]);
  return hashString(JSON.stringify([GLANCE_FORMAT, urgentCounts, alertItems, alertEvents]));
}

export function snapshotHash(counts, items, events, usage) {
  return hashString(JSON.stringify([GLANCE_FORMAT, counts, items, events, usage ?? null]));
}

function considerWindow(best, account, label, pctRaw, resetsRaw) {
  const pct = Number(pctRaw);
  if (!Number.isFinite(pct)) return best;
  const used = Math.max(0, Math.min(100, Math.round(pct)));
  if (best && used <= best.used) return best;
  const resetsAt = normalizeAt(resetsRaw);
  return {
    account: clip(account, 24),
    window: label,
    used,
    left: 100 - used,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

// Supports both normalized fromClaude() quota objects (h5/d7/groups) and raw rate_limits payloads.
export function tightestUsage(quotas) {
  if (!quotas || typeof quotas !== "object") return null;
  let best = null;
  for (const [account, data] of Object.entries(quotas)) {
    if (!data || typeof data !== "object") continue;
    best = considerWindow(best, account, "5h", data.h5?.pct, data.h5?.resets);
    best = considerWindow(best, account, "Weekly", data.d7?.pct, data.d7?.resets);
    if (Array.isArray(data.groups)) {
      for (const g of data.groups) {
        const name = g?.label ? `${account}/${g.label}` : account;
        best = considerWindow(best, name, "5h", g?.h5?.pct, g?.h5?.resets);
        best = considerWindow(best, name, "Weekly", g?.d7?.pct, g?.d7?.resets);
      }
    }
    const rl = data.rate_limits ?? data;
    if (rl && typeof rl === "object") {
      best = considerWindow(best, account, "5h", rl.five_hour?.used_percentage, rl.five_hour?.resets_at);
      best = considerWindow(best, account, "Weekly", rl.seven_day?.used_percentage, rl.seven_day?.resets_at);
    }
  }
  return best;
}

function askDetail(ask) {
  const input = ask?.input ?? {};
  if (ask?.tool === "Bash" && typeof input.command === "string") return input.command;
  const target = input.file_path ?? input.path ?? input.url ?? input.description ?? "";
  return target ? `${ask.tool}: ${target}` : String(ask?.tool ?? "Permission request");
}

function entryKind(turn) {
  if (turn === "me") return "needs";
  if (turn === "ready") return "ready";
  if (turn === "flight") return "working";
  return null;
}

export function normalizeAt(value) {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  }
  if (!Number.isFinite(value) || value <= 0) return null;
  // Unix seconds are < 1e12; normalize to milliseconds.
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

// Builds a compact <= 15 KiB Glance snapshot with stable v/urgent hashes and window-visibility metadata.
export function buildGlanceSnapshot({
  now = Date.now(),
  windowVisible = false,
  lastVisibleAt = null,
  asks = [],
  entries = [],
  runs = [],
  quotas = null,
  health = null,
  rebootDropped = [],
} = {}) {
  const items = [];
  const seenKeys = new Set();
  const coveredTerminals = new Set();
  const pushItem = (item) => {
    if (!item?.key || seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    items.push(item);
  };

  // 1. Live single-turn PermissionRequest hook asks. Remote Allow/Deny is offered only when the full detail is shown untruncated.
  for (const ask of asks ?? []) {
    if (typeof ask?.id !== "string" || !SAFE_ASK_ID.test(ask.id) || ask.id.includes("..")) continue;
    if (ask.tool === "AskUserQuestion" || ask.tool === "ExitPlanMode") continue;
    if (!isAskFresh(ask, now / 1000)) continue;
    const at = normalizeAt(ask.at);
    const expiresAt = normalizeAt(ask.expiresAt);
    if (typeof ask.terminal === "string" && ask.terminal) coveredTerminals.add(ask.terminal);
    const rawDetail = cleanText(askDetail(ask));
    const truncated = rawDetail.length > GLANCE_ASK_BODY_MAX;
    const body = truncated ? clip(rawDetail, GLANCE_ASK_BODY_MAX) : rawDetail;
    pushItem({
      key: `ask:${ask.id}`,
      kind: "needs",
      type: "ask",
      title: clip(`${ask.tool ?? "Permission"} · ${ask.terminal ?? "agent"}`, 40),
      body,
      ...(at ? { at } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      alert: true,
      ...(!truncated ? {
        answer: {
          askId: ask.id,
          choices: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      } : {}),
    });
  }

  // 2. Reviews entries (PRs, local changes, secret asks, landings, systemic CI summaries).
  for (const entry of entries ?? []) {
    const kind = entryKind(entry?.turn);
    if (!kind || typeof entry?.id !== "string" || !entry.id) continue;
    if (entry.id === "reboot-dropped") continue;
    if (entry.id.startsWith("in-") && coveredTerminals.has(entry.id.slice(3))) continue;
    const id = entry.id;
    const isSecret = id.startsWith("secret-");
    const isPr = id.startsWith("pr-");
    const type = isSecret ? "secret" : isPr ? "pr" : id.startsWith("in-") ? "local" : "entry";
    const title = clip(entry.title || entry.repo?.split("/").pop() || entry.text || id, 40);
    const body = clip(entry.reason || entry.text || title, 100);
    const at = normalizeAt(entry.at ?? entry.snooze?.updatedAt);
    const rawSnoozeId = entry.snooze?.id;
    const snoozeId = typeof rawSnoozeId === "string" && SAFE_SNOOZE_ID.test(rawSnoozeId) && !rawSnoozeId.includes("..")
      ? rawSnoozeId : null;
    pushItem({
      key: `${type}:${id}`,
      kind,
      type,
      title,
      body,
      ...(at ? { at } : {}),
      alert: kind === "needs" || kind === "ready",
      ...(snoozeId ? { snoozeId } : {}),
    });
  }

  // 3. Workflow runs (needs/stuck, working, done today).
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const startMs = dayStart.getTime();
  for (const run of runs ?? []) {
    if (typeof run?.id !== "string" || !run.id || run.archived) continue;
    const turn = run.turn ?? null;
    const updatedMs = normalizeAt(run.updatedAt ?? run.at);
    const isDone = (turn === "done" && (run.state === "accepted" || run.state === "done")) || run.state === "done";
    const kind = turn === "me" || turn === "stuck" ? "needs"
      : turn === "ready" ? "ready"
        : turn === "flight" ? "working"
          : isDone && updatedMs && updatedMs >= startMs ? "done" : null;
    if (!kind) continue;
    const detail = run.stoppedWhy || run.statusLine || run.summary || run.state || kind;
    pushItem({
      key: `run:${run.id}`,
      kind,
      type: "run",
      title: clip(run.title || run.id, 40),
      body: clip(detail, 100),
      ...(updatedMs ? { at: updatedMs } : {}),
      alert: kind === "needs" || kind === "ready",
    });
  }

  items.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || (a.kind === "done" ? (b.at ?? 0) - (a.at ?? 0) : (a.at ?? 0) - (b.at ?? 0))
    || a.key.localeCompare(b.key));

  const counts = { needs: 0, ready: 0, working: 0, done: 0 };
  for (const item of items) counts[item.kind]++;
  const groups = KIND_ORDER.map((kind) => ({ kind, label: KIND_LABEL[kind], count: counts[kind] }));

  // Machine & reboot events (worth alerting, not a task/PR).
  const events = [];
  const badge = health ? alertBadge(health) : null;
  if (badge) {
    events.push({
      key: `machine:pressure:${badge.level}`,
      kind: "machine",
      title: clip(`Machine ${badge.label}`, 40),
      body: clip(badge.detail || badge.label, 100),
      alert: badge.level === "over",
    });
  }
  if (Array.isArray(rebootDropped) && rebootDropped.length > 0) {
    const n = rebootDropped.length;
    const where = rebootDropped.map((d) => d.kind || d.address).filter(Boolean).slice(0, 3).join(", ");
    events.push({
      key: `machine:reboot:${n}`,
      kind: "machine",
      title: clip(`${n} ${n === 1 ? "agent" : "agents"} stopped by reboot`, 40),
      body: clip(where || "Resume from Reviews", 100),
      alert: true,
    });
  }

  const keptItems = items.slice(0, GLANCE_MAX_ITEMS);
  const keptEvents = events.slice(0, GLANCE_MAX_EVENTS);
  const usage = tightestUsage(quotas);
  const suppressAlerts = isWindowActive({ windowVisible, lastVisibleAt }, now);

  const assemble = (list, evs) => ({
    format: GLANCE_FORMAT,
    v: snapshotHash(counts, list, evs, usage),
    urgent: urgentHash(counts, list, evs),
    at: Math.round(now),
    windowVisible: Boolean(windowVisible),
    ...(Number.isFinite(lastVisibleAt) ? { lastVisibleAt: Math.round(lastVisibleAt) } : {}),
    suppressAlerts,
    counts,
    order: KIND_ORDER,
    groups,
    items: list,
    events: evs,
    usage,
  });

  let doc = assemble(keptItems, keptEvents);
  if (utf8Bytes(JSON.stringify(doc)) <= GLANCE_PACK_BUDGET) return doc;

  // Enforce the 15 KiB cap (leaving headroom for alert suppression flips and trailing newline) by shedding lowest-priority rows first.
  const trimmed = [...keptItems];
  const shedOrder = ["done", "working", "ready", "needs"];
  for (const kind of shedOrder) {
    while (utf8Bytes(JSON.stringify(doc)) > GLANCE_PACK_BUDGET) {
      let idx = -1;
      for (let i = trimmed.length - 1; i >= 0; i--) {
        if (trimmed[i].kind === kind) { idx = i; break; }
      }
      if (idx < 0) break;
      trimmed.splice(idx, 1);
      doc = assemble(trimmed, keptEvents);
    }
  }
  const trimmedEvents = [...keptEvents];
  while (utf8Bytes(JSON.stringify(doc)) > GLANCE_PACK_BUDGET && trimmedEvents.length > 0) {
    trimmedEvents.pop();
    doc = assemble(trimmed, trimmedEvents);
  }
  return doc;
}

// Marks alerts that arrived while the desktop window was visible with alert: false so companions list them without buzzing.
export function applyAlertSuppression(doc, suppressedKeys) {
  if (!doc || !suppressedKeys?.size) return doc;
  const muted = (entry) => Boolean(entry?.alert && suppressedKeys.has(entry.key));
  const items = doc.items ?? [];
  const events = doc.events ?? [];
  if (!items.some(muted) && !events.some(muted)) return doc;
  const nextItems = items.map((i) => (muted(i) ? { ...i, alert: false } : i));
  const nextEvents = events.map((e) => (muted(e) ? { ...e, alert: false } : e));
  return {
    ...doc,
    items: nextItems,
    events: nextEvents,
    urgent: urgentHash(doc.counts, nextItems, nextEvents),
  };
}

// Returns "urgent" (push now), "update" (calm push now), "defer" (schedule for calm window), or null (skip).
export function shouldPushEvent(prev, next, { lastSentAt = 0, now = Date.now(), calmMs = GLANCE_CALM_MS } = {}) {
  if (!next) return null;
  if (!prev) return "urgent";
  if (prev.v === next.v && prev.urgent === next.urgent) return null;
  if (prev.urgent !== next.urgent) return "urgent";
  return now - lastSentAt >= calmMs ? "update" : "defer";
}

// Strict allowlist for POST /api/action: ONLY single-turn hook permission answers and bounded snoozes.
export function validateGlanceAction(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Action body must be a JSON object" };
  }
  if (body.type === "answer") {
    for (const key of Object.keys(body)) {
      if (!ANSWER_KEYS.has(key)) return { ok: false, error: `Unexpected field: ${key}` };
    }
    const askId = typeof body.askId === "string" ? body.askId.trim() : "";
    if (!askId || !SAFE_ASK_ID.test(askId) || askId.includes("..")) {
      return { ok: false, error: "Invalid askId" };
    }
    if (body.choice !== "allow" && body.choice !== "deny") {
      return { ok: false, error: "choice must be \"allow\" or \"deny\"" };
    }
    if (body.note !== undefined && typeof body.note !== "string") {
      return { ok: false, error: "note must be a string" };
    }
    if (body.choice === "allow" && body.note && body.note.trim()) {
      return { ok: false, error: "note is only supported when denying" };
    }
    const note = typeof body.note === "string" ? cleanText(body.note).slice(0, 500) : "";
    return { ok: true, action: { type: "answer", askId, choice: body.choice, ...(note ? { note } : {}) } };
  }
  if (body.type === "snooze") {
    for (const key of Object.keys(body)) {
      if (!SNOOZE_KEYS.has(key)) return { ok: false, error: `Unexpected field: ${key}` };
    }
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || !SAFE_SNOOZE_ID.test(id) || id.includes("..")) {
      return { ok: false, error: "Invalid snooze id" };
    }
    let minutes = 30;
    if (body.minutes !== undefined) {
      if (typeof body.minutes !== "number" || !Number.isInteger(body.minutes) || body.minutes < 1 || body.minutes > 1440) {
        return { ok: false, error: "minutes must be an integer between 1 and 1440" };
      }
      minutes = body.minutes;
    }
    if (body.label !== undefined && typeof body.label !== "string") {
      return { ok: false, error: "label must be a string" };
    }
    const label = typeof body.label === "string" ? clip(body.label, 120) : "";
    return { ok: true, action: { type: "snooze", id, minutes, label } };
  }
  return { ok: false, error: "Unsupported action type" };
}

export function isLoopbackAddress(addr) {
  const s = String(addr ?? "").trim();
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}
