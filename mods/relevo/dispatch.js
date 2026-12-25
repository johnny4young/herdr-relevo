// Fleet Skill Dispatch (⌘⇧D): run a skill or prompt across multiple focus repos in the background.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { agents, exec, home, notify, panes, props, shared, spaces, openOverlay, closeOverlay } from "herdr";
import { theme } from "./lib/readable.js";
import { accountOf, agentAccounts, chip, claudeAccounts, launchArgv, openInFolder } from "./accounts.js";
import { contextOfPath, inFocus } from "./context.js";
import { button, checkbox, grabFocus, icon, keycap } from "./ui.js";
import { DEFAULT_DISPATCH_SKILLS, dispatchPlan, dispatchRepos, rankDispatchSkills, togglePrRepos } from "./lib/dispatch.js";
import { taskBag } from "./lib/tasks.js";

const HISTORY_SKILLS = 'for f; do [ -f "$f" ] && tail -c 1048576 "$f" | LC_ALL=C grep -E \'"display":"/[a-zA-Z]\'; done';

export function openDispatch({ prs = [], clones = {} } = {}) {
  openOverlay({
    mod: "relevo", kind: "dialog", width: 580, height: 520,
    props: { role: "dispatch", prs, clones },
  });
}

export class FleetDispatch {
  init(_props, cx) {
    this.closed = false;
    this.h = cx.focus_handle();
    this.skills = [...DEFAULT_DISPATCH_SKILLS];
    this.skill = this.skills[0];
    this.promptInput = InputState.new({ value: "", placeholder: "Optional extra instructions…" });
    this.promptInput.on("change", (_e, cx) => cx.notify());
    this.promptInput.on("submit", (_e, cx) => this.launch(cx));
    const accounts = agentAccounts();
    this.accountIndex = 0;
    this.accounts = accounts.length ? accounts : [accountOf("personal")];
    this.forceBusy = false;
    this.repos = dispatchRepos({
      spaces: spaces(), panes: panes(), agents: agents(),
      prs: props()?.prs ?? [], clones: props()?.clones ?? {},
      inFocus, contextOfPath,
    });
    this.selected = new Set(this.repos.filter((r) => r.openPrs > 0 && !r.busyAgent).map((r) => r.folder));
    if (!this.selected.size && this.repos.length) {
      const firstFree = this.repos.find((r) => !r.busyAgent) ?? this.repos[0];
      if (!firstFree.busyAgent) this.selected.add(firstFree.folder);
    }
    this.at = 0;
    taskBag(this).track(grabFocus(this.h, cx, () => !this.closed));
    taskBag(this).track(cx.spawn(async (cx) => {
      const files = [...new Set(claudeAccounts().map((a) => `${home()}/${a.claudeDir}/history.jsonl`))];
      if (!files.length) return;
      const r = await exec("sh", ["-c", HISTORY_SKILLS, "sh", ...files]).catch(() => null);
      if (this.closed || taskBag(this).closed || !r?.stdout) return;
      const ranked = rankDispatchSkills(r.stdout);
      if (ranked.length) {
        this.skills = ranked;
        this.skill = ranked[0];
        cx.notify();
      }
    }));
  }

  close() {
    taskBag(this).cancelAll();
    if (this.closed) return;
    this.closed = true;
    this.h?.release();
    this.promptInput?.release();
  }

  account() {
    return this.accounts[this.accountIndex % this.accounts.length] ?? accountOf("personal");
  }

  plan() {
    return dispatchPlan({
      repos: this.repos, selected: this.selected, skill: this.skill,
      extraPrompt: this.promptInput?.value() ?? "", account: this.account().key, forceBusy: this.forceBusy,
    });
  }

  toggle(folder, cx) {
    if (this.selected.has(folder)) this.selected.delete(folder);
    else this.selected.add(folder);
    cx.notify();
  }

  launch(cx) {
    const { prompt, targets, skippedBusy } = this.plan();
    if (!prompt) {
      notify({ title: "Pick a skill or enter instructions first", level: "info", timeout: 2000 });
      return;
    }
    if (!targets.length) {
      notify({
        title: skippedBusy.length ? "Selected repos have busy agents" : "Select at least one repository",
        level: "info", timeout: 2500,
      });
      return;
    }
    const acct = this.account();
    for (const target of targets) {
      openInFolder({
        name: target.name, folder: target.folder, tab: `${target.tab} · ${acct.letter}`,
        argv: launchArgv(acct.key, target.prompt), focus: false,
      });
    }
    closeOverlay(props().overlay);
    notify({
      title: `Dispatched ${this.skill || "task"} to ${targets.length} ${targets.length === 1 ? "repo" : "repos"}`,
      body: `${acct.label}${skippedBusy.length ? ` · skipped ${skippedBusy.length} busy` : ""}`,
      level: "success", timeout: 3000,
    });
    cx?.notify?.();
  }

  key(e, cx) {
    const held = e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt;
    if (e.key === "escape") return closeOverlay(props().overlay);
    if (e.key === "enter" && (e.modifiers?.platform || e.modifiers?.control)) {
      cx.stop_propagation();
      return this.launch(cx);
    }
    if (held) return;
    if (e.key === "tab") {
      this.accountIndex = (this.accountIndex + 1) % this.accounts.length;
    } else if (/^[1-4]$/.test(e.key) && Number(e.key) <= this.skills.length) {
      this.skill = this.skills[Number(e.key) - 1];
    } else if ((e.key === "down" || e.key === "j") && this.repos.length) {
      this.at = (this.at + 1) % this.repos.length;
    } else if ((e.key === "up" || e.key === "k") && this.repos.length) {
      this.at = (this.at + this.repos.length - 1) % this.repos.length;
    } else if ((e.key === "space" || e.key === " ") && this.repos[this.at]) {
      this.toggle(this.repos[this.at].folder, cx);
      cx.stop_propagation();
      return;
    } else if (e.key === "a") {
      this.selected = togglePrRepos(this.repos, this.selected);
    } else if (e.key === "f") {
      this.forceBusy = !this.forceBusy;
    } else if (e.key === "/") {
      this.promptInput.focus();
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  render() {
    const t = theme(), acct = this.account(), plan = this.plan();
    const health = shared("relevo.machine.health")?.local ?? null;
    const healthTone = health?.level === "over" ? t.blocked : t.ansi3;
    const prCount = this.repos.filter((r) => r.openPrs > 0).length;
    return v_flex().id("fleet-dispatch").size_full().p(12).gap(10)
      .bg(t.popover ?? t.surface).text_color(t.foreground).text_size(13)
      .track_focus(this.h).on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().font_semibold().child("Fleet skill dispatch"))
        .child(h_flex().gap(6).items_center()
          .when(Boolean(health?.label), (el) => el.child(div().id("dispatch-health").px(6).h(18).flex().items_center().rounded(4)
            .bg(`${healthTone}26`).text_size(11).font_semibold().text_color(healthTone).child(health.label)))
          .child(h_flex().id("dispatch-account").h(24).px(7).gap(6).items_center().rounded(6).bg(t.raised).cursor_pointer()
            .tooltip("Tab cycles account")
            .on_click((_e, cx) => { this.accountIndex = (this.accountIndex + 1) % this.accounts.length; cx.notify(); })
            .child(chip(div, acct, 15))
            .child(div().text_size(11).text_color(t.foreground).child(acct.label))
            .child(keycap(t, "tab")))))
      .child(h_flex().id("dispatch-skills").gap(6).items_center().flex_wrap()
        .children(this.skills.map((s, i) => h_flex().id(`dispatch-skill-${i}`).h(26).px(8).gap(5).items_center().rounded(6)
          .border_1().border_color(this.skill === s ? t.accent : t.border)
          .when(this.skill === s, (el) => el.bg(t.selected))
          .cursor_pointer().hover((el) => el.bg(t.hover))
          .on_click((_e, cx) => { this.skill = s; cx.notify(); })
          .child(keycap(t, String(i + 1)))
          .child(div().text_size(11).font_medium().text_color(this.skill === s ? t.foreground : t.muted).child(s)))))
      .child(div().id("dispatch-prompt-wrap").h(32).px(10).flex().items_center().rounded(6).border_1()
        .border_color(t.border).bg(t.background)
        .child(Input.new(this.promptInput).id("dispatch-prompt").h_full()))
      .child(h_flex().items_center().justify_between().text_size(11).text_color(t.dim)
        .child(div().child(`REPOSITORIES · ${this.selected.size} selected`))
        .child(h_flex().gap(8).items_center()
          .when(prCount > 0, (el) => el.child(button(t, "dispatch-open-prs", `Open PRs (${prCount})`, (cx) => {
            this.selected = togglePrRepos(this.repos, this.selected);
            cx.notify();
          }, { size: "sm", tip: "Toggle all repos with open PRs (a)" })))
          .when(plan.skippedBusy.length > 0 || this.forceBusy, (el) => el.child(button(t, "dispatch-force-busy",
            this.forceBusy ? "Include busy ✓" : `Skip busy (${plan.skippedBusy.length})`,
            (cx) => { this.forceBusy = !this.forceBusy; cx.notify(); },
            { size: "sm", tip: "Allow launching alongside a busy agent (f)" })))))
      .child(v_flex().id("dispatch-repos").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
        .when(!this.repos.length, (el) => el.child(div().p(8).text_color(t.dim).child("No local repositories in focus")))
        .children(this.repos.map((r, i) => {
          const on = this.selected.has(r.folder), busy = Boolean(r.busyAgent);
          return h_flex().id(`dispatch-repo-${r.name}`).h(32).px(8).gap(8).flex_none().items_center().rounded(6)
            .when(i === this.at, (el) => el.bg(t.selected))
            .cursor_pointer().hover((el) => el.bg(t.hover))
            .on_click((_e, cx) => { this.at = i; this.toggle(r.folder, cx); })
            .child(checkbox(t, on))
            .child(div().flex_1().min_w(0).truncate().font_medium().text_color(busy && !this.forceBusy ? t.muted : t.foreground).child(r.name))
            .when(r.openPrs > 0, (el) => el.child(div().flex_none().px(5).h(17).flex().items_center().rounded(4)
              .bg(t.raised).text_size(11).text_color(t.accent).child(`${r.openPrs} PR${r.openPrs === 1 ? "" : "s"}`)))
            .when(busy, (el) => el.child(div().id(`dispatch-busy-${r.name}`).flex_none().px(5).h(17).flex().items_center().rounded(4)
              .bg(`${t.ansi3}26`).text_size(11).text_color(t.ansi3).child(r.busyAgent.status === "blocked" ? "waiting" : "working")));
        })))
      .child(h_flex().pt(6).border_t(1).border_color(t.border).items_center().justify_between().gap(8)
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .child(keycap(t, "space")).child("toggle")
          .child(keycap(t, "a")).child("open PRs")
          .child(keycap(t, "tab")).child("account")
          .child(keycap(t, "⌘↵")).child("run"))
        .child(button(t, "dispatch-go", [icon("run"), `Dispatch ${plan.targets.length}`], (cx) => this.launch(cx), {
          kind: "solid", disabled: !plan.targets.length, tip: "Launch in background tabs (⌘↵)",
        })));
  }
}
