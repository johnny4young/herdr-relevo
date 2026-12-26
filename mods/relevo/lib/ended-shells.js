// The shells an ended Claude session left and nobody used since: Tabs dims them and Spaces can close them together.

const GRACE_MS = 60_000;
// Claude itself still reads its terminal for a moment after the hook wrote the time.
const LEAVING_S = 5;
const endedAt = (k) => Number(k.labels?.["agent.ended"]) || 0;

// What Herdr's records tell: a terminal of this machine marked by the hook, idle, with no live terminal under it.
// Ending a terminal ends the ones it started (`hc run --bg`) too.
export function endedShells(terms, now = Date.now()) {
  const by = new Map(terms.map((k) => [k.address, k])), above = new Set();
  for (const k of terms) if (k.state === "live") for (let p = k.parent; p && !above.has(p); p = by.get(p)?.parent) above.add(p);
  return terms.filter((k) => k.state === "live" && endedAt(k) > 0 && now - endedAt(k) * 1000 >= GRACE_MS
    && !String(k.address).includes("/") && !above.has(k.address) && Boolean(k.pid) && (!k.foreground?.pid || k.foreground.pid === k.pid));
}

// Those the last reading found unused that still look it. The one the person is in, or has over its pane, stays out.
export function offeredShells(alive, terms, focus = null, now = Date.now()) {
  const unused = new Set((alive?.terminals ?? []).filter((x) => x.exitedAgent).map((x) => x.address));
  return endedShells(terms, now).filter((k) => unused.has(k.address) && k.address !== focus?.terminal && k.address !== focus?.shown);
}

// Prints the address of each shell with no process under it, whose terminal took no input since Claude left.
export const UNUSED = 'for a; do IFS=: read -r t pid at <<< "$a"; tty=$(ps -o tty= -p "$pid" | tr -d " "); [ -n "$tty" ] || continue; '
  + 'used=$(stat -c %X "/dev/$tty" 2>/dev/null || stat -f %a "/dev/$tty" 2>/dev/null) || continue; [ "$used" -le "$at" ] 2>/dev/null || continue; '
  + 'pgrep -P "$pid" >/dev/null; [ $? = 1 ] && echo "$t"; done; exit 0';
export async function unusedShells(exec, shells) {
  if (!shells.length) return [];
  const r = await exec("bash", ["-c", UNUSED, "bash", ...shells.map((k) => `${k.address}:${k.pid}:${endedAt(k) + LEAVING_S}`)]).catch(() => null);
  const unused = new Set(String(r?.stdout ?? "").split("\n").filter(Boolean));
  return shells.filter((k) => unused.has(k.address));
}
