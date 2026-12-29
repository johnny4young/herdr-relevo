// Dispatch (⌥⌘K): starts an agent with the same skill or prompt in each repository you pick, in background tabs.
import { div } from "gpui-kit";
import { h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { agents, closeOverlay, notify, openOverlay, panes, props, shared, spaces } from "herdr";
import { theme } from "./lib/readable.js";
import { SKILLS } from "./config.js";
import { agentAccounts, chip, launchArgv, openInFolder, providerFor } from "./accounts.js";
import { contextOfPath, inFocus } from "./context.js";
import { CLONE_PRS } from "./inbox.js";
import { skillUses } from "./prsession.js";
import { button, checkbox, dialogTitle, digit, fieldFrame, grabFocus, held, keycap, menuItem, menuList, onSubmitChord, surface, tag } from "./ui.js";
import { dispatchRepos, dispatchSkills, togglePrs } from "./lib/dispatch.js";
import { taskBag } from "./lib/tasks.js";

export function openDispatch() {
  openOverlay({ mod: "relevo", kind: "dialog", width: 580, height: 520, props: { role: "dispatch" } });
}

export class Dispatch {
  init(_props, cx) {
    this.h = cx.focus_handle();
    this.menuScroll = ScrollHandle.new();
    const configured = Object.values(SKILLS).filter(Boolean);
    this.skills = dispatchSkills({}, configured);
    this.skill = null;
    this.words = InputState.new({ value: "", placeholder: "Prompt, or more for the skill" });
    this.words.on("change", (_e, cx) => cx.notify());
    onSubmitChord(this.words, () => this.launch());
    this.accounts = agentAccounts();
    this.account = this.accounts[0];
    // Nothing starts selected: each repository gets an agent, so each is picked.
    this.selected = new Set();
    this.at = 0;
    const bag = taskBag(this);
    bag.track(grabFocus(this.h, cx, () => !bag.closed && !this.typing()));
    bag.track(cx.spawn(async (cx) => {
      const uses = await skillUses().catch(() => null);
      if (!uses || bag.closed) return;
      const next = dispatchSkills(uses, configured);
      // One already picked stays on the list.
      this.skills = this.skill && !next.includes(this.skill) ? [this.skill, ...next].slice(0, next.length) : next;
      cx.notify();
    }));
  }

  close() {
    taskBag(this).cancelAll();
    this.h.release();
    this.words?.blur?.();
    this.words.release();
  }

  // Read live: an agent may start working while this is open.
  repos() {
    return dispatchRepos({ spaces: spaces(), panes: panes(), agents: agents(), prs: shared(CLONE_PRS) ?? {}, shown: (folder) => inFocus(contextOfPath(folder)) });
  }

  typing() {
    return Boolean(this.words.focused?.());
  }

  runsSkills() {
    return providerFor(this.account.key).caps.skills;
  }

  prompt() {
    return [this.runsSkills() ? this.skill : null, this.words.value().trim()].filter(Boolean).join(" ");
  }

  targets(repos = this.repos()) {
    return repos.filter((r) => this.selected.has(r.folder) && !r.busy);
  }

  toggle(r) {
    if (!r || r.busy) return;
    if (!this.selected.delete(r.folder)) this.selected.add(r.folder);
  }

  launch() {
    const targets = this.targets(), prompt = this.prompt();
    // The dialog takes a moment to close, and a second press would start them all again.
    if (this.started || !targets.length || !prompt) return;
    this.started = true;
    const what = prompt.startsWith("/") ? prompt.split(/\s/)[0] : "Prompt", { key, label, letter } = this.account;
    // A CLI would take a prompt that starts with a dash as an option.
    for (const { name, folder } of targets) openInFolder({ name, folder, tab: `${what} · ${letter}`, argv: launchArgv(key, prompt.startsWith("-") ? ` ${prompt}` : prompt), focus: false });
    closeOverlay(props().overlay);
    const skipped = this.selected.size - targets.length;
    notify({ title: `${what} started in ${targets.map((r) => r.name).join(", ")}`, body: skipped ? `${label} · ${skipped} skipped: an agent is working there` : label, level: "success", timeout: 3000 });
  }

  key(e, cx) {
    if (e.key === "escape") {
      cx.stop_propagation();
      return this.typing() ? this.h.focus() : closeOverlay(props().overlay);
    }
    if (e.key === "enter" && e.modifiers?.platform) {
      cx.stop_propagation();
      return e.is_held ? null : this.launch();
    }
    if (this.typing() || held(e)) return;
    const repos = this.repos(), n = repos.length;
    if (e.key === "tab") this.account = this.accounts[(this.accounts.indexOf(this.account) + 1) % this.accounts.length];
    else if (digit(e) && this.runsSkills() && this.skills[digit(e) - 1]) this.pick(this.skills[digit(e) - 1]);
    else if ((e.key === "down" || e.key === "j") && n) this.at = (this.at + 1) % n;
    else if ((e.key === "up" || e.key === "k") && n) this.at = (this.at + n - 1) % n;
    else if (e.key === "space") this.toggle(repos[this.at]);
    else if (e.key === "a") this.selected = togglePrs(repos.filter((r) => !r.busy), this.selected);
    else if (e.key === "/") this.words.focus();
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  pick(skill) {
    this.skill = this.skill === skill ? null : skill;
  }

  repoRow(t, r, i) {
    const label = [checkbox(t, this.selected.has(r.folder) && !r.busy), div().min_w(0).truncate().child(r.name),
      ...(r.note ? [div().min_w(0).truncate().text_color(t.dim).child(r.note)] : []),
      ...(r.prs ? [tag(t, `${r.prs} ${r.prs === 1 ? "PR" : "PRs"}`)] : [])];
    return menuItem(t, `dispatch-repo-${r.folder}`, label, (cx) => { this.at = i; this.toggle(r); cx.notify(); },
      { at: i === this.at, disabled: Boolean(r.busy), note: r.busy ? (r.busy === "blocked" ? "agent waiting" : "agent working") : null, spoken: r.note ?? r.name });
  }

  render() {
    const t = theme(), repos = this.repos(), n = this.targets(repos).length;
    const health = shared("relevo.machine.health")?.local;
    return surface(t, "dispatch").size_full().track_focus(this.h).on_key_down((e, cx) => this.key(e, cx))
      .child(dialogTitle(t, "Dispatch", health?.label))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .children(this.accounts.map((a) => button(t, `dispatch-account-${a.key}`, [chip(div, a, 15), a.label], (cx) => { this.account = a; cx.notify(); }, { size: "sm", selected: a === this.account })))
        .when(this.accounts.length > 1, (el) => el.child(keycap(t, "tab"))))
      .when(this.runsSkills(), (el) => el.child(h_flex().gap(6).flex_wrap()
        .children(this.skills.map((s, i) => button(t, `dispatch-skill-${i}`, [keycap(t, String(i + 1)), s], (cx) => { this.pick(s); cx.notify(); }, { size: "sm", selected: s === this.skill })))))
      .child(fieldFrame(t, Input.new(this.words).id("dispatch-prompt"), { quiet: !this.typing() }))
      .child(menuList(this, "dispatch-repos", repos.map((r, i) => this.repoRow(t, r, i)), this.at, 300).flex_1().min_h(0))
      .when(!repos.length, (el) => el.child(div().text_color(t.dim).child("No spaces on this machine")))
      .child(h_flex().gap(8).items_center()
        .when(repos.some((r) => r.prs), (el) => el.child(button(t, "dispatch-prs", [keycap(t, "a"), "With open PRs"], (cx) => {
          this.selected = togglePrs(repos.filter((r) => !r.busy), this.selected);
          cx.notify();
        }, { kind: "ghost" })))
        .child(div().flex_1())
        .child(button(t, "dispatch-cancel", [keycap(t, "esc"), "Cancel"], () => closeOverlay(props().overlay), { kind: "ghost" }))
        .child(button(t, "dispatch-go", [keycap(t, "⌘↵"), `Start ${n} ${n === 1 ? "agent" : "agents"}`], () => this.launch(), { kind: "solid", disabled: !n || !this.prompt() })));
  }
}
