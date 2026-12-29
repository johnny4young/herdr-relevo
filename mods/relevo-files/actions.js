// The right-click menu on the tree and the name dialog behind New file, New folder and Rename.
import { div } from "gpui-kit";
import { InputState, Input } from "gpui-base";
import { exec, writeTextFile, props, openOverlay, closeOverlay, notify, shared, setShared } from "herdr";
import { theme } from "./lib/readable.js";
import { nameError, join, baseName, parentOf, targetFolder } from "./lib/paths.js";
import { taskBag } from "./lib/tasks.js";
import { dialogTitle, fieldFrame, menu, menuFocus, surface } from "./lib/controls.js";

// Tells every tree copy what happened, so it can open, follow or drop the path.
export function announce(event) {
  setShared("relevo-files.event", { ...event, n: ((shared("relevo-files.event") ?? {}).n ?? 0) + 1 });
}

export function openMenu(target) {
  openOverlay({ mod: "relevo-files", kind: "popup", width: 210, props: { role: "menu", ...target } });
}

const exists = async (path) => (await exec("test", ["-e", path])).code === 0 || (await exec("test", ["-L", path])).code === 0;

async function create(root, rel, dir) {
  const abs = join(root, rel);
  if (await exists(abs)) throw new Error(`${baseName(rel)} already exists`);
  if (dir) {
    const r = await exec("mkdir", [abs]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot create the folder");
  } else await writeTextFile(abs, "", null);
}

async function rename(root, from, to) {
  const src = join(root, from), dst = join(root, to);
  if (await exists(dst)) throw new Error(`${baseName(to)} already exists`);
  const r = await exec("mv", ["-n", src, dst]);
  if (r.code !== 0 || (await exists(src)) || !(await exists(dst))) throw new Error(r.stderr.trim() || "Cannot rename");
}

async function trash(root, rel) {
  const r = await exec("/usr/bin/trash", [join(root, rel)]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot move to Trash");
}

export class FileMenu {
  init(_props, cx) {
    taskBag(this).track(menuFocus(this, cx));
  }

  close() {
    taskBag(this).cancelAll();
  }

  render() {
    const t = theme(), p = props() ?? {}, { root, path = "", dir, local, overlay } = p;
    const abs = join(root, path), isRoot = !path;
    // An act that returns true closes the menu itself once its work is done.
    const item = (id, label, act) => ({ id: `fm-${id}`, label, run: (cx) => {
      if (act(cx) !== true) closeOverlay(overlay);
    } });
    const ask = (mode) => () => openOverlay({
      mod: "relevo-files", kind: "dialog", width: 380, props: { role: "name", mode, root, path, dir },
    });
    const toTrash = (cx) => {
      if (this.trashing) return true;
      this.trashing = true;
      cx.spawn(async () => {
        try {
          await trash(root, path);
          announce({ kind: "trashed", root, path });
          notify({ title: "Moved to Trash", body: baseName(path), level: "success", timeout: 2500 });
        } catch (e) {
          notify({ title: "Not moved to Trash", body: String(e?.message ?? e), level: "error" });
        }
        if (!taskBag(this).closed) closeOverlay(overlay);
      });
      return true;
    };
    return menu(t, this, "file-menu", [
      ...(local ? [
        item("new-file", "New file", ask("new-file")),
        item("new-folder", "New folder", ask("new-folder")),
        !isRoot && item("rename", "Rename", ask("rename")),
        !isRoot && item("trash", "Move to Trash", toTrash),
        "-",
        item("reveal", "Reveal in Finder", () => exec("open", ["-R", abs])),
      ] : []),
      item("copy", "Copy path", (cx) => cx.write_to_clipboard(abs)),
      !isRoot && item("copy-rel", "Copy relative path", (cx) => cx.write_to_clipboard(path)),
    ]);
  }
}

const TITLES = { "new-file": "New file", "new-folder": "New folder", rename: "Rename" };

export class NameDialog {
  init() {
    const { mode, path = "" } = props() ?? {};
    this.input = InputState.new({ value: mode === "rename" ? baseName(path) : "", placeholder: "Name" });
    this.input.on("change", (_e, cx) => {
      if (!this.error) return;
      this.error = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.focus();
  }

  submit(cx) {
    if (this.busy) return;
    const { mode, root, path = "", dir, overlay } = props() ?? {}, name = this.input.value();
    this.error = nameError(name);
    if (this.error) return cx.notify();
    const folder = mode === "rename" ? parentOf(path) : targetFolder({ path, dir });
    const rel = join(folder, name);
    if (mode === "rename" && rel === path) return closeOverlay(overlay);
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        if (mode === "rename") {
          await rename(root, path, rel);
          announce({ kind: "moved", root, path, to: rel });
        } else {
          await create(root, rel, mode === "new-folder");
          announce({ kind: mode === "new-folder" ? "folder" : "open", root, path: rel });
        }
        if (!taskBag(this).closed) closeOverlay(overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  close() {
    taskBag(this).cancelAll();
    this.input?.blur?.();
    this.input.release();
  }

  render() {
    const t = theme(), { mode, path = "", dir } = props() ?? {};
    const where = mode === "rename" ? parentOf(path) : targetFolder({ path, dir });
    return surface(t, "name-dialog")
      .on_key_down((e) => { if (e.key === "escape") closeOverlay(props().overlay); })
      .child(dialogTitle(t, TITLES[mode] ?? "", where ? `in ${where}` : null))
      .child(fieldFrame(t, Input.new(this.input), { error: Boolean(this.error) }))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(this.error)));
  }
}
