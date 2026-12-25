// Fleet Wall: the live agents side by side, as a Herdr window layout. Pure, for the tests.
export const WALL_KEY = "relevo-fleet-wall";
export const WALL_PINS = "relevo.wall.pins";
export const HEADER = 30;
const RANK = { blocked: 3, done: 2, working: 1 };

export const wallSize = (width) => (width >= 1600 ? { cols: 3, max: 6 } : { cols: 2, max: 4 });

// Pinned first, then who needs you, who finished, who works and who rests.
export const rankAgents = (agents, pins) => [...agents].sort((a, b) => Number(pins.has(b.address)) - Number(pins.has(a.address))
  || (RANK[b.status] ?? 0) - (RANK[a.status] ?? 0));

// Rows of terminals, each under a header that names it. The last tile of the first row carries the wall's close button.
export function wallLayout(addresses, cols) {
  const rows = [];
  for (let i = 0; i < addresses.length; i += cols) {
    rows.push({ id: `wall-row-${i}`, type: "row", children: addresses.slice(i, i + cols).map((address, j) => ({
      id: `wall-${i + j}`, type: "column", children: [
        { id: `wall-head-${i + j}`, type: "block", size: { px: HEADER },
          content: { mod: "relevo", props: { role: "wall-header", address, wall: addresses, close: i + j === Math.min(cols, addresses.length) - 1 } } },
        { id: `wall-term-${i + j}`, type: "block", content: { terminal: address } },
      ] })) });
  }
  return { id: "wall", type: "column", children: rows };
}
