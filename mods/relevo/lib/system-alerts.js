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

// `click` is what the alert offers: "handoff", "wait", "usage", or nothing.
export const quotaTag = (key, win, click = null) => {
  if (!isSafe(key, SAFE_ID) || !isSafe(win, SAFE_ID)) return null;
  return `${click ? `quota-${click}` : "quota"}:${key}.${win}`;
};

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
// One alert lists the PRs that arrived together; the first names it.
export const reviewTag = (pr) => `review:${prEntityId(pr)}`;
export const mergedTag = (event) => `merged:${prEntityId(event)}`;
export const resultTag = (taskId) => (isSafe(taskId, SAFE_ID) ? `result:${taskId}` : null);
export const batchTag = (goalId) => (isSafe(goalId, SAFE_ID) ? `batch:${goalId}` : null);

// What looking at an agent answers.
export const agentTags = (address) => [agentTag(address), cacheTag(address), bgTag(address)];

// The alerts whose news a row of Reviews or Runs shows, by its id.
export function rowTags(id) {
  const at = id.indexOf("-"), of = id.slice(at + 1);
  switch (id.slice(0, at)) {
    case "in": return agentTags(of);
    case "pr": case "land": return prTagsFor(of);
    case "result": case "task": return [resultTag(of)];
    case "goal": return [batchTag(of)];
    default: return [];
  }
}

// The account of "<account>.<window>".
function quotaKey(rest) {
  const dot = rest.lastIndexOf("."), key = rest.slice(0, dot);
  return dot > 0 && isSafe(key, SAFE_ID) && isSafe(rest.slice(dot + 1), SAFE_ID) ? key : null;
}

// Reconstructs the Herdr command from a notification tag alone so clicks survive reloads and restarts.
export function actionForTag(tag) {
  if (typeof tag !== "string" || !tag) return null;
  const idx = tag.indexOf(":");
  if (idx <= 0) return null;
  const ns = tag.slice(0, idx);
  const rest = tag.slice(idx + 1);
  if (ns === "agent" || ns === "cache" || ns === "bg") {
    return isSafe(rest, SAFE_ADDR) ? { name: "agent.focus", args: { terminal: rest } } : null;
  }
  if (ns === "quota-handoff" || ns === "quota-wait" || ns === "quota-usage") {
    const key = quotaKey(rest);
    return !key ? null : { name: ns === "quota-usage" ? "relevo.account-usage" : `relevo.${ns.slice(6)}-from-${key}` };
  }
  if (ns === "review") {
    return isSafe(rest, SAFE_PR) ? { name: "layout.show", args: { id: "panel" } } : null;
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
  return actionForTag(tag) !== null || (tag.startsWith("quota:") && quotaKey(tag.slice(6)) !== null);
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
