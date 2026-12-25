// Fleet Wall layout builder: urgency-ranked multi-terminal split layout for Herdr native window overlays; pure.

export const WALL_KEY = "relevo-fleet-wall";
export const WALL_PINS = "relevo.wall.pins";
export const WALL_SLOTS = "relevo.wall.slots";
const STATUS_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

export function wallGridSize(viewportWidth = 1440) {
  return viewportWidth >= 1600 ? { cols: 3, rows: 2, max: 6 } : { cols: 2, rows: 2, max: 4 };
}

// Ranks live agents by urgency (Needs me -> Done -> Working -> Idle), pinned first, then recency.
export function rankWallAgents(agentsList = [], { pinned = new Set(), contexts = {} } = {}) {
  return [...agentsList].sort((a, b) => {
    const pa = pinned.has(a.address) ? 1 : 0, pb = pinned.has(b.address) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const ra = STATUS_RANK[a.status] ?? 0, rb = STATUS_RANK[b.status] ?? 0;
    if (ra !== rb) return rb - ra;
    const sa = contexts[a.address]?.stalled ? 1 : 0, sb = contexts[b.address]?.stalled ? 1 : 0;
    if (sa !== sb) return sb - sa;
    return (b.seq ?? 0) - (a.seq ?? 0);
  });
}

// Picks the visible tiles up to `max`, preserving pinned slots and returning the overflow pool for swap-next.
export function selectWallSlots(ranked, max = 4) {
  return {
    visible: ranked.slice(0, max),
    overflow: ranked.slice(max),
  };
}

function tileNode(agent, index) {
  return {
    kind: "split",
    axis: "vertical",
    children: [
      {
        id: `wall-hdr-${index}`,
        mod: "relevo",
        size: { px: 26 },
        props: { role: "fleet-wall-header", slot: index, address: agent.address, pane: agent.pane, name: agent.space_name || agent.tab_name || agent.address },
      },
      {
        id: `wall-term-${index}`,
        terminal: agent.address,
      },
    ],
  };
}

// Builds a native GPUI split tree for `openOverlay({ kind: "window", key: WALL_KEY, layout })`.
export function buildWallLayout(visible, { cols = 2 } = {}) {
  if (!visible?.length) return null;
  if (visible.length === 1) return tileNode(visible[0], 0);
  const gridCols = Math.min(cols, visible.length);
  const rows = [];
  for (let i = 0; i < visible.length; i += gridCols) {
    const slice = visible.slice(i, i + gridCols).map((a, j) => tileNode(a, i + j));
    rows.push(slice.length === 1 ? slice[0] : { kind: "split", axis: "horizontal", children: slice });
  }
  return rows.length === 1 ? rows[0] : { kind: "split", axis: "vertical", children: rows };
}
