// A supervisor of AWS CLI Agent Orchestrator (CAO) that ended its turn while its workers run. CAO writes both labels and
// clears cao.waiting when none is left; Relevo only reads them.
const COUNT = /^[1-9]\d{0,2}$/;

export const caoWorkers = (labels) => (labels?.["cao.managed"] === "1" && COUNT.test(labels["cao.waiting"]) ? Number(labels["cao.waiting"]) : 0);

// What it says, or null when it isn't waiting on them: still at work, or it needs you first.
export function caoWait(labels, status) {
  const n = caoWorkers(labels);
  if (!n || !["idle", "done"].includes(status) || labels["agent.ask"] || labels["agent.mcp"] || labels["agent.stop"]) return null;
  return `waiting on ${n} ${n === 1 ? "worker" : "workers"}`;
}
