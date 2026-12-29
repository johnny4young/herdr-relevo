import { div } from "gpui-kit";
import { h_flex, v_flex, Input } from "gpui-base";
import { home, readTextFile, notify } from "herdr";
import { copyToClipboard } from "./lib/platform.js";
import { SNOOZE_PRESETS, isSnoozed, nextWake, pruneSnoozed, snoozeLabel, snoozeUntil } from "./lib/snooze.js";
import { runtimeCommand } from "./runtime-cli.js";
import { button, foldBody, foldRow, icon, menuItem, menuList } from "./ui.js";
import { taskBag } from "./lib/tasks.js";

const SNOOZE_FILE = ".local/state/relevo/snoozed.json";

// Snooze persistence + contextual Action Panel (⌘K / ⋯). Mixed into Inbox.
export class ActionViews {
  loadSnoozed(cx) {
    const editGen = this.snoozeEditGen ?? 0;
    taskBag(this).replace("snoozed", cx.spawn(async (cx) => {
      try {
        await (this.snoozeWrite ?? Promise.resolve());
        if (taskBag(this).closed || (this.snoozeEditGen ?? 0) !== editGen) return;
        const raw = await readTextFile(`${home()}/${SNOOZE_FILE}`);
        if (taskBag(this).closed || (this.snoozeEditGen ?? 0) !== editGen) return;
        const next = raw ? pruneSnoozed(JSON.parse(raw)) : this.snoozedLoaded ? {} : null;
        if (!next) return;
        if (this.snoozedLoaded && JSON.stringify(next) === JSON.stringify(this.snoozed)) return;
        this.snoozedLoaded = true;
        this.snoozed = next;
        this.publish();
        this.wakeSnoozes(cx);
        cx.notify();
      } catch {
        this.snoozed = this.snoozed ?? {};
      }
    }));
  }

  saveSnoozed(delta) {
    if (!delta?.set && !delta?.del) return;
    this.snoozed = pruneSnoozed(this.snoozed);
    const editGen = this.snoozeEditGen ?? 0;
    const payload = {
      action: "snooze-update",
      homeDir: home(),
      ...(delta.set ? { set: { id: delta.set[0], entry: delta.set[1] } } : {}),
      ...(delta.del ? { del: delta.del } : {}),
    };
    const write = async () => {
      const r = await runtimeCommand(payload).catch(() => null);
      if (r?.code !== 0 || !r.stdout) {
        let detail = r?.stderr?.trim().split("\n")[0];
        try { detail = JSON.parse(r.stdout).error ?? detail; } catch { /* stderr says it */ }
        notify({ title: "Could not save snooze", ...(detail ? { body: detail } : {}), level: "warning" });
        return;
      }
      try {
        const parsed = JSON.parse(r.stdout);
        if (parsed?.snoozed && typeof parsed.snoozed === "object" && !Array.isArray(parsed.snoozed)
          && (this.snoozeEditGen ?? 0) === editGen) {
          const merged = pruneSnoozed(parsed.snoozed);
          if (JSON.stringify(merged) !== JSON.stringify(this.snoozed)) {
            this.snoozed = merged;
            this.publish?.();
          }
        }
      } catch { /* keep optimistic in-memory snapshot */ }
    };
    this.snoozeWrite = (this.snoozeWrite ?? Promise.resolve()).then(write, write);
  }

  // A row comes back when its snooze runs out, not at the next PR scan; a newer call drops the older timer.
  wakeSnoozes(cx) {
    const gen = this.snoozeGen = (this.snoozeGen ?? 0) + 1, wait = nextWake(this.snoozed);
    if (wait === null) return taskBag(this).replace("snooze", null);
    taskBag(this).replace("snooze", cx.timer.after(Math.ceil(Math.min(wait, 86400) * 1000) + 500, (cx) => {
      if (gen !== this.snoozeGen || taskBag(this).closed) return;
      this.publish();
      cx.notify();
      this.wakeSnoozes(cx);
    }));
  }

  isRowSnoozed(id, meta = {}) {
    const entry = this.snoozed?.[id];
    return isSnoozed(entry, meta);
  }

  snoozeRow(id, presetKey, meta, cx) {
    this.snoozeEditGen = (this.snoozeEditGen ?? 0) + 1;
    const entry = snoozeUntil(presetKey, meta);
    this.snoozed = { ...(this.snoozed ?? {}), [id]: entry };
    this.saveSnoozed({ set: [id, entry] });
    this.lastMark = (c) => this.unsnoozeRow(id, c);
    this.advanceFrom = this.sel;
    this.closeActionMenu(cx);
    this.publish();
    this.wakeSnoozes(cx);
    cx.notify();
  }

  unsnoozeRow(id, cx) {
    if (!this.snoozed?.[id]) return;
    this.snoozeEditGen = (this.snoozeEditGen ?? 0) + 1;
    const next = { ...this.snoozed };
    delete next[id];
    this.snoozed = next;
    this.saveSnoozed({ del: id });
    this.publish();
    this.wakeSnoozes(cx);
    cx.notify();
  }

  snoozeItems(entry) {
    if (!entry?.snooze) return [];
    const { id, ci, updatedAt, label } = entry.snooze;
    return SNOOZE_PRESETS
      .filter((p) => !p.untilCi || (ci && ci !== "SUCCESS"))
      .map((p) => ({
        id: `snooze-${p.key}-${id}`,
        label: `Snooze · ${p.label}`,
        section: "Snooze",
        run: (cx) => this.snoozeRow(id, p.key, { since: updatedAt, label }, cx),
      }));
  }

  actionMenuItems(entry, mode = "actions") {
    if (!entry) return [];
    if (mode === "snooze") return this.snoozeItems(entry);
    const raw = (mode === "more" && entry.moreActions ? entry.moreActions() : entry.allActions?.() ?? []).filter(Boolean);
    const items = raw.map((a, i) => ({
      id: a.id ?? `act-${i}`,
      label: typeof a.label === "string" ? a.label : a.text ?? a.tip ?? a.id ?? "Action",
      key: a.key ?? null,
      kind: a.kind ?? null,
      tip: a.tip ?? null,
      disabled: Boolean(a.disabled),
      keepOpen: Boolean(a.keepOpen),
      el: a.el ?? null,
      run: a.run ?? null,
      section: "Actions",
    }));
    if (entry.copyUrl) {
      items.push({
        id: `copy-url-${entry.id}`,
        label: "Copy PR URL",
        section: "Actions",
        run: (cx) => {
          const url = entry.copyUrl;
          this.closeActionMenu(cx);
          copyToClipboard(url, cx).then((r) => {
            if (r?.code === 0) notify({ title: "Copied PR URL", body: url, level: "info", timeout: 1500 });
            else notify({ title: "Could not copy PR URL", body: r?.stderr?.trim() || "Clipboard command failed", level: "error" });
          }, () => {
            notify({ title: "Could not copy PR URL", body: "Clipboard command failed", level: "error" });
          });
        },
      });
    }
    return mode === "more" ? items : [...items, ...this.snoozeItems(entry)];
  }

  openActionMenu(entry, cx, { mode = "actions" } = {}) {
    if (!entry) return;
    const items = this.actionMenuItems(entry, mode);
    if (!items.length) return;
    this.actionMenu = { entry, mode };
    this.menuShown = null;
    this.actionAt = 0;
    this.actionQuery?.set_value("");
    // Snooze mode draws no filter field, so the list keeps the keys.
    if (mode !== "snooze") this.actionQuery?.focus();
    else this.h?.focus();
    cx.notify();
  }

  closeActionMenu(cx) {
    if (!this.actionMenu) return;
    this.actionMenu = null;
    this.actionAt = 0;
    this.actionQuery?.set_value("");
    this.actionQuery?.blur?.();
    this.h?.focus();
    cx.notify();
  }

  filteredActionMenu() {
    if (!this.actionMenu) return [];
    const items = this.actionMenuItems(this.actionMenu.entry, this.actionMenu.mode);
    const q = (this.actionQuery?.value() ?? "").trim().toLowerCase();
    if (!q) return items;
    const terms = q.split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      const hay = `${item.label} ${item.section ?? ""} ${item.tip ?? ""} ${item.key ?? ""}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }

  runActionMenu(cx, item = null) {
    const list = this.filteredActionMenu();
    const chosen = item ?? list[this.actionAt ?? 0];
    if (!chosen || chosen.disabled) return;
    if (chosen.keepOpen) {
      if (chosen.run) chosen.run(cx);
      cx.notify();
      return;
    }
    this.actionMenu = null;
    this.actionAt = 0;
    this.actionQuery?.set_value("");
    this.h?.focus();
    if (chosen.run) chosen.run(cx);
    cx.notify();
  }

  actionMenuKey(e, cx) {
    if (!this.actionMenu) return false;
    const list = this.filteredActionMenu(), n = list.length;
    if (e.key === "escape") {
      this.closeActionMenu(cx);
      cx.stop_propagation();
      return true;
    }
    if ((e.key === "down" || e.key === "up") && n) {
      this.actionAt = ((this.actionAt ?? 0) + (e.key === "down" ? 1 : n - 1)) % n;
      cx.stop_propagation();
      cx.notify();
      return true;
    }
    if (e.key === "enter" && n) {
      if (!e.is_held) this.runActionMenu(cx);
      cx.stop_propagation();
      return true;
    }
    return false;
  }

  renderActionMenu(t) {
    if (!this.actionMenu) return null;
    const list = this.filteredActionMenu();
    const at = Math.min(this.actionAt ?? 0, Math.max(0, list.length - 1));
    const heading = this.actionMenu.mode === "snooze" ? "Snooze until…"
      : this.actionMenu.mode === "more" ? `More actions · ${this.actionMenu.entry.title ?? ""}`
        : `Actions · ${this.actionMenu.entry.title ?? ""}`;
    return v_flex().id("inbox-action-menu").flex_none().mx(8).my(4).p(8).gap(6).rounded(8)
      .bg(t.popover ?? t.background).border_1().border_color(t.accent)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.muted).child(heading))
        .child(button(t, "action-menu-close", [icon("x")], (cx) => this.closeActionMenu(cx), { kind: "ghost", size: "sm", tip: "Close · Esc" })))
      .when(this.actionMenu.mode !== "snooze", (el) => el.child(h_flex().id("action-menu-filter").h(28).px(8).gap(6)
        .items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(icon("search", t.dim)).child(div().flex_1().min_w(0).child(Input.new(this.actionQuery).h_full()))))
      .when(!list.length, (el) => el.child(div().p(6).text_size(11).text_color(t.dim).child("No matching actions")))
      .child(menuList(this, "action-menu-list", list.map((item, i) => {
        if (item.el && !item.run) {
          return h_flex().id(`am-wrap-${item.id}`).px(4).py(2).rounded(6).items_center()
            .when(i === at, (el) => el.bg(t.selected))
            .child(typeof item.el === "function" ? item.el() : item.el);
        }
        return menuItem(t, item.id, typeof item.label === "string" ? item.label : [item.label].flat(), (cx) => this.runActionMenu(cx, item), {
          keys: item.key ?? null, danger: item.kind === "danger", disabled: item.disabled, selected: i === at, tip: item.tip, spoken: item.accessibleLabel ?? null,
        });
      }), at, 280).gap(2));
  }

  snoozedNav() {
    if (!this.expanded?.["maintenance-snoozed"]) return [];
    return Object.entries(pruneSnoozed(this.snoozed)).filter(([id]) => !this.wokenSnoozes?.has(id)).map(([id]) => ({
      id: `snoozed-row-${id}`, section: "done",
      go: (cx) => this.unsnoozeRow(id, cx),
      keys: () => ({ u: (cx) => this.unsnoozeRow(id, cx) }),
    }));
  }

  snoozedGroup(t) {
    const entries = Object.entries(pruneSnoozed(this.snoozed)).filter(([id]) => !this.wokenSnoozes?.has(id));
    if (!entries.length) return [];
    const now = Date.now() / 1000;
    return [
      foldRow(this, t, "maintenance-snoozed", "maintenance-snoozed", `${entries.length} snoozed`, { gap: true }),
      foldBody(this, "maintenance-snoozed", () => entries.map(([id, entry]) => h_flex().id(`snoozed-row-${id}`)
        .h(30).pl(24).pr(8).gap(8).items_center().rounded(6)
        .when(this.selected?.(`snoozed-row-${id}`), (el) => el.bg(t.selected))
        .child(div().flex_1().min_w(0).truncate().text_size(13).child(entry.label || id))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(snoozeLabel(entry, now)))
        .child(button(t, `unsnooze-${id}`, "Wake", (cx) => this.unsnoozeRow(id, cx), { size: "sm", tip: "Return to Now" })))),
    ];
  }
}
