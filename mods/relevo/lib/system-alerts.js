// Deterministic notification tags and click-action decoding for native OS notifications.
const SAFE_ADDR = /^[A-Za-z0-9_.:/@-]+$/;
const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;
const SAFE_PR = /^[A-Za-z0-9_.:/#-]+$/;
const PR_TOPICS = new Set(["ci", "threads", "decision", "other"]);

const isSafe = (value, pattern) => (
  typeof value === "string"
  && value.length > 0
  && !value.startsWith("-")
  && !value.includes("..")
  && pattern.test(value)
);

export const agentTag = (address) => (isSafe(address, SAFE_ADDR) ? `agent:${address}` : null);
export const cacheTag = (address) => (isSafe(address, SAFE_ADDR) ? `cache:${address}` : null);
export const bgTag = (address) => (isSafe(address, SAFE_ADDR) ? `bg:${address}` : null);

export const quotaTag = (key, win, handoff = false) => {
  if (!isSafe(key, SAFE_ID)) return null;
  if (handoff) return `quota-handoff:${key}`;
  return isSafe(win, SAFE_ID) ? `quota:${key}.${win}` : null;
};

export const reviewTag = () => "review:inbox";

export function prTopic(kind) {
  if (kind === "ci-failed" || kind === "ci-passed") return "ci";
  if (kind === "threads") return "threads";
  if (kind === "approved" || kind === "changes") return "decision";
  return "other";
}

export function prEntityId(event) {
  const url = typeof event === "string" ? event : event?.url;
  const match = /\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#]|$)/.exec(String(url ?? ""));
  if (match) {
    const id = `${match[1]}#${match[2]}`;
    if (isSafe(id, SAFE_PR)) return id;
  }
  const repo = typeof event === "object" ? event?.repo : null;
  if (typeof repo === "string" && repo.trim()) {
    const clean = repo.trim().replace(/[^A-Za-z0-9_.:/#-]/g, "_").replace(/\.{2,}/g, "_");
    if (isSafe(clean, SAFE_PR)) return clean;
  }
  return "unknown";
}

export const prTag = (event) => `pr:${prEntityId(event)}:${prTopic(event?.kind)}`;
export const prTagsFor = (eventOrUrl) => {
  const id = prEntityId(eventOrUrl);
  return ["ci", "threads", "decision"].map((topic) => `pr:${id}:${topic}`);
};
export const mergedTag = (event) => `merged:${prEntityId(event)}`;
export const resultTag = (taskId) => (isSafe(taskId, SAFE_ID) ? `result:${taskId}` : null);
export const batchTag = (goalId) => (isSafe(goalId, SAFE_ID) ? `batch:${goalId}` : null);

// Reconstructs the Herdr command from a notification tag alone so clicks survive reloads and restarts.
export function actionForTag(tag) {
  if (typeof tag !== "string" || !tag) return null;
  if (tag === "review:inbox") return { name: "layout.show", args: { id: "panel" } };
  const idx = tag.indexOf(":");
  if (idx <= 0) return null;
  const ns = tag.slice(0, idx);
  const rest = tag.slice(idx + 1);
  if (ns === "agent" || ns === "cache" || ns === "bg") {
    return isSafe(rest, SAFE_ADDR) ? { name: "agent.focus", args: { terminal: rest } } : null;
  }
  if (ns === "quota-handoff") {
    return isSafe(rest, SAFE_ID) ? { name: `relevo.handoff-from-${rest}` } : null;
  }
  if (ns === "result") {
    return isSafe(rest, SAFE_ID) ? { name: `relevo.reveal-result-${rest}` } : null;
  }
  if (ns === "batch") {
    return isSafe(rest, SAFE_ID) ? { name: `relevo.workflow-${rest}` } : null;
  }
  if (ns === "pr") {
    const last = rest.lastIndexOf(":");
    if (last <= 0) return null;
    const id = rest.slice(0, last);
    const topic = rest.slice(last + 1);
    return isSafe(id, SAFE_PR) && PR_TOPICS.has(topic) ? { name: "relevo.panel-reviews" } : null;
  }
  if (ns === "merged") {
    return isSafe(rest, SAFE_PR) ? { name: "relevo.panel-reviews" } : null;
  }
  return null;
}

// True for any well-formed Relevo notification tag, including non-action quota alerts.
export function isRelevoTag(tag) {
  if (typeof tag !== "string" || !tag) return false;
  if (actionForTag(tag) !== null) return true;
  if (tag.startsWith("quota:")) {
    const rest = tag.slice(6);
    const dot = rest.lastIndexOf(".");
    return dot > 0 && isSafe(rest.slice(0, dot), SAFE_ID) && isSafe(rest.slice(dot + 1), SAFE_ID);
  }
  return false;
}

// Preserves legacy terminal-notifier -group naming (agent:<addr> -> relevo-<addr>).
export function legacyGroup(tag) {
  if (typeof tag !== "string" || !tag) return null;
  if (tag.startsWith("agent:")) {
    const addr = tag.slice(6);
    if (!isSafe(addr, SAFE_ADDR)) return null;
    return `relevo-${addr.replace(/[^A-Za-z0-9_.:/-]/g, "_")}`;
  }
  const clean = tag.replace(/[^A-Za-z0-9_.:/-]/g, "_").replace(/\.{2,}/g, "_");
  return clean ? `relevo-${clean}` : null;
}
