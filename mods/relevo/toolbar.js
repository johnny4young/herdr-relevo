import { div, svg } from "gpui-kit";
import { h_flex, Button } from "gpui-base";
import { run, layout, shared } from "herdr";
import { theme } from "./lib/readable.js";
import { setSharedIfChanged } from "./shared-state.js";
import { withKey } from "./ui.js";

export const COUNT = "relevo.inbox.count";
export const RUNS_COUNT = "relevo.runs.count";
export const RUNS_FLIGHT = "relevo.runs.flight";
// How many runs there are; 0 hides the Runs tab, and unknown (not read yet, or unreadable) keeps it.
export const RUNS_TOTAL = "relevo.runs.total";
const GOAL_MODE = "relevo.goals.mode";
export const REVIEW_VIEW = "relevo.inbox.view";

// Reviews always opens on Now; Maintenance is somewhere you go, never where you land.
export function landOnReviews() {
  setSharedIfChanged(GOAL_MODE, false);
  setSharedIfChanged(REVIEW_VIEW, "now");
}

const find = (node, id) => {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
};

export function showPanel(child) {
  run("layout.select", { stack: "panel-body", child });
  run("layout.show", { id: "panel" });
}

export class InboxButton {
  init(props) { this.preview = props?.syntheticPreview === true; }

  render() {
    const t = theme();
    if (this.preview) return h_flex().size_full().items_center().justify_center().bg(t.chrome)
      .child(Button.new("preview-queue").id("preview-queue").h(28).px(8).rounded(6).text_size(13)
        .text_color(t.foreground).tab_index(0).accessibility_label("Preview queue")
        .tooltip("Open the isolated preview queue")
        .on_click(() => showPanel("inbox")).child("Preview"));
    const panel = find(layout(), "panel"), body = find(layout(), "panel-body");
    const on = panel && !panel.hidden && body?.active === "inbox";
    const runs = shared(GOAL_MODE) === true, reviewsOn = on && !runs;
    const bar = find(layout(), "panel-bar"), hideBar = body?.active === "inbox";
    // The file controls belong to Files/Changes, not the work queues. This
    // always-mounted navigation also restores them after another panel opens.
    if (bar && Boolean(bar.hidden) !== hideBar) run(hideBar ? "layout.hide" : "layout.show", { id: "panel-bar" });
    const n = shared(COUNT) ?? 0;
    const runsNeed = shared(RUNS_COUNT) ?? 0, runsFlight = shared(RUNS_FLIGHT) ?? 0;
    const showRuns = shared(RUNS_TOTAL) !== 0 || runsNeed > 0 || runsFlight > 0 || (on && runs);
    const wantPx = showRuns ? 184 : 104, btnNode = find(layout(), "inbox-button");
    if (btnNode && btnNode.size?.px !== wantPx && this.resizedPx !== wantPx) {
      this.resizedPx = wantPx;
      run("layout.resize", { id: "inbox-button", px: wantPx });
    }
    // Track last-seen count locally so render() never emits a cascading setShared() across all mods.
    const seen = this.seenCount ?? n;
    if (this.seenCount == null || (reviewsOn ? seen !== n : n < seen)) this.seenCount = n;
    const fresh = !reviewsOn && n > seen;
    const tab = (id, label, isRuns) => {
      const active = on && runs === isRuns;
      return Button.new(id).id(id).h(28).px(8).gap(5).flex().items_center().rounded(6)
        .tab_index(0).accessibility_label(label).text_size(13)
        .text_color(active ? t.foreground : t.muted).when(active, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected)).focus((s) => s.border_2().border_color(t.accent))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .tooltip(isRuns ? withKey("Launch prompts and follow their results", "relevo.panel-runs") : withKey("Review changes and decisions", "relevo.panel-reviews"))
        .on_click(() => { if (isRuns) setSharedIfChanged(GOAL_MODE, true); else landOnReviews(); showPanel("inbox"); })
        .child(label)
        .when(!isRuns && n > 0, (el) => el.child(div().px(5).rounded(8).bg(t.blocked)
          .text_color(t.background).text_size(11).font_semibold()
          .when(fresh, (b) => b.loop("opacity", { from: 0.45, to: 1, period: 1400 }))
          .child(String(n))))
        .when(isRuns && runsNeed > 0, (el) => el.child(div().id("runs-badge").px(5).rounded(8).bg(t.blocked)
          .text_color(t.background).text_size(11).font_semibold().child(String(runsNeed))))
        .when(isRuns && !runsNeed && runsFlight > 0, (el) => el.child(div().id("runs-flight-dot").size(6).rounded_full().bg(t.working)));
    };
    return h_flex().id("inbox-button").size_full().items_center().justify_center()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .gap(3).child(tab("reviews-toggle", "Reviews", false)).when(showRuns, (el) => el.child(tab("runs-toggle", "Runs", true)));
  }
}

// Mirrors the left sidebar's toggle at the window's other edge.
export class PanelToggle {
  render() {
    const t = theme(), panel = find(layout(), "panel"), on = Boolean(panel && !panel.hidden);
    return h_flex().id("panel-toggle-bar").size_full().items_center().justify_center()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().id("panel-toggle").size(26).flex().items_center().justify_center().rounded(6).cursor_pointer()
        .text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
        .tooltip(withKey(on ? "Hide panel" : "Show panel", "layout.toggle:panel"))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => run("layout.toggle", { id: "panel" }))
        .child(svg("mods/relevo/panel.svg").size(15)));
  }
}
