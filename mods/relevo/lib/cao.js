// Read-only classification for AWS CLI Agent Orchestrator (CAO) terminals in Herdr.
// CAO sets cao.managed="1" and cao.waiting="<1..999>" while a supervisor waits on workers.
export const CAO_MANAGED_LABEL = "cao.managed";
export const CAO_WAITING_LABEL = "cao.waiting";

const WAITING_COUNT = /^[1-9]\d{0,2}$/;

export const isCaoManaged = (labels) => labels?.[CAO_MANAGED_LABEL] === "1";

export function caoWaitingCount(labels) {
  if (!isCaoManaged(labels)) return 0;
  const raw = labels?.[CAO_WAITING_LABEL];
  return typeof raw === "string" && WAITING_COUNT.test(raw) ? Number(raw) : 0;
}

// `kind`: "none"; "asks" when a human prompt, MCP wait, or stop error takes precedence;
// "waiting" with `count` and copy while the supervisor delegates to workers.
export function caoWait(labels, { status = null } = {}) {
  const count = caoWaitingCount(labels);
  if (!count) return { kind: "none", count: 0, says: null };
  if (status === "blocked" || labels?.["agent.mcp"] || labels?.["agent.stop"]) {
    return { kind: "asks", count, says: null };
  }
  return { kind: "waiting", count, says: count === 1 ? "waiting on 1 worker" : `waiting on ${count} workers` };
}
