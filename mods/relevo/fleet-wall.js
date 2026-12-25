// Fleet Wall (⌘⇧W): urgency-ranked 2x2 / 3x2 live terminal grid via Herdr native window overlay.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, closeOverlay, notify, openOverlay, props, run, setShared, shared, window } from "herdr";
import { theme } from "./lib/readable.js";
import { laneGlyph } from "./ui.js";
import { AGENT_CONTEXT } from "./usage-scan.js";
import { WALL_KEY, WALL_PINS, WALL_SLOTS, buildWallLayout, rankWallAgents, selectWallSlots, wallGridSize } from "./lib/fleet-wall.js";

function plainTurn(status) {
  if (status === "blocked") return "me";
  if (status === "working") return "flight";
  if (status === "done") return "ready";
  return "old";
}

function pinnedSet() {
  return new Set(shared(WALL_PINS) ?? []);
}

export function openFleetWall({ overrideVisible = null } = {}) {
  const list = agents();
  if (!list.length) {
    notify({ title: "No live agents for Fleet Wall", level: "info", timeout: 2500 });
    return false;
  }
  const contexts = shared(AGENT_CONTEXT) ?? {};
  const viewportWidth = window()?.width ?? 1440;
  const { cols, max } = wallGridSize(viewportWidth);
  const ranked = rankWallAgents(list, { pinned: pinnedSet(), contexts });
  const visible = overrideVisible?.length ? overrideVisible : selectWallSlots(ranked, max).visible;
  const layout = buildWallLayout(visible, { cols });
  if (!layout) return false;
  setShared(WALL_SLOTS, visible.map((a) => a.address));
  openOverlay({ kind: "window", key: WALL_KEY, title: `Fleet Wall · ${visible.length}`, layout });
  return true;
}

export function toggleWallPin(address) {
  const next = pinnedSet();
  if (next.has(address)) next.delete(address);
  else next.add(address);
  setShared(WALL_PINS, [...next]);
  return next.has(address);
}

export function swapWallSlot(slotIndex) {
  const list = agents();
  const contexts = shared(AGENT_CONTEXT) ?? {};
  const ranked = rankWallAgents(list, { pinned: pinnedSet(), contexts });
  const curAddrs = shared(WALL_SLOTS) ?? [];
  const byAddr = new Map(list.map((a) => [a.address, a]));
  const current = curAddrs.map((addr) => byAddr.get(addr)).filter(Boolean);
  const shown = new Set(current.map((a) => a.address));
  const next = ranked.find((a) => !shown.has(a.address));
  if (!next || slotIndex < 0 || slotIndex >= current.length) {
    notify({ title: "No other agent to swap in", level: "info", timeout: 2000 });
    return false;
  }
  const updated = [...current];
  updated[slotIndex] = next;
  return openFleetWall({ overrideVisible: updated });
}

// 26px tile header above each live terminal leaf in Fleet Wall; never intercepts Esc from embedded terminals.
export class FleetWallHeader {
  render() {
    const t = theme(), p = props() ?? {};
    const addr = p.address;
    const live = agents().find((a) => a.address === addr) ?? { address: addr, status: "idle", pane: p.pane, space_name: p.name };
    const ctx = (shared(AGENT_CONTEXT) ?? {})[addr] ?? null;
    const pinned = pinnedSet().has(addr);
    const turn = plainTurn(live.status);
    const what = live.status === "blocked" ? ((shared("relevo.reasons") ?? {})[addr] ?? "needs you")
      : live.status === "working" ? (ctx?.doing ?? "working")
        : live.status === "done" ? "finished" : "idle";
    return h_flex().id(`wall-header-${addr}`).w_full().h(26).px(8).gap(6).items_center()
      .bg(t.chrome).border_b(1).border_color(t.border).text_size(11)
      .child(laneGlyph(t, turn))
      .child(div().flex_none().max_w(130).truncate().font_semibold().text_color(t.foreground).child(live.space_name || p.name || addr))
      .child(div().flex_1().min_w(0).truncate().text_color(turn === "me" ? t.blocked : t.muted).child(what))
      .child(div().id(`wall-pin-${addr}`).flex_none().px(5).h(18).flex().items_center().rounded(4).cursor_pointer()
        .text_color(pinned ? t.accent : t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(pinned ? "Unpin slot" : "Pin slot in Fleet Wall")
        .on_click((_e, cx) => { toggleWallPin(addr); cx.notify(); })
        .child(pinned ? "Pinned" : "Pin"))
      .child(div().id(`wall-swap-${addr}`).flex_none().px(5).h(18).flex().items_center().rounded(4).cursor_pointer()
        .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Swap with next waiting/working agent")
        .on_click(() => swapWallSlot(p.slot ?? 0))
        .child("↺"))
      .child(div().id(`wall-focus-${addr}`).flex_none().px(5).h(18).flex().items_center().rounded(4).cursor_pointer()
        .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Jump to space and close wall")
        .on_click(() => {
          closeOverlay(WALL_KEY);
          if (live.pane) run("pane.focus", { pane: live.pane });
          else run("agent.focus", { terminal: addr });
        })
        .child("↗"));
  }
}
