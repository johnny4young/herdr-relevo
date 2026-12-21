// Shared-state write guard: Herdr re-renders all mods on every setShared call, so skip no-op writes.
import { setShared, shared } from "herdr";

function sameShared(prev, next) {
  if (Object.is(prev, next)) return true;
  if ((prev ?? null) === null && (next ?? null) === null) return true;
  if (!prev || !next || typeof prev !== "object" || typeof next !== "object") return false;
  return JSON.stringify(prev) === JSON.stringify(next);
}

export function setSharedIfChanged(key, value) {
  if (sameShared(shared(key), value)) return false;
  setShared(key, value);
  return true;
}
