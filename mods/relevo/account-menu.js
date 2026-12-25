import { div } from "gpui-kit";
import { h_flex, v_flex, Button } from "gpui-base";
import { props, closeOverlay } from "herdr";
import { theme } from "./lib/readable.js";
import { windowLabel } from "./lib/time.js";
import { ACCOUNTS, accountOf, agentAccounts, chip, isRoutingPaused, loadClaudeQuotas, providerFor, toggleRoutingPause } from "./accounts.js";
import { accountFor } from "./context.js";
import { SKILLS, configuredSkill, launchSkill } from "./skills.js";
import { skillUses, openPrSession } from "./prsession.js";
import { rankSkills, localBranch, reviewSkills } from "./lib/prmenu.js";
import { alertLine, grabFocus, held, spinner } from "./ui.js";
import { openSettings } from "./settings.js";
import { deepSetup } from "./deep-review.js";
import { setupLine } from "./lib/deep-setup.js";
import { openDeepReview } from "./deep-review-dialog.js";
import { taskBag } from "./lib/tasks.js";

// The ▾ beside a PR skill: one chip per account, the recommended and most used skills, and a new
// session on the PR in its own worktree. Skills run on Claude accounts; Codex only takes the session.
export class AccountMenu {
  init(_props, cx) {
    this.closed = false;
    this.quotas = null;
    this.uses = null;
    this.quotaError = false;
    this.historyError = false;
    this.account = props()?.current ?? ACCOUNTS[0]?.key;
    this.at = 0;
    this.h = cx.focus_handle?.() ?? null;
    if (this.h) taskBag(this).track(grabFocus(this.h, cx, () => !this.closed));
    // Optional context must not block another source or turn a failed read
    // into an endless spinner. Never change the person's selected account.
    for (const [field, errorField, load] of [
      ["quotas", "quotaError", loadClaudeQuotas], ["uses", "historyError", skillUses],
    ]) taskBag(this).track(cx.spawn(async (cx) => {
      try {
        const value = await load();
        if (this.closed || taskBag(this).closed) return;
        this[field] = value;
      } catch {
        if (this.closed || taskBag(this).closed) return;
        this[field] = {};
        this[errorField] = true;
      }
      cx.notify();
    }));
  }

  close() { taskBag(this).cancelAll(); this.closed = true; this.h?.release(); }

  menuItems(p) {
    const canSkill = providerFor(this.account).caps.skills;
    const busy = Boolean(this.opening || this.busy);
    const skills = p.reviews ? [] : rankSkills(p.skill, SKILLS, this.uses ?? {}, p.skill === "conflicts" ? ["fix"] : []);
    const commands = p.reviews ? reviewSkills(this.uses) : [];
    return [
      ...skills.map(({ verb }) => ({ id: `menu-skill-${verb}`, enabled: canSkill && !busy, run: (cx) => this.runSkill(verb, cx) })),
      ...commands.map(({ name }) => ({ id: `menu-command-${name}`, enabled: canSkill && !busy && !p.pr.untrusted, run: (cx) => this.runCommand(name, cx) })),
      { id: "menu-session", enabled: !busy && !p.pr.untrusted, run: (cx) => this.session(cx) },
    ];
  }

  key(e, cx) {
    if (this.closed || held(e)) return;
    const p = props();
    if (e.key === "escape") { closeOverlay(p?.overlay); cx.stop_propagation(); return; }
    if (e.key === "tab") {
      if (this.opening || this.busy) return;
      const list = agentAccounts(), idx = list.findIndex((a) => a.key === this.account);
      if (list.length > 1) {
        this.account = list[(idx + 1) % list.length].key;
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    const items = p?.pr ? this.menuItems(p).filter((x) => x.enabled) : [];
    if (!items.length) return;
    if (e.key === "down" || e.key === "up") {
      this.at = ((this.at ?? 0) + (e.key === "down" ? 1 : items.length - 1)) % items.length;
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "enter") {
      items[Math.min(this.at ?? 0, items.length - 1)]?.run(cx);
      cx.stop_propagation();
    }
  }

  // Keep failures in the picker. Closing it does not cancel an already
  // requested session, but a late result must not touch the disposed menu.
  runSkill(verb, cx) {
    if (this.closed || this.opening || this.busy || !providerFor(this.account).caps.skills || !configuredSkill(verb)) return;
    this.opening = verb;
    this.error = null;
    const p = props();
    let started;
    try { started = launchSkill(p.pr, verb, this.account, p.folder); }
    catch (e) {
      this.opening = null;
      this.error = `Could not confirm launch: ${e.message ?? e}. Check for an existing session before trying again.`;
      cx.notify(); return;
    }
    if (!started) return closeOverlay(p.overlay);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const error = await started;
        if (this.closed) return;
        if (!error) return closeOverlay(p.overlay);
        this.error = error;
      } catch (e) {
        if (this.closed) return;
        this.error = `Could not confirm launch: ${e.message ?? e}. Check for an existing session before trying again.`;
      }
      this.opening = null;
      cx.notify();
    });
  }

  // Any review skill from your history, on the PR in a worktree of its branch.
  runCommand(name, cx) {
    if (this.closed || this.opening || this.busy || !providerFor(this.account).caps.skills) return;
    const p = props();
    this.session(cx, { prompt: `/${name} ${p.pr.url}`, tab: `${p.pr.repo.split("/").pop()}#${p.pr.number} · ${name}`, purpose: name });
  }

  session(cx, ask = {}) {
    if (this.closed || this.busy || this.opening) return;
    const p = props(), account = this.account;
    if (p.pr.untrusted) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const error = await openPrSession(p.pr, p.folder, account, ask);
        if (this.closed) return;
        if (!error) return closeOverlay(p.overlay);
        this.error = error;
      } catch (e) {
        if (this.closed) return;
        this.error = `Could not confirm launch: ${e.message ?? e}. Check for an existing session before trying again.`;
      }
      this.busy = false;
      cx.notify();
    });
  }

  render() {
    const t = theme(), p = props();
    if (!p?.pr) return div();
    const base = accountFor(p.pr.repo), acct = accountOf(this.account), provider = providerFor(this.account);
    const canSkill = provider.caps.skills, canPause = provider.caps.accounts, paused = canPause && isRoutingPaused(this.account);
    const q = this.quotas?.[this.account];
    const usage = [q?.h5 ? `5h ${q.h5.pct}%` : null, q?.d7 ? `${windowLabel(q.d7, "7d")} ${q.d7.pct}%` : null].filter(Boolean).join(" · ");
    const pickChip = (a) => {
      const chipPaused = providerFor(a.key).caps.accounts && isRoutingPaused(a.key);
      return Button.new(`menu-acct-${a.key}`).id(`menu-acct-${a.key}`).tab_index(0)
        .accessibility_label(`Use ${a.label}${a.key === base ? ", repository default" : ""}${chipPaused ? ", routing paused" : ""}`).selected(a.key === this.account)
        .disabled(Boolean(this.opening || this.busy)).focus((s) => s.border_2().border_color(t.accent))
        .min_w(28).min_h(28).p(2).rounded(6).cursor_pointer()
        .when(a.key === this.account, (el) => el.bg(t.selected))
        .when(chipPaused && a.key !== this.account, (el) => el.opacity(0.6))
        .hover((s) => s.bg(t.hover))
        .tooltip(`${a.label}${a.key === base ? " · repo default" : ""}${chipPaused ? " · routing paused" : ""}`)
        .on_click((_e, cx) => {
          if (this.opening || this.busy) return;
          cx.stop_propagation();
          this.account = a.key;
          cx.notify();
        })
        .child(chip(div, a));
    };
    const enabledIds = this.menuItems(p).filter((x) => x.enabled).map((x) => x.id);
    const activeId = enabledIds[Math.min(this.at ?? 0, Math.max(0, enabledIds.length - 1))] ?? null;
    const row = (id, label, note, onClick, enabled = true) => Button.new(id).id(id).tab_index(0).tab_stop(enabled).disabled(!enabled)
      .accessibility_label(`${label}${note ? `. ${note}` : ""}`).tooltip(label)
      .focus((s) => s.border_2().border_color(t.accent)).flex().h(32).px(8).gap(8).items_center().rounded(6)
      .text_size(13).text_color(enabled ? t.foreground : t.dim)
      .when(enabled && id === activeId, (el) => el.bg(t.selected))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(note)));
    // For conflicts the full PR fix is the other way to go.
    const skills = p.reviews ? [] : rankSkills(p.skill, SKILLS, this.uses ?? {}, p.skill === "conflicts" ? ["fix"] : []);
    const commands = p.reviews ? reviewSkills(this.uses) : [];
    return v_flex().id("account-menu").w_full().p(4).gap(1).bg(t.popover ?? t.surface).text_color(t.foreground)
      .when(Boolean(this.h), (el) => el.track_focus(this.h))
      .on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().px(8).pt(4).pb(4).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${p.pr.repo.split("/").pop()} #${p.pr.number} with`))
        .children(agentAccounts().map(pickChip)))
      .child(h_flex().px(8).pb(4).gap(8).items_center()
        .child(div().id("menu-usage").flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
          .child(this.quotaError ? `${acct.label} · Usage unavailable` : this.quotas ? `${acct.label}${usage ? ` · ${usage}` : ""}` : spinner(t.dim, 10)))
        .when(canPause, (el) => el.child(Button.new("menu-routing-pause").id("menu-routing-pause").tab_index(0)
          .accessibility_label(paused ? `Resume automatic routing for ${acct.label}` : `Pause automatic routing for ${acct.label}`)
          .tooltip(paused ? `${acct.label} is excluded from automatic quota routing. Click to resume.` : `Temporarily exclude ${acct.label} from automatic quota routing`)
          .focus((s) => s.border_2().border_color(t.accent))
          .flex_none().h(20).px(6).flex().items_center().rounded(5).cursor_pointer().text_size(11)
          .when(paused, (b) => b.bg(t.selected).text_color(t.foreground))
          .when(!paused, (b) => b.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            toggleRoutingPause(this.account);
            cx.notify();
          })
          .child(paused ? "Routing paused" : "Pause routing"))))
      .child(div().h(1).mx(6).my(2).bg(t.border))
      .when(!p.reviews && !configuredSkill(p.skill), (el) => el.child(div().id("menu-skill-unavailable").role("status").px(8).py(4).text_size(11).text_color(t.muted)
        .child("Recommended action is not configured. Choose another listed action or open a session.")))
      .when(this.historyError, (el) => el.child(div().id("menu-history-unavailable").role("status").px(8).py(4).text_size(11).text_color(t.muted)
        .child("Skill history unavailable. Showing configured suggestions.")))
      .children(skills.map(({ verb, uses }) => row(`menu-skill-${verb}`, this.opening === verb ? "Opening…" : SKILLS[verb].name,
        verb === p.skill ? "recommended" : uses ? `used ${uses}×` : "",
        (cx) => this.runSkill(verb, cx), canSkill && !this.opening && !this.busy)))
      .when(Boolean(p.reviews), (el) => el.child(h_flex().id("menu-deep-setup").px(8).py(4).gap(6).items_center().text_size(11)
        .child(div().id("menu-deep-open").flex_1().min_w(0).truncate().text_color(t.muted).cursor_pointer().hover((st) => st.text_color(t.foreground))
          .tooltip("Choose the reviewers and start").on_click((_e, cx) => { cx.stop_propagation(); closeOverlay(p.overlay); openDeepReview(p.pr, p.folder); })
          .child(`Deep review: ${setupLine(deepSetup(), (k) => accountOf(k).label)} ›`))
        .child(div().id("menu-deep-settings").flex_none().text_color(t.accent).cursor_pointer()
          .on_click((_e, cx) => { cx.stop_propagation(); closeOverlay(p.overlay); openSettings(); }).child("Settings"))))
      .children(commands.map(({ name, uses }) => row(`menu-command-${name}`, `/${name}`, `used ${uses}×`, (cx) => this.runCommand(name, cx),
        canSkill && !this.opening && !this.busy && !p.pr.untrusted)))
      .when(Boolean(p.reviews) && this.uses && !commands.length, (el) => el.child(div().px(8).py(4).text_size(11).text_color(t.dim).child("No review skills in your history yet")))
      .when(!canSkill, (el) => el.child(div().px(8).pb(2).text_size(11).text_color(t.dim).child("Skills run on Claude accounts")))
      .child(div().h(1).mx(6).my(2).bg(t.border))
      .child(row("menu-session", this.busy ? "Creating the worktree…" : `New session in a worktree of ${localBranch(p.pr)}`,
        null, (cx) => this.session(cx), !this.busy && !this.opening && !p.pr.untrusted))
      .when(Boolean(p.pr.untrusted), (el) => el.child(div().px(8).pb(4).text_size(11).text_color(t.dim).child("Someone else's fork: check it out yourself")))
      .when(Boolean(this.error), (el) => el.child(alertLine(t, "menu-launch-error", this.error).px(8).pb(4).text_size(11)));
  }
}
