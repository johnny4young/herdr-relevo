import { div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import { closeOverlay, focused, openOverlay, panes, props, run } from 'herdr';
import { theme } from './lib/readable.js';
import { Sidebar } from './sidebar.js';
import { ACCOUNTS, CODEX, CODEX_ACCOUNTS, agentAccounts, canPauseAccount, chip, isRoutingPaused, quotaError, routing, toggleRoutingPause } from './accounts.js';
import { accountFor } from './context.js';
import { clearFableLimit } from './fable-limit.js';
import { fableLimit, shouldPreferWait } from './lib/quota-routing.js';
import { openSettings } from './settings.js';
import { openUsage } from './usage.js';
import { openWeek } from './week.js';
import { handoffAgent, handoffFrom, stoppedFableAgent, waitTargets } from './handoff.js';
import { band, button, digit, grabFocus, hairline, held, icon, keycap, meTint, overlayHeight, paced, quotaTone, surface, withKey } from './ui.js';
import { clock, duration, resetClock, resetText, windowLabel } from './lib/time.js';
import { HANDOFF_AT, QUOTA_WARN, accountNote, quotaRingDots, quotaStatusText, quotaSummary, readAge } from './lib/account-status.js';
import { limitResetAt } from './lib/limit-wait.js';
import { taskBag } from './lib/tasks.js';

const BAND = 108;
// Group initial inside an 18px ring, not prose text.
const RING_LETTER = 8;
// Rough widths of a status item's parts, to pick the fullest look in which every account fits the block.
const PART = { pad: 8, gap: 5, chip: 14, ring: 18, pct: 30, blocked: 50, reset: 100, age: 36, char: 7, name: 80, between: 3 };

export function openAccountStatus() {
  openOverlay({ mod: 'relevo', kind: 'popup', width: 440, props: { role: 'account-status', detail: true } });
}

export class AccountStatus extends Sidebar {
  init(_props, cx) {
    this.detail = _props?.detail === true;
    if (!this.detail) {
      super.init(_props, cx);
      // Status bar width comes from its own on_size_change, not Sidebar's 240px default.
      this.width = undefined;
      // A stale item shows its reading's age, which keeps changing while the reading doesn't.
      if (!this.syntheticPreview) taskBag(this).track(cx.timer.every(60000, paced((cx) => cx.notify())));
      return;
    }
    this.quota = {};
    this.h = cx.focus_handle();
    taskBag(this).track(grabFocus(this.h, cx, () => !this.gone));
    this.load(cx);
    // Redrawn even when nothing changed, so the age of the reading keeps counting.
    taskBag(this).track(cx.timer.every(30000, (cx) => {
      if (this.gone) return;
      this.load(cx);
      cx.notify();
    }));
  }

  close() {
    super.close();
    this.gone = true;
    this.h?.release();
  }

  accounts() {
    return agentAccounts();
  }

  focusedAccount() {
    const focus = focused();
    const pane = focus?.pane ? panes().find((item) => item.pane === focus.pane) : null;
    return ACCOUNTS.find((item) => item.key === accountFor(pane?.cwd ?? focus?.cwd)) ?? ACCOUNTS[0] ?? CODEX_ACCOUNTS[0] ?? CODEX;
  }

  summary(account) {
    return quotaSummary(this.quota?.[account.key]);
  }

  // An account whose models draw on separate quotas (Antigravity: Gemini, Claude/GPT) has a reading for each.
  groups(account) {
    const quota = this.quota?.[account.key];
    return quota?.groups?.length > 1 ? quota.groups.map((g) => ({ g, s: quotaSummary({ updated: quota.updated, h5: g.h5, d7: g.d7 }) })) : null;
  }

  // What one item takes in a look: `narrow` is chips and rings, `hideName` drops the repo name first, `roomy` adds reset time.
  itemWidth(account, { current, narrow, roomy, hideName = false }) {
    const quota = this.quota?.[account.key], s = this.summary(account), rings = this.groups(account)?.length ?? 1;
    const parts = [PART.chip, ...Array(rings).fill(PART.ring),
      !narrow && !hideName && account.key === current.key ? Math.min(PART.name, account.label.length * PART.char) : 0,
      !narrow && s.warn ? (s.blocked ? PART.blocked : PART.pct) : 0,
      roomy && s.warn && !s.blocked && resetClock(s.window) ? PART.reset : 0,
      !narrow && s.stale && Number.isFinite(quota?.updated) ? PART.age : 0].filter(Boolean);
    return PART.pad + parts.reduce((sum, w) => sum + w, 0) + PART.gap * (parts.length - 1);
  }

  // The fullest look in which every account fits the block's width.
  look(width, current) {
    const list = this.accounts();
    const fits = (look) => list.reduce((sum, account) => sum + this.itemWidth(account, look) + PART.between, 0) <= width;
    return [
      { narrow: false, roomy: true, hideName: false },
      { narrow: false, roomy: false, hideName: false },
      { narrow: false, roomy: false, hideName: true },
    ].map((look) => ({ current, ...look })).find(fits) ?? { current, narrow: true, roomy: false, hideName: true };
  }

  freshnessText(account, quota, s) {
    if (!s.known) return `${account.label} · usage unavailable`;
    return `${account.label} · ${quotaStatusText(quota, s.freshness)}${s.stale ? ` · ${readAge(quota.updated)}` : ''}`;
  }

  level(t, s) {
    if (s.blocked) return t.blocked;
    if (!s.window) return t.dim;
    return s.stale && !s.warn ? t.dim : quotaTone(t, s.pct);
  }

  ring(t, s, id, badge = null) {
    const color = this.level(t, s);
    const marker = s.blocked ? '!' : !s.window ? '?' : null;
    return div().id(id).relative().size(18).flex_none()
      .children(quotaRingDots(s.blocked ? 100 : s.pct).map((dot) => div().id(`${id}-dot-${dot.index}`).absolute().left(dot.x).top(dot.y).size(2).rounded(1)
        .bg(dot.active ? color : t.raised)))
      .when(Boolean(marker), (el) => el.child(div().id(`${id}-marker`).absolute().left(0).top(0).size(18).flex().items_center().justify_center()
        .text_size(11).when(Boolean(s.blocked), (m) => m.font_semibold()).text_color(s.blocked ? color : t.dim).child(marker)))
      .when(!marker && Boolean(badge), (el) => el.child(div().id(`${id}-badge`).absolute().left(0).top(0).size(18).flex().items_center().justify_center()
        .text_size(RING_LETTER).font_semibold().text_color(s.warn ? color : t.dim).child(badge)));
  }

  // One account in the status bar. Every state it draws is also said in its label.
  statusItem(t, account, { current, narrow, roomy, hideName = false }) {
    const quota = this.quota?.[account.key], s = this.summary(account), { known, stale, warn, pct } = s, groups = this.groups(account);
    const isFocused = account.key === current.key, reset = resetClock(s.window), color = this.level(t, s);
    const blockReason = s.blocked?.reason;
    // `detail` already carries the reset and the age of the reading, so the states only name themselves.
    const detail = groups
      ? `${account.label} · ${groups.map(({ g, s: gs }) => `${g.label} ${gs.known ? quotaStatusText({ updated: quota.updated, h5: g.h5, d7: g.d7 }, gs.freshness) : 'usage unavailable'}`).join(' · ')}`
      : this.freshnessText(account, quota, s);
    const says = [
      isFocused ? 'Focused repository' : null,
      !known ? 'Usage unknown' : null,
      stale ? 'Stale reading' : null,
      blockReason ? `Blocked: ${blockReason}` : warn ? 'Nearly full' : null,
      !blockReason && s.notice ? s.notice : null,
      known && !stale && !warn && Number.isFinite(pct) && pct >= 50 ? 'Over half used' : null,
    ].filter(Boolean);
    const id = `account-status-${account.key}`;
    return button(t, id,
      [chip(div, account, 14),
        isFocused && !narrow && !hideName ? div().id(`${id}-name`).max_w(80).min_w(0).truncate().text_size(11).text_color(t.foreground).child(account.label) : null,
        ...(groups ? groups.map(({ g, s: gs }, i) => this.ring(t, gs, `account-status-ring-${account.key}-${i}`, g.label?.[0] ?? null)) : [this.ring(t, s, `account-status-ring-${account.key}`)]),
        warn && !narrow ? div().id(`${id}-pct`).text_size(11).font_semibold().text_color(color).child(blockReason ? 'blocked' : `${Math.round(pct)}%`) : null,
        warn && roomy && !blockReason && reset ? div().id(`${id}-reset`).flex_none().text_size(11).text_color(color).child(`resets ${reset}`) : null,
        stale && !narrow && Number.isFinite(quota.updated)
          ? div().id(`${id}-age`).flex_none().text_size(11).text_color(t.dim).child(duration(Date.now() / 1000 - quota.updated)) : null].filter(Boolean),
      () => openAccountStatus(), { kind: 'ghost', tip: detail, accessibleLabel: `${[detail, ...says].join('. ')}. Open account usage` })
      .h(22).px(4).gap(5).rounded(6).when(warn, (el) => el.bg(meTint(t))).hover((st) => st.bg(t.hover)).active((st) => st.bg(t.selected));
  }

  statusLeaf(t) {
    // Show compact Usage and Settings buttons in the bar when there is room; tight widths reach them via the popup.
    const showTools = !Number.isFinite(this.width) || this.width >= 340;
    const state = this.look(Math.max(0, (this.width ?? Infinity) - (showTools ? 54 : 0)), this.focusedAccount());
    // The status row's line runs on under the accounts, as over the workspace status beside them.
    return h_flex().id('account-status').w_full().h_full().px(3).gap(3).items_center().justify_end().bg(t.chrome).border_t(1).border_color(t.border)
      .on_size_change((size, cx) => {
        if (size.width === this.width) return;
        this.width = size.width;
        cx.notify();
      })
      .children(this.accounts().map((account) => this.statusItem(t, account, state)))
      .when(showTools, (el) => el
        .child(button(t, 'account-status-bar-usage', [icon('tokens', t.muted, 12)], () => openUsage(),
          { kind: 'ghost', size: 'sm', tip: withKey('Tokens & Usage', 'relevo.usage'), accessibleLabel: 'Open Tokens & Usage' }).h(22).px(4))
        .child(button(t, 'account-status-bar-settings', [icon('gear', t.muted, 12)], () => openSettings(),
          { kind: 'ghost', size: 'sm', tip: 'Relevo settings', accessibleLabel: 'Open Relevo settings' }).h(22).px(4)));
  }

  dismiss() {
    this.gone = true;
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  // Start a session, wait for the reset, or move the agent of an account about to stop, or out of Fable, to another one.
  action(account, s = this.summary(account), opts = {}) {
    const now = opts.now ?? Date.now() / 1000, resetsAt = limitResetAt(this.quota?.[account.key], now);
    if (s.pct >= HANDOFF_AT && shouldPreferWait({ strategy: routing(opts).strategy, resetsAt, now }) && waitTargets(account.key).length) {
      return {
        label: 'Wait', tip: `Wait for ${account.label}'s quota to reset${resetsAt ? ` (resets ${clock(resetsAt, now)})` : ''}`,
        run: () => { run(`relevo.wait-from-${account.key}`); this.dismiss(); },
      };
    }
    const agent = ((s.blocked || s.pct >= HANDOFF_AT) && handoffAgent(account.key)) || (this.fable(account) && stoppedFableAgent(account.key));
    if (agent) {
      return {
        label: 'Continue with…', tip: `Continue ${account.label}'s agent with another account`,
        run: () => { this.dismiss(); handoffFrom(account.key, agent); },
      };
    }
    return { label: 'Start here', tip: `Start ${account.label} in the focused repository`, run: () => { this.launch(account.key); this.dismiss(); } };
  }

  key(e, cx) {
    if (held(e)) return;
    if (e.key === 'escape') { this.dismiss(); cx.stop_propagation(); return; }
    const account = this.accounts()[digit(e) - 1];
    if (e.key === 'r') this.load(cx);
    else if (e.key === 'u') { this.dismiss(); openUsage(); }
    else if (e.key === 't') { this.dismiss(); openWeek(); }
    else if (e.key === 's') { this.dismiss(); openSettings(); }
    else if (account) this.action(account).run(cx);
    else return;
    cx.stop_propagation();
  }

  usageWindow(t, account, name, w, s, group = null) {
    const label = `${group ? `${group.label} ` : ''}${name === 'h5' ? '5h' : windowLabel(w, 'Weekly')}`, known = Number.isFinite(w?.pct);
    const hot = known && w.pct >= QUOTA_WARN, reset = resetClock(w), faded = s.stale && !hot;
    const value = known ? `${Math.round(w.pct)}%${reset ? ` · resets ${reset}` : ''}` : 'no data';
    const id = `account-status-${account.key}-${group ? `${group.i}-` : ''}${name}`;
    return h_flex().id(id).h(18).gap(8).items_center()
      .tooltip(known ? `${group ? `${group.name} · ` : ''}${label} window · ${s.stale ? 'stale reading' : 'current reading'} · ${resetText(w)}` : `${label} window unavailable`)
      .child(div().w(group ? 102 : 48).flex_none().truncate().text_size(11).text_color(t.muted).child(label))
      .when(known, (el) => el.child(band(t, BAND, w.pct, w.pace, { tone: faded ? t.dim : quotaTone(t, w.pct), id: `${id}-band` })))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(11)
        .text_color(hot ? quotaTone(t, w.pct) : faded || !known ? t.dim : t.muted).when(hot, (el) => el.font_semibold()).child(value));
  }

  fable(account) {
    return fableLimit(routing().limits, account.key, 'fable');
  }

  fableRow(t, account, limit) {
    return h_flex().id(`account-status-${account.key}-fable`).h(18).gap(8).items_center()
      .child(div().w(48).flex_none().text_size(11).text_color(t.muted).child('Fable'))
      .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.blocked).child(`exhausted · ~resets ${resetClock(limit)}`))
      .child(button(t, `acct-clear-fable-${account.key}`, 'Clear', (cx) => { clearFableLimit(account.key); cx.notify(); },
        { size: 'sm', kind: 'ghost', tip: `Use ${account.label} for Fable again` }).h(18).px(5));
  }

  section(t, account, index, current) {
    const quota = this.quota?.[account.key], s = this.summary(account);
    const note = accountNote(quota, { focused: account.key === current.key, summary: s }), action = this.action(account, s);
    // A block outlives the reads that fail after it, and what fails them can be the thing to fix.
    const readError = s.blocked ? quotaError(account.key) : null;
    const canPause = canPauseAccount(account.key), paused = canPause && isRoutingPaused(account.key);
    return v_flex().id(`account-status-card-${account.key}`).w_full().px(8).py(6).gap(3).rounded(6).when(s.warn, (el) => el.bg(meTint(t)))
      .child(h_flex().h(26).items_center().gap(7)
        .child(chip(div, account, 16))
        .child(div().flex_none().max_w(120).truncate().font_medium().text_size(13).child(account.label))
        .child(div().id(`acct-note-${account.key}`).flex_1().min_w(0).truncate().text_size(11)
          .text_color(note?.kind === 'blocked' || note?.kind === 'full-soon' ? t.blocked : note?.kind === 'notice' ? t.ansi3 : note?.kind === 'stale' ? t.dim : t.muted).child(note?.text ?? ''))
        .when(canPause, (el) => el.child(button(t, `acct-pause-${account.key}`, paused ? 'Paused' : 'Pause',
          (cx) => { toggleRoutingPause(account.key); cx.notify(); }, {
            size: 'sm', kind: paused ? 'outline' : 'ghost',
            tip: paused ? `${account.label} is excluded from automatic quota routing. Click to resume.` : `Temporarily exclude ${account.label} from automatic quota routing`,
            accessibleLabel: paused ? `Resume automatic routing for ${account.label}` : `Pause automatic routing for ${account.label}`,
          }).when(paused, (b) => b.bg(t.selected))))
        .child(button(t, `acct-action-${account.key}`, [index < 9 ? keycap(t, String(index + 1)) : null, action.label].filter(Boolean),
          (cx) => action.run(cx), { size: 'sm', tip: action.tip })))
      .when(!s.known, (el) => el.child(div().id(`account-status-${account.key}-unknown`).h(18).text_size(13).text_color(t.dim)
        .child(`Usage unavailable · ${quotaError(account.key) ?? 'no reading yet'}`)))
      .when(Boolean(readError), (el) => el.child(div().id(`account-status-${account.key}-error`).h(18).truncate().text_size(13).text_color(t.dim)
        .child(`Last read failed · ${readError}`)))
      .when(s.known && !this.groups(account) && Boolean(s.window), (el) => el
        .child(this.usageWindow(t, account, 'h5', quota?.h5, s))
        .child(this.usageWindow(t, account, 'd7', quota?.d7, s)))
      .when(s.known && Boolean(this.groups(account)), (el) => el.children(this.groups(account).flatMap(({ g, s: gs }, i) => [
        this.usageWindow(t, account, 'h5', g.h5, gs, { ...g, i }),
        this.usageWindow(t, account, 'd7', g.d7, gs, { ...g, i }),
      ])))
      .children([this.fable(account)].filter(Boolean).map((limit) => this.fableRow(t, account, limit)));
  }

  detailView(t) {
    const current = this.focusedAccount(), list = this.accounts();
    const read = Math.max(...list.map((account) => this.quota?.[account.key]?.updated).filter(Number.isFinite));
    return surface(t, 'account-status-detail', 'palette').h(overlayHeight(500, 0.85)).overflow_hidden()
      .when(Boolean(this.h), (el) => el.track_focus(this.h))
      .on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_none().font_semibold().text_size(13).child('Account usage'))
        .child(div().id('account-status-read').flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(Number.isFinite(read) ? readAge(read) : ''))
        .child(h_flex().flex_none().gap(4)
          .child(button(t, 'account-status-usage', 'Usage', () => { this.dismiss(); openUsage(); }, { kind: 'ghost', size: 'sm', tip: withKey('Tokens & Usage', 'relevo.usage') }))
          .child(button(t, 'account-status-week', 'Time', () => { this.dismiss(); openWeek(); }, { kind: 'ghost', size: 'sm', tip: 'Agent time this week' }))
          .child(button(t, 'account-status-settings', 'Settings', () => { this.dismiss(); openSettings(); }, { kind: 'ghost', size: 'sm', tip: 'Configure accounts and repository contexts' }))
          .child(button(t, 'account-status-refresh', [keycap(t, 'R'), 'Refresh'], (cx) => this.load(cx), { size: 'sm', tip: 'Read the latest available quota snapshot' }))))
      .child(h_flex().items_center().gap(8).px(2)
        .child(div().flex_none().text_size(11).text_color(t.dim).child('Focus'))
        .child(this.focusPicker(t)))
      .child(v_flex().id('account-status-details-scroll').flex_1().min_h(0).overflow_y_scrollbar().gap(3)
        .children(list.flatMap((account, index) => [
          index ? hairline(t, 0) : null,
          this.section(t, account, index, current),
        ]).filter(Boolean)));
  }

  render() {
    const t = theme();
    return this.detail ? this.detailView(t) : this.statusLeaf(t);
  }
}
