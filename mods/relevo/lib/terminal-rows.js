// Pure helpers for turning Herdr's terminalRows() grid into plain text lines.

export const TERMINAL_ROWS_MAX = 128;

export function tailRange(total, count = TERMINAL_ROWS_MAX, maxRows = TERMINAL_ROWS_MAX) {
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const safeMax = Number.isFinite(maxRows) && maxRows > 0 ? Math.floor(maxRows) : TERMINAL_ROWS_MAX;
  const want = Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), safeMax) : 0;
  const actual = Math.min(safeTotal, want);
  return { from: Math.max(0, safeTotal - actual), count: actual };
}

// Joins cell text per row, stitches soft-wrapped rows onto one logical line, drops trailing
// blank rows below the cursor, and optionally keeps only the last `lines` logical lines.
export function formatTerminalRows(rows, lines = null, { joinWrapped = true } = {}) {
  if (!Array.isArray(rows) || !rows.length) return "";
  const logical = [];
  let current = "";
  let continuing = false;
  for (const row of rows) {
    const text = Array.isArray(row?.cells) ? row.cells.map((c) => c?.text || " ").join("") : "";
    const wrapped = Boolean(joinWrapped && row?.wrapped);
    current = continuing ? current + text : text;
    if (wrapped) {
      continuing = true;
    } else {
      logical.push(current.replace(/\s+$/, ""));
      current = "";
      continuing = false;
    }
  }
  if (continuing) logical.push(current.replace(/\s+$/, ""));
  while (logical.length && !logical.at(-1)) logical.pop();
  if (!logical.length) return "";
  const slice = Number.isInteger(lines) && lines > 0 ? logical.slice(-lines) : logical;
  return slice.join("\n");
}
