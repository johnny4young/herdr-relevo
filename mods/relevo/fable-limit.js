// Claude's separate weekly limit for Fable: no quota reading reports it, so it is learned from a turn whose error names it.
import { setShared, shared } from "herdr";
import { terminalAccount } from "./lib/handoff.js";
import { providerFor } from "./lib/launch.js";
import { PROVIDERS } from "./lib/providers.js";
import { FABLE_LIMITS, isFable } from "./lib/quota-routing.js";
import { WEEK } from "./lib/time.js";
import { setSharedIfChanged } from "./shared-state.js";
import { AGENT_CONTEXT } from "./usage-scan.js";

// The last stop read in each terminal, so a mark you clear does not come back from the same stop.
export const FABLE_STOPS = "relevo.quota.fable.stops";
// Another terminal's turn, already running at the stop, can still finish after it.
const SETTLE = 60;

// A transcript that ends in an error has no context, so a stopped agent's model comes from its hook.
export function agentModel(labels, context) {
  if (labels?.["agent.stop"] && labels["agent.fable"]) return "fable";
  return context?.model || labels?.["agent.model"] || null;
}

export function clearFableLimit(account) {
  const limits = { ...shared(FABLE_LIMITS) };
  delete limits[account];
  setShared(FABLE_LIMITS, limits);
}

export function watchFableLimit(terms, quotas, now = Date.now() / 1000) {
  const contexts = shared(AGENT_CONTEXT) ?? {}, limits = { ...shared(FABLE_LIMITS) };
  // Kept for the week a mark can last: a terminal of another machine can drop off the list and come back.
  const stops = Object.fromEntries(Object.entries(shared(FABLE_STOPS) ?? {}).filter(([, at]) => at > now - WEEK));
  for (const k of terms) {
    const account = terminalAccount(k), context = contexts[k.address], mark = limits[account];
    if (!account || k.state !== "live" || providerFor(account) !== PROVIDERS.claude) continue;
    // A message's time is rounded and the hook's is cut, so they can be a second apart.
    if (mark && isFable(context?.model) && context.at > mark.at + (mark.terminal === k.address ? 1 : SETTLE)) delete limits[account];
    const at = Number(k.labels?.["agent.fable"]);
    if (!at || stops[k.address] === at) continue;
    stops[k.address] = at;
    limits[account] = { at, resets: at + WEEK, terminal: k.address };
  }
  for (const [account, mark] of Object.entries(limits)) {
    const resets = quotas?.[account]?.d7?.resets;
    // Past its reset, or in a week that began after the stop.
    if (mark.resets <= now || resets - WEEK > mark.at) delete limits[account];
    // Readings drift by a second, and every write draws all the mods again.
    else if (resets && Math.abs(resets - mark.resets) > 60) limits[account] = { ...mark, resets };
  }
  setSharedIfChanged(FABLE_STOPS, Object.keys(stops).length ? stops : null);
  setSharedIfChanged(FABLE_LIMITS, Object.keys(limits).length ? limits : null);
}
