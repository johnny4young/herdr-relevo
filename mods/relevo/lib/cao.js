// A supervisor of AWS CLI Agent Orchestrator (CAO) that ended its turn while its workers run. Relevo only reads the labels.
import { asksInProse } from "./agent-ask.js";

const COUNT = /^[1-9]\d{0,2}$/;

// What it says, or null when it isn't waiting: it works, it needs you first, or no worker it started is open here, since
// only a running cao-server clears cao.waiting. `terms`: address -> terminal.
export function caoWait(agent, terms, context = null) {
  const labels = terms.get(agent.address)?.labels, n = labels?.["cao.managed"] === "1" ? labels["cao.waiting"] : "";
  if (!COUNT.test(n) || !["idle", "done"].includes(agent.status)) return null;
  if (labels["agent.mcp"] || labels["agent.stop"] || asksInProse(agent, labels, context)) return null;
  const id = labels["cao.terminal_id"];
  if (!id || ![...terms.values()].some((k) => k.state === "live" && k.labels?.["cao.caller"] === id)) return null;
  return `waiting on ${n} ${n === "1" ? "worker" : "workers"}`;
}
