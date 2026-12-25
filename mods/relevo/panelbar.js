import { div } from "gpui-kit";
import { h_flex, v_flex, Button, InputState, Input } from "gpui-base";
import { exec, run, spaces, panes, focused, layout, props, openOverlay, closeOverlay, notify } from "herdr";
import { theme } from "./lib/readable.js";
import { inFolder, touchedAt } from "./worktrees.js";
import { ago } from "./lib/time.js";
import { refusal } from "./lib/trusted-git.js";
import { spinner, withKey, icon, grabFocus, paced } from "./ui.js";
import { taskBag } from "./lib/tasks.js";

const MAX_FILES = 20000, SHOWN = 60;

const findNode = (node, id) => {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
};

function barVisible() {
  const tree = layout?.();
  if (!tree) return true;
  const panel = findNode(tree, "panel"), bar = findNode(tree, "panel-bar");
  if (!panel) return true;
  return !panel.hidden && !bar?.hidden;
}

// A mod pane has no folder; a terminal beside it in the same tab speaks for it.
export function focusedCwd() {
  const f = focused(), all = panes(), pane = f?.pane ? all.find((p) => p.pane === f.pane) : null;
  return pane?.cwd
    ?? f?.cwd
    ?? (pane && all.find((p) => p.tab === pane.tab && p.cwd)?.cwd)
    ?? spaces().find((s) => s.active)?.folder
    ?? null;
}

async function checkouts(cwd) {
  const top = (await exec("git", ["rev-parse", "--show-toplevel"], { cwd })).stdout.trim();
  if (!top) return { top: null, list: [] };
  const out = (await exec("git", ["worktree", "list", "--porcelain"], { cwd })).stdout, list = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) list.push({ path: line.slice(9) });
    else if (line.startsWith("branch refs/heads/")) list.at(-1).branch = line.slice(18);
    else if (line === "prunable" || line.startsWith("prunable ")) list.at(-1).missing = true;
  }
  return { top, list: list.filter((c) => !c.missing) };
}

export function openFinder(root = focusedCwd()) {
  if (root) {
    openOverlay({
      mod: "relevo", kind: "popup", at: "top", offset: 40, width: 640, height: 0.8, props: { role: "find-file", root },
    });
  } else {
    notify({ title: "Can't find files", body: "No repository folder is available.", level: "warning" });
  }
}

// The worktrees of the focused repo; picking one goes to its space, so Files and Changes follow.
export class PanelBar {
  init(_props, cx) {
    this.cwd = null;
    this.top = null;
    this.list = [];
    this.syntheticPreview = _props?.syntheticPreview === true;
    if (this.syntheticPreview) return;
    taskBag(this).track(cx.timer.every(2000, paced((cx) => this.refresh(cx))));
    this.refresh(cx);
  }

  close() {
    taskBag(this).cancelAll();
  }

  refresh(cx) {
    if (!barVisible()) return;
    // A mod pane (a file or a review) has no folder; keep showing the last repo.
    const cwd = focusedCwd() ?? this.cwd;
    if (cwd === this.cwd || this.loading) return;
    this.cwd = cwd;
    this.loading = true;
    taskBag(this).replace("refresh", cx.spawn(async (cx) => {
      try {
        Object.assign(this, cwd ? await checkouts(cwd) : { top: null, list: [] });
      } finally {
        this.loading = false;
      }
      if (!taskBag(this).closed) cx.notify();
    }));
  }

  // One control for every checkout of the repo: the current one's name, and ▾ for the rest with their state.
  selector(t) {
    const here = this.list.find((c) => c.path === this.top);
    const name = here ? here.branch ?? here.path.split("/").pop() : this.loading ? "…" : "No repository";
    return h_flex().id("checkout-selector").h(26).px(8).gap(5).flex_none().max_w(150).items_center().rounded(6)
      .border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(this.list.length > 1 ? `${this.list.length} checkouts of ${this.top?.split("/").pop()}` : this.top ?? "")
      .on_click(() => this.list.length && openCheckouts(this.top, this.list))
      .child(div().flex_1().min_w(0).truncate().text_size(11).child(name))
      .when(this.list.length > 1, (el) => el.child(icon("chevron-down", t.dim, 10)));
  }

  render() {
    const t = theme(), root = this.top ?? focusedCwd(), enabled = Boolean(root) && !this.syntheticPreview;
    return h_flex().id("relevo-panel-bar").size_full().px(4).gap(6).items_center().bg(t.chrome).text_color(t.foreground)
      .child(this.selector(t))
      .child(Button.new("find-file").id("find-file").flex().flex_1().min_w(0).h(26).px(8).gap(6).items_center().rounded(6)
        .tab_index(0).tab_stop(enabled).disabled(!enabled).accessibility_label("Find file")
        .focus((el) => el.border_2().border_color(t.accent))
        .tooltip(`Find a file in ${root ?? "the focused repository"} (⌘O)`)
        .border_1().border_color(t.border).bg(t.background)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); if (enabled) openFinder(root); })
        .child(div().text_color(t.dim).child("⌕"))
        .child(div().text_size(11).text_color(t.muted).child("Find file…"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child(root?.split("/").pop() ?? ""))
        .child(div().text_size(11).text_color(t.dim).child("⌘O")));
  }
}

// Subsequence match; earlier, tighter matches and matches in the file name rank first.
function score(path, q) {
  const p = path.toLowerCase(), base = p.lastIndexOf("/") + 1;
  let at = -1, cost = 0;
  for (const ch of q) {
    const i = p.indexOf(ch, at + 1);
    if (i < 0) return null;
    cost += i - at - 1;
    at = i;
  }
  return cost + (p.indexOf(q[0], base) >= base ? 0 : 50) + path.length / 100;
}

export class FileFinder {
  init(_props, cx) {
    this.files = null;
    this.at = 0;
    this.query = "";
    this.loadState = "loading";
    this.closed = false;
    this.input = InputState.new({ value: "", placeholder: "file name or path" });
    this.input.on("change", (_e, cx) => {
      if (this.closed) return;
      this.query = this.input.value().trim().toLowerCase();
      this.at = 0;
      cx.notify();
    });
    this.input.on("submit", () => { if (!this.closed) this.open(this.shown()[this.at]); });
    taskBag(this).track(grabFocus(this.input, cx, () => !this.closed));
    taskBag(this).track(cx.spawn(async (cx) => {
      const root = props()?.root;
      if (!root) {
        this.files = [];
        this.loadState = "error";
        this.loadError = "No repository folder is available.";
        if (!this.closed && !taskBag(this).closed) cx.notify();
        return;
      }
      try {
        const r = await inFolder(root, "git", "ls-files", "-z", "--cached", "--others", "--exclude-standard");
        if (r.code !== 0) throw Error(r.stderr?.trim() || `git ls-files exited with status ${r.code}`);
        this.files = [...new Set(r.stdout.split("\0").filter(Boolean))].slice(0, MAX_FILES);
        this.loadState = "ready";
      } catch (e) {
        this.files = [];
        this.loadState = "error";
        this.loadError = `Could not load files: ${String(e?.message ?? e)}`;
      }
      if (!this.closed && !taskBag(this).closed) cx.notify();
    }));
  }

  // Scored once per query: render, the arrow keys and Enter all ask for it.
  shown() {
    if (!this.files) return [];
    if (this.memo?.query === this.query && this.memo.files === this.files) return this.memo.rows;
    const matches = !this.query
      ? this.files
      : this.files.map((f) => [f, score(f, this.query)])
        .filter(([, s]) => s !== null)
        .sort((a, b) => a[1] - b[1])
        .map(([f]) => f);
    const rows = matches.slice(0, SHOWN);
    this.memo = { query: this.query, files: this.files, rows, matches: matches.length };
    return rows;
  }

  close() {
    taskBag(this).cancelAll();
    if (this.closed) return;
    this.closed = true;
    this.input.release();
  }

  open(file) {
    if (!file) return;
    const p = props();
    closeOverlay(p.overlay);
    run("pane.split", { direction: "right", mod: "relevo-files", props: { role: "view", root: p.root, file } });
  }

  key(e, cx) {
    const n = this.shown().length;
    if (e.key === "escape") return closeOverlay(props().overlay);
    if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  render() {
    const t = theme(), rows = this.shown();
    const matches = this.memo?.query === this.query && this.memo.files === this.files ? this.memo.matches : rows.length;
    return v_flex().id("find-file-popup").role("dialog").accessibility_label("Find file").size_full().p(12).gap(8)
      .bg(t.popover ?? t.surface).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(Input.new(this.input).id("find-file-input").accessibility_label("Find a file by name or path").h(32).px(10).items_center().rounded(6).border(1).border_color(t.accent).bg(t.background))
      .child(h_flex().id("find-file-status").role("status").h(20).flex_none().items_center().px(2).text_size(11).text_color(t.dim)
        .child(this.loadState === "loading" ? "Loading files…"
          : this.loadState === "error" ? this.loadError
            : this.query ? `${rows.length} of ${matches} matches`
              : `${rows.length} of ${this.files.length}${this.files.length === MAX_FILES ? "+" : ""} files`))
      .child(v_flex().id("find-file-list").role("list_box").accessibility_label("Matching files").h(320).flex_none().overflow_y_scrollbar()
        .when(this.loadState === "error", (el) => el.child(div().p(8).text_color(t.ansi1).child(this.loadError)))
        .when(this.loadState === "ready" && !this.files.length, (el) => el.child(div().p(8).text_color(t.dim).child("No files found in this repository")))
        .when(this.loadState === "ready" && this.files.length > 0 && !rows.length, (el) => el.child(div().p(8).text_color(t.dim).child("No matching files")))
        .children(rows.map((f, i) => {
          const cut = f.lastIndexOf("/") + 1;
          return h_flex().id(`ff-${f}`).role("list_box_option").accessibility_label(f).aria_selected(i === this.at)
            .h(28).px(8).gap(8).flex_none().items_center().rounded(6).cursor_pointer()
            .when(i === this.at, (el) => el.bg(t.selected))
            .when(i !== this.at, (el) => el.hover((s) => s.bg(t.hover)))
            .on_click(() => this.open(f))
            .child(div().flex_none().child(f.slice(cut)))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(f.slice(0, cut)));
        })));
  }
}

const goTo = (path) => {
  const s = spaces().find((x) => !x.machine && x.folder === path);
  if (s) run("space.select", { id: s.id });
  else run("space.new", { folder: path, machine: "" });
};

// The selector for the focused folder, for a key or herdr-app do.
export async function openCheckoutsHere() {
  const cwd = focusedCwd();
  if (!cwd) return;
  const { top, list } = await checkouts(cwd);
  if (top) openCheckouts(top, list);
}

export function openCheckouts(top, list) {
  openOverlay({
    mod: "relevo", kind: "popup", width: 380, height: Math.min(440, 74 + list.length * 34),
    props: { role: "checkout-menu", top, list },
  });
}

// Every checkout with what decides which to open: uncommitted files, ahead/behind its upstream, last use.
export class CheckoutMenu {
  init(_props, cx) {
    const p = props() ?? {};
    this.rows = (p.list ?? []).map((c) => ({ ...c }));
    this.loaded = false;
    taskBag(this).track(cx.spawn(async (cx) => {
      const at = await touchedAt(this.rows.map((c) => c.path));
      await Promise.all(this.rows.map(async (c) => {
        c.at = at.get(c.path) ?? 0;
        const status = await inFolder(c.path, "git", "status", "--porcelain");
        c.refused = refusal(status);
        c.dirty = status.stdout.split("\n").filter(Boolean).length;
        const track = await inFolder(c.path, "git", "rev-list", "--left-right", "--count", "@{upstream}...HEAD");
        if (track.code === 0) [c.behind, c.ahead] = track.stdout.trim().split(/\s+/).map(Number);
      }));
      if (taskBag(this).closed) return;
      this.rows.sort((a, b) => b.at - a.at);
      this.loaded = true;
      cx.notify();
    }));
  }

  close() {
    taskBag(this).cancelAll();
  }

  render() {
    const t = theme(), p = props() ?? {};
    const row = (c) => {
      const on = c.path === p.top;
      return h_flex().id(`co-${c.path}`).h(32).px(8).gap(8).items_center().rounded(6).cursor_pointer()
        .when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .tooltip([c.path, c.refused].filter(Boolean).join(" · "))
        .on_click(() => {
          closeOverlay(p.overlay);
          if (!on) goTo(c.path);
        })
        .child(div().size(6).flex_none().rounded_full().bg(on ? t.accent : t.border))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(13).text_color(t.foreground).child(c.branch ?? c.path.split("/").pop()))
          .when(Boolean(c.branch) && c.path.split("/").pop() !== c.branch, (el) => el.child(
            div().truncate().text_size(11).text_color(t.dim).child(c.path.split("/").pop()))))
        .when(Boolean(c.refused), (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("git not run")))
        .when(c.dirty > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(`● ${c.dirty}`)))
        .when(c.ahead > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`↑${c.ahead}`)))
        .when(c.behind > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`↓${c.behind}`)))
        .when(Boolean(c.at), (el) => el.child(div().flex_none().w(34).text_right().text_size(11).text_color(t.dim)
          .child(ago(c.at).replace(" ago", ""))));
    };
    return v_flex().id("checkout-menu").w_full().p(4).gap(1).bg(t.popover ?? t.surface).text_color(t.foreground)
      .child(h_flex().px(8).pt(4).pb(6).gap(6).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().child(`Checkouts of ${p.top?.split("/").pop() ?? ""}`))
        .when(!this.loaded, (el) => el.child(spinner(t.dim, 10))))
      // A popup is as tall as its content, so the list has a ceiling rather than a flexible height.
      .child(v_flex().id("co-list").max_h(340).overflow_y_scrollbar().gap(1).children(this.rows.map(row)))
      .child(h_flex().id("co-new").h(30).mt(2).px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .border_t(1).border_color(t.border).hover((s) => s.bg(t.hover)).text_size(11).text_color(t.muted)
        .tooltip(withKey("A new worktree of this repo", "relevo.worktree-new"))
        .on_click(() => {
          closeOverlay(p.overlay);
          openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480,
            props: { folder: p.top, action: "new", space: spaces().find((s) => s.active)?.id } });
        })
        .child("＋ New worktree"));
  }
}
