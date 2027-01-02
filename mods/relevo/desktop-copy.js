// Copies of Claude Desktop sessions on their way to a tab here. Kept in shared state, so every list knows of one and it
// outlives the view that started it.
import { setShared, shared } from "herdr";

export const COPYING = "relevo.desktop.copying";
// { session id: when it was settled }: a session shows again once it does something later.
export const SETTLED = "relevo.desktop.settled";
// Longer than its process may take.
const COPY_MS = 130000;

export const copyRan = (r) => !r.error && !r.blocked && !r.unconfirmed;

export function copying(id) {
  const c = shared(COPYING)?.[id];
  return c && Date.now() - c.at < COPY_MS ? c : null;
}

export const anyCopying = () => Object.keys(shared(COPYING) ?? {}).some((id) => copying(id));

// Null when one is already on its way.
export function startCopy(id, says) {
  if (copying(id)) return null;
  const at = Date.now();
  setShared(COPYING, { ...shared(COPYING), [id]: { says, at } });
  return { id, at };
}

// Settled as of the click: what the session asks after it is new.
export function endCopy({ id, at }, ran) {
  const { [id]: c, ...rest } = shared(COPYING) ?? {};
  if (c?.at === at) setShared(COPYING, rest);
  const mark = Math.ceil(at / 1000), marks = shared(SETTLED) ?? {};
  if (ran && !(marks[id] >= mark)) setShared(SETTLED, { ...marks, [id]: mark });
}
