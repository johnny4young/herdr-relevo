// Which views hold something a reload would lose: text being written, or an action under way. Shared between the mods.
import { setShared, shared } from "herdr";
import { taskBag } from "./tasks.js";

const IN_USE = "relevo.in-use";
const CHECK_MS = 2000, RENEW_MS = 20000, STALE_MS = 60000;
let copies = 0;

// Shared state outlives the window, so a mark counts only while its view renews it.
const live = (now) => Object.fromEntries(Object.entries(shared(IN_USE) ?? {}).filter(([, at]) => now - at < STALE_MS));
export const inUse = (now = Date.now()) => Object.keys(live(now)).length > 0;

export function watchInUse(view, cx, holds) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${copies++}`;
  let at = 0;
  const release = () => {
    if (!at) return;
    const { [id]: _mine, ...others } = live(Date.now());
    at = 0;
    setShared(IN_USE, others);
  };
  const timer = cx.timer.every(CHECK_MS, () => {
    const now = Date.now(), held = Boolean(holds());
    if (held ? now - at < RENEW_MS : !at) return;
    if (!held) return release();
    const { [id]: _mine, ...others } = live(now);
    at = now;
    setShared(IN_USE, { ...others, [id]: now });
  });
  taskBag(view).track({
    cancel() { timer.cancel(); release(); },
    is_done: () => timer.is_done(),
  });
}
