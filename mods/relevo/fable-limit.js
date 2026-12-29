// Claude's separate weekly limit for Fable: no quota reading reports it, so it is learned from the turns that stop on it.
import { setShared, shared } from "herdr";
import { terminalAccount } from "./lib/handoff.js";
import { providerFor } from "./lib/launch.js";
import { PROVIDERS } from "./lib/providers.js";
import { FABLE_LIMITS, NEAR_FULL, isFable, usedOf } from "./lib/quota-routing.js";
import { WEEK } from "./lib/time.js";
import { setSharedIfChanged } from "./shared-state.js";
import { AGENT_CONTEXT } from "./usage-scan.js";

// The last stop read in each terminal, so a mark you clear does not come back from the same stop.
export const FABLE_STOPS = "relevo.quota.fable.stops";
// The quota of a later moment says nothing about why a turn stopped.
const INFER_WITHIN = 120;
// A turn already running at the stop can still finish after it.
const SETTLE = 60;
const LATE_READING = 1800;

// A stopped agent's transcript ends in the error, so its hook knows the model; otherwise the last message does.
export function agentModel(labels, context) {
  const label = labels?.["agent.model"];
  return (labels?.["agent.stop"] === "rate_limit" ? label || context?.model : context?.model || label) || null;
}

export function clearFableLimit(account) {
  const limits = { ...shared(FABLE_LIMITS) };
  delete limits[account];
  setShared(FABLE_LIMITS, limits);
}

// A message that names the limit is enough. One that names none counts only while the account had room in both windows;
// past NEAR_FULL routing avoids the account anyway.
function stoppedOnFable(labels, q, at, now) {
  if (labels["agent.stop"] !== "rate_limit") return false;
  if (labels["agent.limit"] === "fable") return true;
  return labels["agent.limit"] === "unknown" && isFable(labels["agent.model"]) && now - at < INFER_WITHIN
    && Boolean(q?.h5 || q?.d7) && usedOf(q) < NEAR_FULL;
}

function ended({ at, resets, inferred }, q, now) {
  // The week began after the stop, or the stop was the account's own limit and its reading came late.
  return resets <= now || q?.d7?.resets - WEEK > at
    || (inferred && usedOf(q) >= 100 && q.updated >= at && q.updated - at < LATE_READING);
}

export function watchFableLimit(terms, quotas, now = Date.now() / 1000) {
  if (!quotas) return;
  const contexts = shared(AGENT_CONTEXT) ?? {}, was = shared(FABLE_STOPS) ?? {};
  const limits = { ...shared(FABLE_LIMITS) }, stops = {};
  for (const k of terms) {
    const account = terminalAccount(k), labels = k.labels ?? {}, context = contexts[k.address];
    if (!account || k.state !== "live" || providerFor(account) !== PROVIDERS.claude) continue;
    if (isFable(context?.model) && context.at > limits[account]?.at + SETTLE) delete limits[account];
    const at = Number(labels["agent.stop-at"]);
    if (!at) continue;
    stops[k.address] = at;
    if (was[k.address] === at || !stoppedOnFable(labels, quotas[account], at, now)) continue;
    limits[account] = { at, resets: at + WEEK, inferred: labels["agent.limit"] !== "fable" };
  }
  for (const [account, mark] of Object.entries(limits)) {
    const q = quotas[account], resets = q?.d7?.resets;
    if (ended(mark, q, now)) delete limits[account];
    // Readings drift by a second, and every write draws all the mods again.
    else if (resets && Math.abs(resets - mark.resets) > 60) limits[account] = { ...mark, resets };
  }
  setSharedIfChanged(FABLE_STOPS, Object.keys(stops).length ? stops : null);
  setSharedIfChanged(FABLE_LIMITS, Object.keys(limits).length ? limits : null);
}
