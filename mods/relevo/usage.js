import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run, openOverlay, closeOverlay, props, shared } from "herdr";
import { theme } from "./lib/readable.js";
import { setSharedIfChanged } from "./shared-state.js";
import { agentAccounts } from "./accounts.js";
import { ago, monthDay, weekday } from "./lib/time.js";
import { RANGES, compact, summarize } from "./lib/usage.js";
import { USAGE, USAGE_OPEN, readReport } from "./usage-scan.js";
import { TURNS } from "./turns.js";
import { button, dialogHeader, digit, ease, emptyState, grabFocus, held, MOTION, overlayHeight, skeleton, skeletonRows, spinner, surface, titleText, withKey, icon } from "./ui.js";
import { taskBag } from "./lib/tasks.js";

const NEW_TIP = "New context: tokens cached for the first time. Rereading the cache costs far less, so this and output are what grow a session's cost";
const QUOTA_TIP = "Tokens are not quota: Anthropic doesn't publish how a subscription weighs them";
// "2026-12-23" as "Dec 23", or "Wed, Dec 23" where there is room.
const dayLabel = (key, long = false) => {
  const [y, m, d] = key.split("-").map(Number), date = new Date(y, m - 1, d);
  return long ? `${weekday(date)}, ${monthDay(date)}` : monthDay(date);
};
// Which days the bottom axis names: both ends and up to three between, about evenly apart.
const dayTicks = (n, most = 5) => {
  const count = Math.min(n, most);
  return count < 2 ? [0] : Array.from({ length: count }, (_, i) => Math.round(i * (n - 1) / (count - 1)));
};
// A card holds three lines, its padding and its border.
const PLOT_H = 72, AXIS_W = 38, CARD_H = 84;
const shareLabel = (ratio) => (ratio > 0 && ratio < 0.005 ? "<1%" : `${Math.round(ratio * 100)}%`);

export function openUsage() {
  openOverlay({ mod: "relevo", kind: "dialog", width: 880, height: overlayHeight(620, 0.85), props: { role: "usage" } });
}

const segment = (t, id, options, on, pick) => h_flex().id(id).flex_none().h(22).p(1).gap(1).rounded(6).bg(t.raised).text_size(11)
  .children(options.map(([key, label]) => div().id(`${id}-${key ?? "all"}`).h_full().px(7).flex().items_center().rounded(4).cursor_pointer()
    .text_color(on === key ? t.foreground : t.muted).when(on === key, (el) => el.bg(t.selected))
    .on_click((_e, cx) => pick(key, cx))
    .child(label)));

const title = (t, label, tip = null) => div().id(`usage-h-${label}`).pb(4).text_size(11).text_color(t.dim)
  .when(Boolean(tip), (el) => el.tooltip(tip)).child(label);

// The sidebar's copy reads the transcripts; this one shows its report and asks it to read again.
export class UsageDialog {
  init(_props, cx) {
    this.range = "7d";
    this.account = null;
    setSharedIfChanged(USAGE_OPEN, true);
    this.h = cx.focus_handle?.();
    if (this.h) taskBag(this).track(grabFocus(this.h, cx, () => !this.gone));
    this.load(cx);
    run("relevo.usage-scan");
  }

  close() {
    taskBag(this).cancelAll();
    this.gone = true;
    setSharedIfChanged(USAGE_OPEN, false);
    this.h?.release();
  }

  key(e, cx) {
    if (held(e)) return;
    if (e.key === "escape") {
      const overlay = props()?.overlay;
      if (overlay) closeOverlay(overlay);
      cx.stop_propagation();
      return;
    }
    if (e.key === "r") {
      run("relevo.usage-scan");
      cx.stop_propagation();
      return;
    }
    const n = digit(e);
    if (n && n <= RANGES.length) {
      this.range = RANGES[n - 1][0];
      cx.stop_propagation();
      cx.notify();
    }
  }

  load(cx) {
    this.loadedAt = shared(USAGE)?.updated ?? null;
    taskBag(this).replace("load", cx.spawn(async (cx) => {
      this.report = await readReport();
      if (taskBag(this).closed) return;
      this.loaded = true;
      cx.notify();
    }));
  }

  // The report cut to a range and an account, kept while neither changes: hovering the chart redraws without adding it up again.
  summary(days) {
    if (!this.report) return null;
    const m = this.memo;
    if (m?.report === this.report && m.days === days && m.account === this.account && m.day === new Date().getDate()) return m.summary;
    this.memo = { report: this.report, days, account: this.account, day: new Date().getDate(), summary: summarize(this.report, days, this.account) };
    return this.memo.summary;
  }

  surface(t, s) {
    const cachePct = s.cacheHit != null ? `${Math.round(s.cacheHit * 100)}% cache` : null;
    const detail = [s.write > 0 ? `${compact(s.write)} new` : null, cachePct].filter(Boolean).join(" · ");
    const tip = [
      `${s.label}: ${Math.round(s.share * 100)}% of the output`,
      cachePct ? `${cachePct} hit (${compact(s.read)} read)` : null,
    ].filter(Boolean).join(" · ");
    return v_flex().id(`usage-${s.key}`).flex_1().min_w(0).h(CARD_H).p(10).gap(2).rounded(8).bg(t.background).border_1().border_color(t.border)
      .tooltip(tip)
      .child(h_flex().justify_between().text_size(11).text_color(t.muted)
        .child(s.label).child(shareLabel(s.share)))
      .child(div().text_size(13).font_semibold().child(`${compact(s.output)} output`))
      .when(Boolean(detail), (el) => el.child(div().text_size(11).text_color(t.muted).truncate().child(detail)));
  }

  // One hue for one measure, on a scale read at the left and days named below. The day under the pointer is
  // read out over the chart at once, where the peak is said otherwise. Codex reports no new context, so alone it has no scale.
  chart(t, days) {
    if (!days?.length) return null;
    const top = Math.max(1, ...days.map((d) => d.write)), peak = days.find((d) => d.write === top), named = new Set(dayTicks(days.length));
    const at = days.find((d) => d.key === this.hoverDay) ?? null;
    const says = (d) => `${dayLabel(d.key, true)} · ${compact(d.write)} new context · ${compact(d.output)} output`;
    const rule = (y) => div().absolute().left(0).top(y).w_full().h(1).bg(t.border).opacity(y === PLOT_H - 1 ? 1 : 0.45);
    const scale = (words) => div().h(12).flex().items_center().justify_end().child(words);
    return v_flex().flex_none()
      .child(h_flex().justify_between().child(title(t, "NEW CONTEXT PER DAY", NEW_TIP))
        .child(div().id("usage-readout").role("status").pb(4).text_size(11).text_color(at ? t.foreground : t.dim)
          .child(at ? says(at) : peak ? `peak ${compact(top)} · ${dayLabel(peak.key)}` : "none in this range")))
      .child(h_flex().items_start()
        .child(v_flex().id("usage-scale").w(AXIS_W).h(PLOT_H + 12).pr(6).flex_none().justify_between().text_size(11).text_color(t.dim)
          .child(scale(peak ? compact(top) : "")).child(scale(peak ? compact(Math.round(top / 2)) : "")).child(scale("0")))
        .child(v_flex().flex_1().min_w(0).pt(6)
          .child(div().id("usage-plot").relative().h(PLOT_H)
            .when(Boolean(peak), (el) => el.child(rule(0)).child(rule(Math.round(PLOT_H / 2)))).child(rule(PLOT_H - 1))
            .child(h_flex().id("usage-days").absolute().left(0).top(0).w_full().h(PLOT_H).gap(2).items_end()
              .children(days.map((d) => div().id(`day-${d.key}`).flex_1().min_w(0).h_full().flex().flex_col().justify_end().rounded(2)
                .accessibility_label(says(d))
                .when(at === d, (el) => el.bg(t.hover))
                .on_hover((on, cx) => {
                  // The next bar can report its enter before this one reports its leave.
                  if (!on && this.hoverDay !== d.key) return;
                  this.hoverDay = on ? d.key : null;
                  cx.notify();
                })
                .child(div().id(`bar-${d.key}`).w_full().rounded(2).bg(d.write ? t.accent : t.raised).h(Math.max(2, Math.round(PLOT_H * d.write / top)))
                  .transition("height", ease(MOTION.slow)))))))
          .child(h_flex().id("usage-day-axis").pt(3).gap(2).text_size(11).text_color(t.dim)
            .children(days.map((d, i) => h_flex().flex_1().min_w(0).justify_center().whitespace_nowrap()
              .when(named.has(i), (el) => el.child(div().flex_none().child(dayLabel(d.key)))))))));
  }

  // The dialog's shape while the first report is read: its cards, its chart and its rows as bars.
  reading(t) {
    const heights = [22, 40, 30, 58, 36, 48, 26, 62, 44, 34, 52, 28, 46, 38];
    const card = (i) => v_flex().id(`usage-loading-card-${i}`).flex_1().min_w(0).h(CARD_H).p(10).gap(8).rounded(8).bg(t.background).border_1().border_color(t.border)
      .child(skeleton(t, 60)).child(skeleton(t, 90, { h: 10 })).child(skeleton(t, 70, { tone: t.hover }));
    return v_flex().id("usage-loading").role("status").accessibility_label("Reading transcripts").flex_1().min_h(0).p(16).gap(14)
      .child(h_flex().gap(8).children([0, 1, 2, 3].map(card)))
      .child(h_flex().h(PLOT_H + 6).pl(AXIS_W).gap(2).items_end().children(heights.map((h) => div().flex_1().min_w(0).child(skeleton(t, "100%", { h, tone: t.hover })))))
      .child(h_flex().gap(20).items_start()
        .child(v_flex().flex_1().min_w(0).children(skeletonRows(t, "usage-loading-project", [[110, 260], [90, 200], [130, 150], [100, 90]], { h: 24 }).map((el) => el.px(0))))
        .child(v_flex().w(320).flex_none().children(skeletonRows(t, "usage-loading-kind", [[150, 50], [120, 50], [170, 50]], { h: 22 }).map((el) => el.px(0)))));
  }

  projects(t, list) {
    const top = Math.max(1, ...list.map((p) => p.write)), all = list.reduce((sum, p) => sum + p.write, 0);
    return v_flex().flex_1().min_w(0)
      .child(h_flex().gap(8).text_size(11).text_color(t.dim)
        .child(div().id("usage-h-project").flex_1().pb(4).child("BY PROJECT"))
        .child(div().id("usage-h-new").w(44).text_right().tooltip(NEW_TIP).child("New"))
        .child(div().w(44).text_right().child("Output")))
      .children(list.slice(0, 14).map((p) => h_flex().id(`pj-${p.key}`).h(24).flex_none().gap(8).items_center()
        .tooltip(`${p.key} · ${compact(p.write)} new context${all ? ` (${shareLabel(p.write / all)})` : ""} · ${compact(p.output)} output`)
        .child(div().w(110).flex_none().truncate().text_size(13).child(p.key))
        .child(div().flex_1().min_w(0).h(4).rounded(2).bg(t.raised)
          .child(div().h(4).rounded(2).bg(t.accent).w(`${Math.max(1, Math.round(100 * p.write / top))}%`)))
        .child(div().w(44).flex_none().text_right().text_size(11).child(compact(p.write)))
        .child(div().w(44).flex_none().text_right().text_size(11).text_color(t.muted).child(compact(p.output)))));
  }

  // Today's heaviest turns, Herdr's and Desktop's, with what their subagents took.
  turns(t) {
    const today = new Date().setHours(0, 0, 0, 0) / 1000;
    const list = (shared(TURNS) ?? []).filter((r) => r.at >= today).sort((a, b) => b.write + b.output - a.write - a.output).slice(0, 5);
    if (!list.length) return null;
    return v_flex().pt(8)
      .child(title(t, "HEAVIEST TURNS TODAY", "New context and output of one turn, from when the agent started working until it stopped"))
      .children(list.map((r, i) => v_flex().id(`turn-${i}`).py(3).flex_none()
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).child(r.where))
          .child(div().flex_none().text_size(11).child(compact(r.write + r.output))))
        .child(div().truncate().text_size(11).text_color(t.dim)
          .child([r.surface === "desktop" ? "Claude Desktop" : "Terminal", r.subs ? `${r.subs} subagents · ${compact(r.subWrite + r.subOutput)}` : null,
            `${Math.max(1, Math.round(r.took / 60))}m`].filter(Boolean).join(" · ")))));
  }

  kinds(t, s) {
    const share = (n) => (s.total.write ? shareLabel(n / s.total.write) : "");
    return v_flex()
      .child(title(t, "WHAT FILLED IT", NEW_TIP))
      .children(s.kinds.map((k) => h_flex().id(`kind-${k.key}`).h(22).flex_none().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(k.sub ? t.muted : t.foreground).child(k.sub && k.key !== "Other subagents" ? `Subagent · ${k.key}` : k.key))
        .child(div().flex_none().text_size(11).child(compact(k.write)))
        .child(div().w(30).flex_none().text_right().text_size(11).text_color(t.muted).child(share(k.write)))))
      .when(s.paused.count > 0, (el) => el.child(h_flex().id("usage-paused").mt(4).h(22).flex_none().gap(8).items_center()
        .tooltip("Conversations cached again after more than an hour without activity. These tokens are already counted above.")
        .child(div().flex_1().min_w(0).truncate().text_size(13).child(`After a pause · ${s.paused.count} times`))
        .child(div().flex_none().text_size(11).child(compact(s.paused.write)))
        .child(div().w(30).flex_none().text_right().text_size(11).text_color(t.muted).child(share(s.paused.write)))));
  }

  sessions(t, list) {
    const named = { desktop: "Claude Desktop", terminal: "Terminal", codex: "Codex", agy: "Antigravity" };
    return v_flex()
      .child(title(t, "BIGGEST SESSIONS", "Whole sessions that were active in this range"))
      .children(list.map((x) => v_flex().id(`ss-${x.id}`).py(3).flex_none()
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).child(x.title || x.project))
          .child(div().flex_none().text_size(11).child(compact(x.write))))
        .child(div().truncate().text_size(11).text_color(t.dim).child(`${x.project} · ${named[x.surface] ?? x.surface}`))));
  }

  render(cx) {
    const usage = shared(USAGE) ?? {};
    if (usage.updated && usage.updated !== this.loadedAt) this.load(cx);
    const reading = usage.total && usage.done < usage.total;
    const t = theme(), days = RANGES.find(([key]) => key === this.range)[2];
    const s = this.summary(days);
    const active = agentAccounts().map((a) => [a.key, a.label]);
    if (!active.some(([k]) => k === "agy") && this.report?.rows?.some((r) => r.account === "agy")) active.push(["agy", "Antigravity"]);
    const accounts = [[null, "All"], ...active];
    const empty = s && !s.total.output && !s.total.write;
    const header = dialogHeader(t)
      .child(titleText("Tokens & Usage").id("usage-title").flex_none().tooltip(QUOTA_TIP))
      .child(segment(t, "usage-range", RANGES, this.range, (key, cx) => {
        this.range = key;
        cx.notify();
      }))
      .child(segment(t, "usage-account", accounts, this.account, (key, cx) => {
        this.account = key;
        cx.notify();
      }))
      .child(div().flex_1())
      .when(Boolean(reading), (el) => el.child(h_flex().gap(5).items_center().text_size(11).text_color(t.dim)
        .child(spinner(t.dim, 11)).child(`Reading ${Math.round(100 * usage.done / usage.total)}%`)))
      .when(!reading && Boolean(this.report), (el) => el.child(div().text_size(11).text_color(t.dim).child(ago(this.report.updated))))
      .when(Boolean(usage.error), (el) => el.child(div().id("usage-error").text_size(11).text_color(t.blocked).tooltip(usage.error).child("Not saved")))
      .child(button(t, "usage-refresh", [icon("refresh")], () => run("relevo.usage-scan"), { tip: withKey("Read again", "relevo.usage"), disabled: Boolean(reading) }));
    const none = (words) => emptyState(t, "usage-empty", words, { mark: icon("tokens", t.dim, 14) });
    const body = !s
      ? (reading || !this.loaded ? this.reading(t) : none("No tokens yet (Claude, Codex, Antigravity)"))
      : empty
        ? (reading ? this.reading(t) : none("No tokens in this range"))
        : v_flex().id("usage-body").flex_1().min_h(0).overflow_y_scrollbar().p(16).gap(14)
          .child(h_flex().gap(8).children(s.surfaces.map((x) => this.surface(t, x))))
          .when(days > 1, (el) => el.child(this.chart(t, s.days)))
          .child(h_flex().gap(20).items_start()
            .child(v_flex().flex_1().min_w(0).child(this.projects(t, s.projects)).when(Boolean(this.turns(t)), (el) => el.child(this.turns(t))))
            .child(v_flex().w(320).flex_none().gap(14)
              .child(this.kinds(t, s))
              .when(s.sessions.length > 0, (el) => el.child(this.sessions(t, s.sessions)))));
    return surface(t, "relevo-usage", "page").size_full()
      .when(Boolean(this.h), (el) => el.track_focus(this.h))
      .on_key_down((e, cx) => this.key(e, cx))
      .child(header).child(body);
  }
}
