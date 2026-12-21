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

// Reads up to 128 tail rows synchronously from an attached view, trimming trailing blank screen rows.
// Returns null when terminalRows is unavailable, detached, or yields no visible text.
export function readTerminalRows(address, lines = null) {
  const total = probeTotal(address);
  if (total === null || total === 0) return null;
  const { from, count } = tailRange(total, TERMINAL_ROWS_MAX, TERMINAL_ROWS_MAX);
  if (!count) return null;
  let res;
  try {
    res = herdr.terminalRows(address, from, count);
  } catch {
    return null;
  }
  if (!res || !Array.isArray(res.rows)) return null;
  const text = formatTerminalRows(res.rows, lines);
  return text ? text : null;
}

// Prefers synchronous terminalRows() (covering active screen + scrollback up to 128 rows);
// falls back to `hc read --lines <lines>` when detached, unsupported, or blank.
export async function readTerminalTail(address, lines = 30, fallback = null) {
  const fast = readTerminalRows(address);
  if (fast !== null) return fast;
  if (typeof fallback === "function") return (await fallback()) ?? "";
  const r = await herdr.exec("hc", ["read", address, "--lines", String(lines)]).catch(() => null);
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
