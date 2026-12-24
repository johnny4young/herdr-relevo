// Fast-path terminal reads and single-key sends via Herdr 0.1.19+ view APIs, falling back to `hc`.
import * as herdr from "herdr";
import { TERMINAL_ROWS_MAX, formatTerminalRows, tailRange } from "./lib/terminal-rows.js";

const SINGLE_KEYS = {
  esc: "escape",
  escape: "escape",
  enter: "enter",
  up: "up",
  down: "down",
};

function probeTotal(address) {
  if (!address || typeof herdr.terminalRows !== "function") return null;
  try {
    const head = herdr.terminalRows(address, 0, 0);
    return head && Number.isFinite(head.total) ? head.total : null;
  } catch {
    return null;
  }
}

export const hasAttachedView = (address) => probeTotal(address) !== null;

// The screen's height from its pane. Null on the alternate screen and also with no attached view; nothing tells
// them apart, so a normal screen with no view gets no history either.
const screenRows = (address) => herdr.panes().find((p) => p.terminal === address)?.scroll?.len ?? null;

// How much history a read may ask for: none unless the screen is known to be a normal one.
export const safeHistory = (address, lines) => (screenRows(address) ? lines : 0);

// What `hc read --lines <history>` prints, read from the attached view: the screen and that much history above it,
// at most 128 rows. Null when terminalRows is unavailable, the screen size is unknown, or nothing shows.
export function readTerminalRows(address, history = 0) {
  const total = probeTotal(address), screen = screenRows(address);
  if (!total || !screen) return null;
  const { from, count } = tailRange(total, screen + history, TERMINAL_ROWS_MAX);
  if (!count) return null;
  let res;
  try {
    res = herdr.terminalRows(address, from, count);
  } catch {
    return null;
  }
  if (!res || !Array.isArray(res.rows)) return null;
  const text = formatTerminalRows(res.rows);
  return text ? text : null;
}

// Prefers synchronous terminalRows(); falls back to `hc read` when it can't match it, with history only on a known
// normal screen: asking a full-screen program for it sends a wheel event and holds the person's keys for a second.
export async function readTerminalTail(address, lines = 30, fallback = null) {
  const fast = readTerminalRows(address, lines);
  if (fast !== null) return fast;
  const history = safeHistory(address, lines);
  if (typeof fallback === "function") return (await fallback(history)) ?? "";
  const r = await herdr.exec("hc", ["read", address, "--lines", String(history)]).catch(() => null);
  return r?.code === 0 ? r.stdout ?? "" : "";
}

// Dispatches a single mapped key via terminal.send_key when an attached view exists.
// Returns true if dispatched, false when the caller should fall back to `hc keys`.
export function sendSingleKey(address, key) {
  const mapped = SINGLE_KEYS[String(key ?? "").toLowerCase()];
  if (!mapped || !hasAttachedView(address)) return false;
  herdr.run("terminal.send_key", { keys: mapped, terminal: address });
  return true;
}
