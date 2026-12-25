// Fleet Wall (⌥⌘O): up to 4 live terminals side by side, 6 in a wide window, in a window of their own.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, closeOverlay, notify, openOverlay, props, run, setShared, shared, window } from "herdr";
import { theme } from "./lib/readable.js";
import { TEXT } from "./lib/scale.js";
import { button, icon, laneGlyph } from "./ui.js";
import { AGENT_CONTEXT } from "./usage-scan.js";
import { WALL_KEY, WALL_PINS, rankAgents, wallLayout, wallSize } from "./lib/fleet-wall.js";

const pins = () => new Set(shared(WALL_PINS) ?? []);
const TURN = { blocked: "me", working: "flight", done: "ready" };

function show(addresses) {
  openOverlay({ kind: "window", key: WALL_KEY, width: 0.92, height: 0.88, layout: wallLayout(addresses, wallSize(window()?.width ?? 0).cols) });
}

export function openFleetWall() {
  const list = rankAgents(agents(), pins()).slice(0, wallSize(window()?.width ?? 0).max);
  if (!list.length) return notify({ title: "No agents to show", level: "info", timeout: 2500 });
  show(list.map((a) => a.address));
}

export class WallHeader {
  // The most urgent agent the wall doesn't show takes this place.
  swap(address, wall) {
    const live = new Set(agents().map((a) => a.address)), next = rankAgents(agents(), pins()).find((a) => !wall.includes(a.address));
    if (!next) return notify({ title: "Every agent is on the wall", level: "info", timeout: 2000 });
    show(wall.map((x) => (x === address ? next.address : x)).filter((x) => live.has(x)));
  }

  pin(address) {
    const next = pins();
    if (!next.delete(address)) next.add(address);
    setShared(WALL_PINS, [...next]);
  }

  render() {
    const t = theme(), { address, wall, close, overlay } = props(), a = agents().find((x) => x.address === address);
    const doing = a?.status === "blocked" ? shared("relevo.reasons")?.[address] ?? "needs you" : a?.status === "working" ? shared(AGENT_CONTEXT)?.[address]?.doing : null;
    const act = (id, name, tip, go, more = {}) => button(t, `wall-${id}`, [icon(name)], go, { size: "sm", kind: "ghost", tip, ...more });
    return h_flex().id("wall-header").size_full().px(8).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(TEXT.small)
      .child(laneGlyph(t, TURN[a?.status] ?? "old"))
      .child(div().flex_none().max_w(160).truncate().font_semibold().child(a?.space_name || a?.tab_name || address))
      .child(div().flex_1().min_w(0).truncate().text_color(a?.status === "blocked" ? t.blocked : t.muted).child(doing ?? ""))
      // A press the wall doesn't stop drags it.
      .child(h_flex().flex_none().gap(2).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(button(t, "wall-pin", "Pin", (cx) => { this.pin(address); cx.notify(); }, { size: "sm", kind: "ghost", selected: pins().has(address), tip: "Stays first on the wall" }))
        .child(act("swap", "refresh", "Show another agent here", () => this.swap(address, wall)))
        .child(act("go", "enter", "Go to its tab", () => {
          closeOverlay(overlay);
          run("agent.focus", { terminal: address });
        }))
        .when(close, (el) => el.child(act("close", "x", "Close the wall", () => closeOverlay(overlay)))));
  }
}
