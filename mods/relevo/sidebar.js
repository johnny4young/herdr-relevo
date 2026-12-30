import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run, focused, panes, notify, agents, terminals, shared } from "herdr";
import { theme } from "./lib/readable.js";
import { setSharedIfChanged } from "./shared-state.js";
import { AgentWatch, BackgroundWatch, cacheExpiryAlerts, quotaAlerts } from "./alerts.js";
import { ACCOUNTS, API_QUOTAS, agentAccounts, allAccounts, launchArgv, chip, full, loadClaudeQuotas, mergeApiQuotas, providerFor, routing } from "./accounts.js";
import { FOCUS, focus, publishSetup, contextOfPath } from "./context.js";
import { ago, resetText, resetClock, runsOut, clock, FIVE_HOURS, WEEK, windowLabel } from "./lib/time.js";

const LENGTH = { "5h": FIVE_HOURS, "7d": WEEK };
// The reset, and when the window runs out first at the pace used so far.
const meterTip = (w, label) => {
  const out = runsOut(w, w?.span ?? LENGTH[label]);
  return out ? `${resetText(w)} · at this pace 100% at ${clock(out)}` : resetText(w);
};
import { collectQuotas } from "./quota.js";
import { maybeNotifyQuotaMigration } from "./quota-notice.js";
import { QUOTA_STALE_SECONDS, staleQuotaAge } from "./lib/account-status.js";
import { syncFolders, foldFor } from "./folders.js";
import { CONTEXTS, FALLBACK } from "./config.js";
import { mostMargin } from "./lib/margin.js";
import { bestAlternate, isWaitStrategy } from "./lib/quota-routing.js";
import { ledgerTick } from "./ledger.js";
import { spinner, shortcut, withKey, quotaTone, paced, hoverCard, cardTitle, cardFact, cardKey } from "./ui.js";
import { openSettings } from "./settings.js";
import { AGENT_CONTEXT, UsageScanner, ContextWatch } from "./usage-scan.js";
import { DesktopWatch } from "./desktop.js";
import { ElsewhereWatch } from "./elsewhere.js";
import { AgyWatch } from "./agy-watch.js";
import { AliveWatch } from "./alive.js";
import { MachineWatch } from "./machine-watch.js";
import { ReviveWatch } from "./revive-watch.js";
import { TurnWatch } from "./turns.js";
import { watchFableLimit } from "./fable-limit.js";
import { clearReviewerLabels } from "./reviewer-labels.js";
import { smokeAfterUpdate } from "./smoke-watch.js";
import { updateFromBrew } from "./brew-update.js";
import { taskBag } from "./lib/tasks.js";

// Chip and label; wide enough for an 8-letter account name.
const NAME_W = 92;

export class Sidebar {
  init(_props, cx) {
    this.quota = {};
    if (_props?.syntheticPreview === true) {
      this.syntheticPreview = true;
      this.width = 268;
      this.loaded = true;
      return;
    }
    publishSetup(allAccounts());
    this.width = 268;
    // The snapshots on disk answer at once; the usage endpoints follow.
    const bag = taskBag(this);
    this.load(cx);
    this.collect(cx);
    bag.track(cx.timer.every(30000, (cx) => this.load(cx)));
    // Quotas feed alerts, so they still come every 15 minutes while the window can't be seen.
    bag.track(cx.timer.every(300000, paced((cx) => this.collect(cx), 3)));
    bag.track(cx.spawn(async () => {
      await syncFolders();
    }));
    this.watch = new BackgroundWatch();
    this.agentWatch = new AgentWatch();
    this.turns = new TurnWatch();
    this.contexts = new ContextWatch();
    bag.track(cx.timer.every(3000, (cx) => {
      const agentsList = agents(), termsList = terminals(), panesList = panes();
      const labels = new Map(termsList.map((k) => [k.address, k.labels ?? {}]));
      const snap = { agentsList, termsList, panesList, labels };
      this.watch.tick(snap);
      if (this.agentWatch.tick(snap)) quotaAlerts(this.quota);
      this.turns.agents(agentsList, labels);
      watchFableLimit(termsList, this.quota);
      bag.track(cx.spawn(async () => {
        await clearReviewerLabels(agentsList, termsList);
      }));
      bag.track(cx.spawn(async () => {
        await cacheExpiryAlerts(shared(AGENT_CONTEXT), agentsList, panesList);
      }));
      bag.track(cx.spawn(async () => {
        await ledgerTick(snap);
      }));
      bag.track(cx.spawn(async () => {
        await this.elsewhere?.checkDirty();
      }));
      if (this.revive?.needsCodexLabelCheck?.(termsList, agentsList)) {
        bag.track(cx.spawn(async () => {
          await this.revive.tick();
        }));
      }
    }));
    bag.track(cx.timer.every(600000, paced((cx) => bag.track(cx.spawn(async () => {
      await syncFolders();
    })))));
    this.desktop = new DesktopWatch(this.turns);
    this.elsewhere = new ElsewhereWatch();
    this.agy = new AgyWatch();
    // Elsewhere leaves out what Desktop lists, so Desktop is read first.
    const readDesktop = (cx) => bag.track(cx.spawn(async () => {
      await this.desktop.tick();
      await this.elsewhere.tick();
      await this.agy.tick();
    }));
    readDesktop(cx);
    bag.track(cx.timer.every(30000, paced(readDesktop, 2)));
    bag.track(cx.spawn(async () => { await this.elsewhere.pollBg(); }));
    bag.track(cx.timer.every(30000, paced((cx) => bag.track(cx.spawn(async () => { await this.elsewhere.pollBg(); })), 4)));
    // A machine back on the network is logged in again as soon as its key allows, window in front or not.
    this.machineWatch = new MachineWatch();
    bag.track(cx.spawn(async () => { await this.machineWatch.tickHealth(); }));
    bag.track(cx.timer.every(20000, (cx) => bag.track(cx.spawn(async () => { await this.machineWatch.tick(); }))));
    bag.track(cx.timer.every(45000, paced((cx) => bag.track(cx.spawn(async () => { await this.machineWatch.tickHealth(); })))));
    this.revive = new ReviveWatch();
    bag.track(cx.spawn(async () => { await this.revive.tick(); }));
    bag.track(cx.timer.every(30000, paced((cx) => bag.track(cx.spawn(async () => { await this.revive.tick(); })))));
    this.alive = new AliveWatch();
    const readAlive = (cx) => bag.track(cx.spawn(async () => { await this.alive.tick(); }));
    readAlive(cx);
    bag.track(cx.timer.every(30000, paced(readAlive, 2)));
    this.readTokens(cx);
    bag.track(cx.timer.every(300000, paced((cx) => this.readTokens(cx))));
    // After the window settles, so mods still loading don't count as errors.
    bag.track(cx.timer.after(3000, (cx) => bag.track(cx.spawn(async () => { await maybeNotifyQuotaMigration(); }))));
    bag.track(cx.timer.after(60000, (cx) => bag.track(cx.spawn(async () => { await smokeAfterUpdate(); }))));
    const update = (cx) => bag.replace("brew-update", cx.spawn(async () => { await updateFromBrew(); }));
    bag.track(cx.timer.after(10000, update));
    bag.track(cx.timer.every(60000, update));
    bag.track(cx.timer.every(20000, (cx) => bag.track(cx.spawn(async () => {
      await this.contexts.tick();
    }))));
  }

  close() {
    taskBag(this).cancelAll();
  }

  readTokens(cx) {
    this.tokens ??= new UsageScanner();
    taskBag(this).track(cx.spawn(async () => {
      await this.tokens.scan();
    }));
  }

  // The usage endpoints; the statusline also writes a snapshot while a session runs.
  collect(cx) {
    if (this.collecting && Date.now() - this.collectStarted < 120000) return;
    this.collecting = true;
    this.collectStarted = Date.now();
    taskBag(this).track(cx.spawn(async (cx) => {
      try {
        const api = await collectQuotas();
        if (taskBag(this).closed) return;
        setSharedIfChanged(API_QUOTAS, mergeApiQuotas(shared(API_QUOTAS), api));
        Object.assign(this.quota, await loadClaudeQuotas());
        if (taskBag(this).closed) return;
        quotaAlerts(this.quota);
        cx.notify();
      } finally {
        this.collecting = false;
      }
    }));
  }

  load(cx) {
    taskBag(this).track(cx.spawn(async (cx) => {
      const before = JSON.stringify(this.quota);
      Object.assign(this.quota, await loadClaudeQuotas());
      if (taskBag(this).closed) return;
      if (this.loaded && JSON.stringify(this.quota) === before) return;
      this.loaded = true;
      cx.notify();
    }));
  }

  launch(key) {
    if (this.syntheticPreview) return;
    const f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    if (key === "best") key = this.best(pane?.cwd ?? f?.cwd);
    const argv = launchArgv(key);
    run("tab.new", { folder: pane?.cwd ?? f?.cwd ?? undefined, argv });
  }

  // The Claude account with the most room left (or expiring soonest); under wait-for-reset, the folder's own. Skips paused accounts.
  best(folder, opts = {}) {
    const own = CONTEXTS.find((c) => c.key === contextOfPath(folder))?.account;
    const all = [...new Set([own, ...FALLBACK, ...ACCOUNTS.map((a) => a.key)])].filter((k) => ACCOUNTS.some((a) => a.key === k));
    const { strategy, disabled: paused } = routing(opts), active = all.filter((k) => !paused.has(k));
    if (isWaitStrategy(strategy) && ACCOUNTS.some((a) => a.key === own) && !paused.has(own) && !this.quota?.[own]?.blocked) {
      const q = this.quota?.[own];
      const used = [q?.h5 && `5h ${q.h5.pct}%`, q?.d7 && `${windowLabel(q.d7, "7d")} ${q.d7.pct}%`].filter(Boolean).join(" · ");
      notify({
        title: `Starting ${ACCOUNTS.find((a) => a.key === own).label}`,
        body: used ? `Wait for reset · ${used}` : "Wait for reset",
        level: "info", timeout: 2500,
      });
      return own;
    }
    const pool = active.some((k) => !full(this.quota?.[k])) ? active : all;
    // One with room, then one with no reading, then the least full.
    const pick = bestAlternate(null, pool, this.quota, { strategy }) ?? mostMargin(pool, this.quota);
    const q = this.quota?.[pick.key];
    const used = [q?.h5 && `5h ${q.h5.pct}%`, q?.d7 && `${windowLabel(q.d7, "7d")} ${q.d7.pct}%`, staleQuotaAge(q)].filter(Boolean).join(" · ");
    const margin = pick.margin ?? pick.room ?? null;
    const ownLabel = ACCOUNTS.find((a) => a.key === own)?.label ?? own;
    const body = margin === null
      ? (pick.key === own
        ? "No quota data yet: the folder's account"
        : `No quota data yet · ${paused.has(own) ? `${ownLabel} paused` : "fallback account"}`)
      : pick.reason
        ? `${pick.reason} · ${used}`
        : `${strategy === "expiring-first" ? "Expiring first" : "Most room left"} · ${used}`;
    notify({
      title: `Starting ${ACCOUNTS.find((a) => a.key === pick.key).label}`,
      body,
      level: "info", timeout: 2500,
    });
    return pick.key;
  }

  meter(t, id, label, w, barWidth, stale, hovered) {
    const level = !w || stale ? t.dim : quotaTone(t, w.pct);
    const ahead = !stale && w?.pace != null && w.pct > w.pace * 100 + 5;
    return v_flex().id(id).w(barWidth).flex_none().gap(3).tooltip(meterTip(w, label))
      .child(h_flex().justify_between().text_size(11).text_color(ahead ? t.ansi3 : t.muted)
        .child(hovered && resetClock(w) ? `↻ ${resetClock(w)}` : ahead ? `${label} ▲` : label)
        .when(!(hovered && resetClock(w)), (el) => el.child(w ? `${w.pct}%` : "—")))
      .child(div().relative().w(barWidth).h(4).rounded(2).bg(t.raised)
        .when(Boolean(w?.pct), (el) => el.child(
          div().absolute().left(0).top(0).h(4).rounded(2).bg(level)
            .w(Math.max(2, barWidth * Math.min(w.pct, 100) / 100))))
        .when(w?.pace != null, (el) => el.child(
          div().absolute().top(-2).h(8).w(1.5).bg(t.foreground).opacity(0.5)
            .left(Math.round(barWidth * w.pace)))));
  }

  // The card beside an account: each window with its reset and pace, how fresh the reading is, and the key that starts it.
  accountCard(t, p, q) {
    const blockReason = q?.blocked?.reason;
    const windows = (w, name = null) => [["5h", w?.h5], [windowLabel(w?.d7, "7d"), w?.d7]].filter(([, x]) => x)
      .map(([label, x]) => cardFact(t, name ? `${name} ${label}` : label, `${x.pct}% · ${meterTip(x, label)}`));
    const app = providerFor(p.key).short, key = shortcut(`relevo.launch-${p.key}`);
    const updatedText = !q ? "No data yet" : Number.isFinite(q.updated) ? `Updated ${ago(q.updated)}` : "Read time unknown";
    return [
      cardTitle(p.label, chip(div, p)),
      blockReason && div().text_color(t.blocked).child(blockReason),
      !blockReason && q?.notice && div().text_color(t.ansi3).child(q.notice),
      ...(q?.groups?.length > 1 ? q.groups.flatMap((g) => windows(g, g.label)) : windows(q)),
      div().text_color(t.dim).child(updatedText),
      key && cardKey(t, `Start ${app} here`, key),
    ];
  }

  // One row per account, or per quota group of an account whose models draw on separate quotas; only the first has the chip.
  rows(t, p, q, barWidth) {
    if (!(q?.groups?.length > 1)) return [this.row(t, p, q, barWidth)];
    return q.groups.map((g, i) => this.row(t, p, { ...q, h5: g.h5, d7: g.d7 }, barWidth, { id: `${p.key}-${i}`, label: g.label, group: g.name, first: i === 0 }));
  }

  row(t, p, q, barWidth, { id = p.key, label = p.label, group = null, first = true } = {}) {
    const hasUpdated = Number.isFinite(q?.updated);
    const age = hasUpdated ? Date.now() / 1000 - q.updated : Infinity, stale = age > QUOTA_STALE_SECONDS;
    const blockReason = q?.blocked?.reason;
    const note = !q
      ? "No data yet"
      : `${blockReason ? `${blockReason} · ` : ""}${!hasUpdated ? "Last updated unknown; no newer reading since"
        : stale ? `Last updated ${ago(q.updated)}; no newer reading since` : `Updated ${ago(q.updated)}`}`;
    const hovered = this.hovered === id, app = providerFor(p.key).short;
    return h_flex().id(`account-${id}`).h(30).px(8).gap(8).items_center().rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
      .on_click(() => this.launch(p.key))
      .on_hover((on, cx) => {
        this.hovered = on ? id : this.hovered === id ? null : this.hovered;
        cx.notify();
      })
      .child(div().id(`account-name-${id}`).w(NAME_W).flex_none().flex().items_center().gap(8)
        .tooltip(withKey(this.syntheticPreview ? "Isolated profile: accounts and launchers disconnected" : `${group ? `${p.label} · ${group}. ` : ""}${note}. Click to start ${app} here.`, `relevo.launch-${p.key}`))
        .child(first ? chip(div, p) : div().size(17).flex_none())
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(stale ? t.muted : t.foreground)
          .child(label)))
      .when(!this.loaded && !q, (el) => el.child(h_flex().flex_1().justify_center().child(spinner(t.dim, 10))))
      .when((this.loaded || Boolean(q)) && Boolean(blockReason), (el) => el
        .child(div().id(`account-blocked-${id}`).flex_1().min_w(0).truncate().text_size(11).text_color(t.blocked).tooltip(blockReason).child(blockReason)))
      .when((this.loaded || Boolean(q)) && !blockReason, (el) => el
        .child(this.meter(t, `meter-5h-${id}`, "5h", q?.h5, barWidth, stale, hovered))
        .child(this.meter(t, `meter-7d-${id}`, windowLabel(q?.d7, "7d"), q?.d7, barWidth, stale, hovered)));
  }

  // Hides the other context in the Inbox, folds its space folder and mutes its alerts.
  focusPicker(t) {
    if (this.syntheticPreview) return div().text_size(11).text_color(t.ansi3).child("PREVIEW");
    const now = focus();
    return h_flex().id("focus").h(18).p(1).gap(1).rounded(4).bg(t.raised).text_size(11)
      .tooltip(withKey("Which context the Inbox and alerts show", "relevo.focus-next"))
      .children([["all", "All"], ...CONTEXTS.map((c) => [c.key, c.label])].map(([key, label]) =>
        div().id(`focus-${key}`).h_full().px(5).flex().items_center().rounded(4).cursor_pointer()
          .text_color(now === key ? t.foreground : t.dim).when(now === key, (el) => el.bg(t.selected))
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            setSharedIfChanged(FOCUS, key);
            cx.spawn(async () => {
              await foldFor(key);
            });
          })
          .child(label)));
  }

  // The folded sidebar: chips with one bar for the fuller window, details in a card beside them.
  rail(t) {
    const cell = (p) => {
      const q = this.quota[p.key], w = [q?.h5, q?.d7].filter(Boolean).sort((a, b) => b.pct - a.pct)[0];
      const blockReason = q?.blocked?.reason;
      const stale = !Number.isFinite(q?.updated) || Date.now() / 1000 - q.updated > QUOTA_STALE_SECONDS;
      const level = blockReason ? t.blocked : !w || stale ? t.dim : quotaTone(t, w.pct);
      const windows = (w) => [w?.h5 ? `5h ${w.h5.pct}%` : null, w?.d7 ? `${windowLabel(w.d7, "7d")} ${w.d7.pct}%` : null].filter(Boolean).join(" · ");
      const usage = blockReason ?? ((q?.groups?.length > 1 ? q.groups.map((g) => `${g.label} ${windows(g)}`).join(" · ") : windows(q)) || "no data");
      const chipCell = v_flex().id(`account-${p.key}`).w_full().py(3).gap(3).items_center().rounded(6)
        .cursor_pointer().hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
        .accessibility_label(`${p.label}, ${usage}`)
        .on_click(() => this.launch(p.key))
        .child(chip(div, p, 20))
        .child(div().relative().w(20).h(3).rounded(2).bg(t.raised)
          .when(Boolean(blockReason) || Boolean(w?.pct), (el) => el.child(
            div().absolute().left(0).top(0).h(3).rounded(2).bg(level)
              .w(blockReason ? 20 : Math.max(2, 20 * Math.min(w.pct, 100) / 100)))));
      return hoverCard(t, `account-card-${p.key}`, chipCell, this.accountCard(t, p, q));
    };
    return v_flex().id("relevo-accounts").size_full().px(6).pt(4).gap(2).bg(t.chrome).text_color(t.foreground)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) > 1) {
          this.width = size.width;
          cx.notify();
        }
      })
      .children(agentAccounts().map(cell));
  }

  cycleFocus(cx) {
    const keys = ["all", ...CONTEXTS.map((c) => c.key)], next = keys[(keys.indexOf(focus()) + 1) % keys.length];
    setSharedIfChanged(FOCUS, next);
    cx.spawn(async () => { await foldFor(next); });
  }

  refreshElsewhere(cx) {
    if (!this.elsewhere) return;
    taskBag(this).track(cx.spawn(async () => { await this.elsewhere.tickBg({ manual: true }); }));
    taskBag(this).track(cx.spawn(async () => { await this.elsewhere.tick(); }));
  }

  render() {
    const t = theme();
    if (this.width < 160) return this.rail(t);
    const barWidth = Math.max(40, Math.floor((this.width - 16 - 16 - NAME_W - 16) / 2));
    return v_flex().id("relevo-accounts").size_full().px(8).pt(4).pb(8).gap(1).bg(t.chrome).text_color(t.foreground)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) > 1) {
          this.width = size.width;
          cx.notify();
        }
      })
      .child(h_flex().h(22).pl(8).items_center().justify_between().text_size(11).text_color(t.dim)
        .child(h_flex().gap(4).items_center()
          .child("ACCOUNTS")
          .child(div().id("relevo-settings").size(16).flex().items_center().justify_center().rounded(4).cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
            .tooltip(withKey("Settings", "relevo.settings"))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (!this.syntheticPreview) openSettings();
            })
            .child(svg("mods/relevo/settings.svg").size(11))))
        .child(this.focusPicker(t)))
      .children(agentAccounts().flatMap((p) => this.rows(t, p, this.quota[p.key], barWidth)));
  }
}
