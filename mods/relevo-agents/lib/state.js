// Pure state helpers for relevo-agents: native AgentInfo.since tracking and helper-fold overrides.

const CHANGED_TTL_MS = 30 * 86400000;

export function validSince(agent, now = Date.now()) {
  const ms = agent?.since;
  // Ahead of this clock counts as missing: clamping to now would restamp it on every poll.
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms <= now ? ms : null;
}

export function agentSince(changed, agent, now = Date.now()) {
  return validSince(agent, now) ?? changed?.[agent?.address]?.at ?? 0;
}

// Updates state timestamps using native AgentInfo.since when present (including backfilling
// persisted poll timestamps whose status did not change) and prunes stale departed agents.
export function trackAgentChanges(changed, list, now = Date.now()) {
  let dirty = false;
  for (const a of list) {
    const s = a.status === "done" ? "idle" : a.status;
    const native = validSince(a, now);
    const prev = changed[a.address];
    if (prev?.s === s) {
      if (native !== null && prev.at !== native) {
        changed[a.address] = { s, at: native };
        dirty = true;
      }
      continue;
    }
    changed[a.address] = { s, at: native ?? now };
    dirty = true;
  }
  if (!dirty) return false;
  const listed = new Set(list.map((a) => a.address));
  for (const [k, c] of Object.entries(changed)) {
    if (!listed.has(k) && now - c.at > CHANGED_TTL_MS) delete changed[k];
  }
  return true;
}

// Resets per-agent helper fold overrides whenever the layout default switches live in Settings.
export function syncHelperFoldOption(helperToggled, lastDefault, nextDefault) {
  const next = Boolean(nextDefault);
  if (lastDefault !== null && lastDefault !== next) helperToggled.clear();
  return next;
}

export const isHelperFolded = (helperToggled, defaultFolded, address) => Boolean(defaultFolded) !== helperToggled.has(address);

export function toggleHelperFold(helperToggled, address) {
  if (helperToggled.has(address)) helperToggled.delete(address);
  else helperToggled.add(address);
}
