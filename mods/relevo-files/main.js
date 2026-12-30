// A lazy file browser for the focused pane's folder, with file actions and editable previews.
// Derived from the `files` mod that ships with Herdr (Apache-2.0).
import { View, div, svg, uniform_list } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, props, shared, window, layout } from "herdr";
import { theme } from "./lib/readable.js";
import { FileEditor } from "./editor.js";
import { FileMenu, NameDialog, openMenu } from "./actions.js";
import { FileView } from "./view.js";
import { refusal, sandbox } from "./lib/trusted-git.js";
import { moved, isUnder, parentOf } from "./lib/paths.js";
import { taskBag } from "./lib/tasks.js";
import { watchInUse } from "./lib/in-use.js";

const git = sandbox(exec);

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

// When the layout names the right panel, watch the repo only while Files is actually open.
function filesVisible() {
  const tree = layout?.();
  if (!tree) return true;
  const panel = findNode(tree, "panel"), body = findNode(tree, "panel-body");
  if (!panel || !body) return true;
  return !panel.hidden && body.active === "files";
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const PER_FOLDER = 500, TOTAL = 5000;

export async function directory(path, on) {
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export class Files {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.refresh(cx);
    taskBag(this).track(cx.timer.every(2000, cx => this.tick(cx)));
  }

  // A new folder in focus is read at once. A local one that's watched is read again when the watch says it
  // changed; a remote one, or one the watch couldn't take, every 10 s while the window is in front.
  tick(cx) {
    if (!filesVisible()) {
      this.stopWatch();
      this.hidden = true;
      return;
    }
    if (key() !== this.context?.key) return this.refresh(cx);
    // Shown again: what changed while hidden is read now, and the read starts the watch again.
    if (this.hidden) { this.hidden = false; return this.refresh(cx); }
    if ((this.on || !this.watched) && window()?.active !== false && Date.now() - (this.readAt ?? 0) >= 10000) this.refresh(cx);
  }

  stopWatch() {
    this.watchHandle?.cancel?.();
    this.watchHandle = null;
    this.watched = null;
  }

  watch(root, cx) {
    if (this.on || this.watched === root || !filesVisible()) return;
    this.stopWatch();
    this.watched = root;
    const context = this.context, loop = this.watchLoop = {};
    taskBag(this).replace("watch", cx.spawn(async cx => {
      // A write is many events; reading after the burst saves a git status per event.
      try {
        while (this.watchLoop === loop && this.context === context && this.watched === root && filesVisible() && !taskBag(this).closed) {
          const pending = this.watchHandle = watchFolder(root);
          await pending;
          if (this.watchHandle === pending) this.watchHandle = null;
          if (this.watchLoop !== loop || this.context !== context || this.watched !== root || !filesVisible() || taskBag(this).closed) break;
          await cx.sleep(1500);
          if (this.current(context) && filesVisible() && !taskBag(this).closed) this.refresh(cx);
        }
      } catch {
        // A failed watch falls back to the timed read below.
      } finally {
        if (this.watchLoop === loop) { this.watchLoop = null; if (this.watched === root) this.watched = null; }
      }
    }));
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key && this.editor?.dirty) return;
    if (next !== this.context?.key) {
      this.stopWatch();
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        if (this.saved.size > 100) this.saved.delete(this.saved.keys().next().value);
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.refused = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    this.readAt = Date.now();
    const context = this.context;
    this.loading = true;
    this.limited = false;
    taskBag(this).track(cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context) || taskBag(this).closed) return;
          await this.loadFolder(path, context);
        }
        // A git call that fails shows no marks; the folder and its watch go on.
        const top = await git(["git", "rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {}; let refused = refusal(top);
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await git(["git", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          refused = refusal(status);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context) || taskBag(this).closed) return;
        this.marks = marks; this.refused = refused; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context) && !taskBag(this).closed) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; if (!taskBag(this).closed) cx.notify(); }
    }));
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        taskBag(this).track(cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context) && !taskBag(this).closed) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); if (!taskBag(this).closed) cx.notify(); }
        }));
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.editor?.close(); this.editor = null; this.file = path; this.leaving = false;
    if (!path || !cx) return;
    const on = this.on;
    this.editor = new FileEditor(`${this.root}/${path}`, !on);
    this.editor.load(cx, p => readTextFile(p, { on }));
  }

  back(cx) {
    if (this.editor?.dirty) this.leaving = true;
    else this.show(null);
    cx.notify();
  }

  // What the menu and name dialog did, from shared "relevo-files.event".
  follow(cx) {
    const e = shared("relevo-files.event");
    if (!e || e.n === this.seen) return;
    const first = this.seen === undefined;
    this.seen = e.n;
    if (first || e.root !== this.root) return;
    if (e.kind === "moved") {
      if (this.file && isUnder(this.file, e.path)) {
        this.file = moved(this.file, e.path, e.to);
        if (this.editor) this.editor.path = `${this.root}/${this.file}`;
      }
      this.folders = new Set([...this.folders].map(f => moved(f, e.path, e.to)));
    } else if (e.kind === "trashed") {
      // Unsaved edits stay; the editor offers Keep mine, as for any file deleted on disk.
      if (this.file && isUnder(this.file, e.path)) {
        if (this.editor?.dirty) this.editor.disk = null;
        else this.show(null);
      }
      for (const f of [...this.folders]) if (isUnder(f, e.path)) this.folders.delete(f);
    } else {
      for (let f = e.kind === "folder" ? e.path : parentOf(e.path); f; f = parentOf(f)) this.folders.add(f);
      if (e.kind === "open" && !this.editor?.dirty) this.show(e.path, cx);
    }
    this.refresh(cx);
  }

  // Every entry shown, open folders in place: data only, so a long tree costs nothing until its rows scroll in.
  shownEntries(prefix = "", depth = 0, out = []) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push({ path, depth, entry });
      if (entry.dir && this.folders.has(path)) this.shownEntries(path, depth + 1, out);
    }
    return out;
  }

  row(t, { path, depth, entry }) {
    const open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
    return h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover)).active((s) => s.bg(t.selected))
      .child(entry.dir ? svg(`mods/relevo-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
      .child(svg(`mods/relevo-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(entry.name))
      .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
  }

  // The rows only as they scroll into view; a virtual list's rows take no handlers, so clicks come by key.
  tree(t) {
    const shown = this.shownEntries(), at = new Map(shown.map((x) => [x.path, x]));
    const of = (key) => at.get(key.slice("file-".length));
    return v_flex().id("files-tree").relative().flex_1().min_h(0).p(6)
      .on_mouse_down("right", () => { if (this.root) openMenu({ root: this.root, path: "", dir: true, local: !this.on }); })
      .when(shown.length > 0, el => el
        .child(uniform_list("files-rows", shown.length, (i) => `file-${shown[i].path}`, (range) => shown.slice(range.start, range.end).map((x) => this.row(t, x)))
          .size_full()
          .on_item_click((key, cx) => { const x = of(key); if (x) x.entry.dir ? this.toggle(x.path, cx) : this.show(x.path, cx); })
          .on_item_secondary_click((key, _e, cx) => {
            const x = of(key);
            if (!x) return;
            cx.stop_propagation();
            openMenu({ root: this.root, path: x.path, dir: x.entry.dir, local: !this.on });
          }))
        .child(Scrollbar.vertical("files-rows").absolute().inset_0()))
      .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(13).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
      .when(Boolean(this.refused), el => el.child(div().p(8).text_size(11).text_color(t.blocked).child(this.refused)))
      .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")));
  }

  inUse() { return Boolean(this.editor?.inUse()); }

  close() {
    taskBag(this).cancelAll();
    this.stopWatch();
    this.editor?.close();
  }

  render(cx) {
    this.follow(cx);
    if (key() !== this.context?.key) this.refresh(cx);
    const t = theme(), ed = this.editor;
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => this.back(cx)).child("←")))
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(ed), el => el.child(ed.controls(t))))
      .when(this.leaving, el => el.child(h_flex().h(32).flex_none().px(12).gap(8).items_center().bg(t.raised ?? t.surface).border_b(1).border_color(t.border).text_size(13)
        .child(div().flex_1().child("Unsaved changes"))
        .child(div().id("files-discard").px(8).h(22).flex().items_center().rounded(5).cursor_pointer().border(1).border_color(t.border).hover(s => s.bg(t.hover)).active((s) => s.bg(t.selected))
          .on_click((_e, cx) => { this.show(null); cx.notify(); }).child("Discard"))
        .child(div().id("files-save").px(8).h(22).flex().items_center().rounded(5).cursor_pointer().bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground)
          .on_click((_e, cx) => cx.spawn(async cx => { await ed.save(cx); if (taskBag(this).closed) return; if (!ed.dirty) { this.show(null); cx.notify(); } })).child("Save"))))
      .when(!this.file, el => el.child(this.tree(t)))
      .when(Boolean(ed), el => el.child(ed.body(t)));
  }
}

const ROLES = { menu: FileMenu, name: NameDialog, view: FileView };

export default class RelevoFiles extends View {
  init(_props, cx) {
    this.part = new (ROLES[props()?.role] ?? Files)();
    this.part.init?.(props(), cx);
    if (this.part.inUse) watchInUse(this, cx, () => this.part.inUse());
  }

  close(cx) {
    taskBag(this).cancelAll();
    return this.part.close?.(cx);
  }

  render(cx) {
    return this.part.render(cx);
  }
}
