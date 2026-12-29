import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fake, resetFake, setFakeCap, calls } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";

const {
  platform, isLinux, isMacOS, openExternal, openUrl, openAppBundle,
  parentDir, revealLabel, revealPath, copyToClipboard, copyFileToClipboard,
  trashFile, notifyFallback,
} = await import("../lib/platform.js");
const { openUrl: uiOpenUrl } = await import("../ui.js");
const { openPR } = await import("../commands.js");
const { openDesktop } = await import("../desktop.js");
const { copyMessage } = await import("../handoff.js");
const { prAlerts, AgentWatch, resetAlertsForTest } = await import("../alerts.js");
const { AwayViews } = await import("../inbox-away.js");
const { TreeViews } = await import("../inbox-trees.js");
const { ActionViews } = await import("../inbox-actions.js");
const { WorkflowDetail } = await import("../workflow-detail.js");
const { FileMenu } = await import("../../relevo-files/actions.js");
const { default: Agents } = await import("../../relevo-agents/main.js");
const { default: Spaces } = await import("../../relevo-spaces/main.js");

const theme = new Proxy({}, { get: (_t, k) => (typeof k === "string" ? `#${k}` : undefined) });
let tempDirs = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStub(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\nPATH=/usr/bin:/bin\n${body}\n`, { mode: 0o755 });
  return p;
}

beforeEach(() => {
  resetFake();
  resetAlertsForTest();
  for (const k of ["changed", "pins", "opened", "closed", "touched"]) localStorage.removeItem(k);
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("platform detection defaults to macos when window or platform is absent", () => {
  fake.window = { platform: "macos" };
  assert.deepEqual([platform(), isMacOS(), isLinux()], ["macos", true, false]);
  fake.window = { platform: "linux" };
  assert.deepEqual([platform(), isMacOS(), isLinux()], ["linux", false, true]);
  fake.window = { active: false };
  assert.deepEqual([platform(), isMacOS(), isLinux()], ["macos", true, false]);
  fake.window = null;
  assert.deepEqual([platform(), isMacOS(), isLinux()], ["macos", true, false]);
});

test("openExternal and openUrl dispatch to open on macos and xdg-open on linux, rejecting invalid targets", async () => {
  for (const [plat, bin] of [["macos", "open"], ["linux", "xdg-open"]]) {
    fake.window = { platform: plat };
    fake.execs.length = 0;
    await openExternal("/work/repo");
    await openUrl("https://github.com/acme/app/pull/1");
    await uiOpenUrl("https://github.com/acme/app/pull/2");
    assert.deepEqual(fake.execs, [
      `${bin} /work/repo`,
      `${bin} https://github.com/acme/app/pull/1`,
      `${bin} https://github.com/acme/app/pull/2`,
    ]);

    fake.execs.length = 0;
    for (const bad of ["", null, undefined, "-a", "--help", "-R"]) await openExternal(bad);
    for (const badUrl of ["http://example.com", "file:///etc/passwd", "javascript:alert(1)", "https://a b", "-https://x"]) {
      await openUrl(badUrl);
    }
    assert.deepEqual(fake.execs, []);
  }
});

test("openAppBundle runs open -b on macos and is a no-op on linux", async () => {
  fake.window = { platform: "macos" };
  await openAppBundle("com.apple.Terminal");
  await openAppBundle("-bad");
  await openAppBundle("");
  assert.deepEqual(fake.execs, ["open -b com.apple.Terminal"]);

  fake.window = { platform: "linux" };
  fake.execs.length = 0;
  await openAppBundle("com.apple.Terminal");
  assert.deepEqual(fake.execs, []);
});

test("parentDir, revealLabel, and revealPath handle edge cases across macos and linux", async () => {
  assert.equal(parentDir("/a/b/c.txt"), "/a/b");
  assert.equal(parentDir("/a/b/c/"), "/a/b");
  assert.equal(parentDir("/foo"), "/");
  assert.equal(parentDir("/foo/"), "/");
  assert.equal(parentDir("/"), "/");
  assert.equal(parentDir("///"), "/");
  assert.equal(parentDir("a.txt"), ".");
  assert.equal(parentDir(""), ".");

  fake.window = { platform: "macos" };
  assert.equal(revealLabel(), "Reveal in Finder");
  await revealPath("/work/repo/file.js");
  await revealPath("-flag");
  assert.deepEqual(fake.execs, ["open -R /work/repo/file.js"]);

  fake.window = { platform: "linux" };
  fake.execs.length = 0;
  assert.equal(revealLabel(), "Open parent folder");
  await revealPath("/work/repo/file.js");
  await revealPath("/top");
  await revealPath("-flag");
  assert.deepEqual(fake.execs, ["xdg-open /work/repo", "xdg-open /"]);
});

test("FileMenu uses Reveal in Finder + /usr/bin/trash on macos and Open parent folder + gio/trash-put on linux", async () => {
  fake.window = { platform: "macos" };
  fake.props = { root: "/work", path: "src/app.js", dir: false, local: true, overlay: "o1" };
  const macMenu = new FileMenu(), macCx = fakeCx();
  macMenu.init({}, macCx);
  const macTree = macMenu.render();
  assert.equal(text(find(macTree, "fm-reveal")), "Reveal in Finder");
  find(macTree, "fm-reveal").handlers.on_click({}, macCx);
  find(macTree, "fm-trash").handlers.on_click({}, macCx);
  await flush();
  assert.ok(fake.execs.includes("open -R /work/src/app.js"));
  assert.ok(fake.execs.includes("/usr/bin/trash /work/src/app.js"));

  resetFake();
  fake.window = { platform: "linux" };
  fake.props = { root: "/work", path: "src/app.js", dir: false, local: true, overlay: "o2" };
  const linMenu = new FileMenu(), linCx = fakeCx();
  linMenu.init({}, linCx);
  const linTree = linMenu.render();
  assert.equal(text(find(linTree, "fm-reveal")), "Open parent folder");
  find(linTree, "fm-reveal").handlers.on_click({}, linCx);
  assert.ok(fake.execs.includes("xdg-open /work/src"));

  fake.exec = () => ({ code: 127, stdout: "", stderr: "Install gio or trash-put to move files to Trash\n" });
  find(linTree, "fm-trash").handlers.on_click({}, linCx);
  await flush();
  assert.equal(fake.notices.at(-1).title, "Not moved to Trash");
  assert.equal(fake.notices.at(-1).body, "Install gio or trash-put to move files to Trash");
  assert.equal(fake.notices.at(-1).level, "error");
});

test("trashFile rejects non-absolute, root, leading-dash, URI, and NUL-byte paths on both platforms", async () => {
  for (const plat of ["macos", "linux"]) {
    fake.window = { platform: plat };
    fake.execs.length = 0;
    for (const bad of ["", null, undefined, "-h", "--help", "relative/file.txt", "file:///tmp/a", "/", "///", "/tmp/bad\0name"]) {
      await assert.rejects(() => trashFile(bad), /Cannot move to Trash/, `${plat}: ${String(bad)}`);
    }
    assert.deepEqual(fake.execs, [], `${plat}: invalid paths must not invoke exec`);
  }
});

test("trashFile linux shell script prefers gio, falls back to trash-put, guards leading dash, and reports missing tools", async () => {
  fake.window = { platform: "linux" };
  const captured = [];
  fake.exec = (cmd, args) => { captured.push([cmd, args]); return { code: 0 }; };
  await trashFile("/work/-odd file.txt");
  assert.equal(captured.length, 1);
  const [cmd, args] = captured[0];
  assert.equal(cmd, "sh");
  assert.equal(args[0], "-c");
  assert.equal(args[3], "/work/-odd file.txt");

  // Real /bin/sh execution with hermetic PATH (stub dir only so host /usr/bin/gio cannot shadow trash-put).
  const dir = mkTmp("relevo-trash-");
  const out = path.join(dir, "called.txt");
  const binGio = path.join(dir, "bin-gio"); fs.mkdirSync(binGio);
  makeStub(binGio, "gio", `printf "gio:%s\\n" "$*" > "${out}"`);
  makeStub(binGio, "trash-put", `printf "trash-put:%s\\n" "$*" > "${out}"`);
  execFileSync("/bin/sh", args, { env: { PATH: binGio }, encoding: "utf8" });
  assert.equal(fs.readFileSync(out, "utf8").trim(), "gio:trash -- /work/-odd file.txt");

  const binPut = path.join(dir, "bin-put"); fs.mkdirSync(binPut);
  makeStub(binPut, "trash-put", `printf "trash-put:%s\\n" "$*" > "${out}"`);
  execFileSync("/bin/sh", args, { env: { PATH: binPut }, encoding: "utf8" });
  assert.equal(fs.readFileSync(out, "utf8").trim(), "trash-put:-- /work/-odd file.txt");

  const binEmpty = path.join(dir, "bin-empty"); fs.mkdirSync(binEmpty);
  assert.throws(
    () => execFileSync("/bin/sh", args, { env: { PATH: binEmpty }, encoding: "utf8" }),
    (err) => err.status === 127 && err.stderr.includes("Install gio or trash-put to move files to Trash"),
  );
});

test("copyToClipboard uses cx.write_to_clipboard when available and falls back to platform shell otherwise", async () => {
  const cx = fakeCx();
  for (const plat of ["macos", "linux"]) {
    fake.window = { platform: plat };
    fake.execs.length = 0;
    const res = await copyToClipboard("https://github.com/acme/app/pull/9", cx);
    assert.equal(res.code, 0);
    assert.equal(cx.clipboard, "https://github.com/acme/app/pull/9");
    assert.deepEqual(fake.execs, []);
  }

  fake.window = { platform: "macos" };
  await copyToClipboard("hello mac");
  assert.ok(fake.execs[0].includes("pbcopy"));

  fake.window = { platform: "linux" };
  fake.execs.length = 0;
  let captured = null;
  fake.exec = (cmd, args) => { captured = [cmd, args]; return { code: 0 }; };
  await copyToClipboard("$(echo nope) 'quoted' -flag");
  assert.equal(captured[0], "sh");
  assert.equal(captured[1][3], "$(echo nope) 'quoted' -flag");
});

test("linux clipboard shell script respects WAYLAND_DISPLAY, closes daemon fds, pipes 0600 file via stdin, and handles missing tools", async () => {
  fake.window = { platform: "linux" };
  const dir = mkTmp("relevo-clip-");
  const secretFile = path.join(dir, "prompt.txt");
  const secretBody = "secret $(id) `uname` 'quotes' -flag\nsecond line";
  fs.writeFileSync(secretFile, secretBody, { mode: 0o600 });

  let captured = null;
  fake.exec = (cmd, args) => { captured = [cmd, args]; return { code: 0 }; };
  await copyFileToClipboard(secretFile);
  const [cmd, args] = captured;
  assert.equal(cmd, "sh");
  assert.ok(!args.join(" ").includes("secret $(id)"), "prompt content must never appear in argv");
  assert.equal(args[3], secretFile);

  const out = path.join(dir, "clip.txt");
  const binBoth = path.join(dir, "bin-both"); fs.mkdirSync(binBoth);
  // Simulate xclip/wl-copy forking a background selection owner holding fds if not redirected to /dev/null.
  makeStub(binBoth, "wl-copy", `cat > "${out}.wl"; (sleep 2) &`);
  makeStub(binBoth, "xclip", `cat > "${out}.xclip"; (sleep 2) &`);

  // Wayland active: prefers wl-copy and does NOT hang on background sleeper.
  const t0 = Date.now();
  execFileSync("/bin/sh", args, { env: { PATH: binBoth, WAYLAND_DISPLAY: "wayland-0" }, encoding: "utf8", timeout: 1500 });
  assert.ok(Date.now() - t0 < 1200, "wl-copy background process must not hold stdout/stderr open");
  assert.equal(fs.readFileSync(`${out}.wl`, "utf8"), secretBody);
  assert.equal(fs.existsSync(`${out}.xclip`), false);

  // X11 (no WAYLAND_DISPLAY): prefers xclip and does NOT hang on background sleeper.
  const t1 = Date.now();
  execFileSync("/bin/sh", args, { env: { PATH: binBoth }, encoding: "utf8", timeout: 1500 });
  assert.ok(Date.now() - t1 < 1200, "xclip background process must not hold stdout/stderr open");
  assert.equal(fs.readFileSync(`${out}.xclip`, "utf8"), secretBody);

  // Fallback to xsel when xclip is absent (hermetic PATH prevents host /usr/bin/xclip shadowing).
  const binXsel = path.join(dir, "bin-xsel"); fs.mkdirSync(binXsel);
  makeStub(binXsel, "xsel", `cat > "${out}.xsel"`);
  execFileSync("/bin/sh", args, { env: { PATH: binXsel }, encoding: "utf8", timeout: 1500 });
  assert.equal(fs.readFileSync(`${out}.xsel`, "utf8"), secretBody);

  // Missing file, symlink, and directory all exit 2 on both Linux and macOS (never following symlinks or blocking on FIFOs).
  const symFile = path.join(dir, "prompt-link.txt");
  fs.symlinkSync(secretFile, symFile);
  const subDir = path.join(dir, "subdir");
  fs.mkdirSync(subDir);
  const binMac = path.join(dir, "bin-mac"); fs.mkdirSync(binMac);
  makeStub(binMac, "pbcopy", `cat > "${out}.mac"`);
  fake.window = { platform: "macos" };
  let macCaptured = null;
  fake.exec = (c, a) => { macCaptured = [c, a]; return { code: 0 }; };
  await copyFileToClipboard(secretFile);
  for (const [label, scriptArgs, stubPath] of [["linux", args, binBoth], ["macos", macCaptured[1], binMac]]) {
    for (const [kind, target] of [["missing", path.join(dir, "missing.txt")], ["symlink", symFile], ["dir", subDir]]) {
      assert.throws(
        () => execFileSync("/bin/sh", [scriptArgs[0], scriptArgs[1], scriptArgs[2], target], { env: { PATH: stubPath }, encoding: "utf8" }),
        (err) => err.status === 2,
        `${label} copyFileToClipboard must exit 2 for ${kind}`,
      );
    }
  }
  assert.equal(fs.existsSync(`${out}.mac`), false, "pbcopy must not run for rejected paths");

  // Missing clipboard tool exits 127 with clear install hint.
  const binEmpty = path.join(dir, "bin-empty"); fs.mkdirSync(binEmpty);
  assert.throws(
    () => execFileSync("/bin/sh", args, { env: { PATH: binEmpty }, encoding: "utf8" }),
    (err) => err.status === 127 && err.stderr.includes("Install wl-copy, xclip, or xsel to copy to the clipboard"),
  );
});

test("handoff.copyMessage distinguishes success, missing file (exit 2), runtime failure (exit 1/reject), and missing tool (exit 127)", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  fake.window = { platform: "linux" };
  fake.exec = () => ({ code: 0, stdout: "", stderr: "" });
  await copyMessage(id);
  assert.equal(fake.notices.at(-1).title, "Message copied");

  fake.exec = () => ({ code: 2, stdout: "", stderr: "" });
  await copyMessage(id);
  assert.equal(fake.notices.at(-1).title, "That message is no longer kept");

  await copyMessage("not-a-uuid");
  assert.equal(fake.notices.at(-1).title, "That message is no longer kept");

  fake.exec = () => ({ code: 1, stdout: "", stderr: "Error: Can't open display\n" });
  await copyMessage(id);
  assert.equal(fake.notices.at(-1).title, "Could not copy message");
  assert.equal(fake.notices.at(-1).body, "Error: Can't open display");
  assert.equal(fake.notices.at(-1).level, "error");

  fake.exec = () => { throw new Error("spawn failed"); };
  await copyMessage(id);
  assert.equal(fake.notices.at(-1).title, "Could not copy message");
  assert.equal(fake.notices.at(-1).body, "Clipboard command failed");
  assert.equal(fake.notices.at(-1).level, "error");

  fake.exec = () => ({ code: 127, stdout: "", stderr: "Install wl-copy, xclip, or xsel to copy to the clipboard\n" });
  await copyMessage(id);
  assert.equal(fake.notices.at(-1).title, "Could not copy message");
  assert.equal(fake.notices.at(-1).body, "Install wl-copy, xclip, or xsel to copy to the clipboard");
  assert.equal(fake.notices.at(-1).level, "error");
});

test("alerts fallback uses notify-send with -- on linux, skips terminal-notifier, and preserves osascript on macos", async () => {
  const events = [{ kind: "ci-failed", title: "-u critical · app #42", repo: "acme/app", url: "https://github.com/acme/app/pull/42" }];

  // Linux without systemNotify: notify-send directly, no sh/terminal-notifier lookup or takeBack.
  fake.window = { active: false, platform: "linux" };
  const execCalls = [];
  fake.exec = (cmd, args) => { execCalls.push([cmd, args]); return { code: 0 }; };
  prAlerts(events, () => "all");
  await flush();
  assert.deepEqual(execCalls, [["notify-send", ["-a", "Herdr", "--", "-u critical · app #42"]]]);

  // Empty body omitted vs non-empty body included (with XML/Pango markup escaped on Linux, summary kept plain text).
  execCalls.length = 0;
  await notifyFallback("PR <1> & fix", '<a href="https://evil">A & B</a>');
  assert.deepEqual(execCalls, [
    ["notify-send", ["-a", "Herdr", "--", "PR <1> & fix", '&lt;a href="https://evil"&gt;A &amp; B&lt;/a&gt;']],
  ]);

  // AgentWatch dismiss/takeBack does not invoke findTools/terminal-notifier on Linux.
  execCalls.length = 0;
  fake.panes = [{ pane: "p1", cwd: "/w/app" }];
  const watch = new AgentWatch();
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  watch.tick();
  fake.agents = [{ address: "t1", status: "blocked", pane: "p1", tab_name: "fix" }];
  watch.tick();
  await flush();
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0][0], "notify-send");
  execCalls.length = 0;
  fake.agents = [{ address: "t1", status: "working", pane: "p1", tab_name: "fix" }];
  watch.tick();
  await flush();
  assert.deepEqual(execCalls, []);

  // Linux WITH systemNotify: uses native systemNotify, never notify-send.
  resetFake();
  resetAlertsForTest();
  fake.window = { active: false, platform: "linux" };
  const shown = [];
  setFakeCap("systemNotify", (n) => { shown.push(n); return null; });
  prAlerts(events, () => "all");
  await flush();
  assert.equal(shown.length, 1);
  assert.equal(calls(/^notify-send /).length, 0);

  // macOS without systemNotify and without terminal-notifier: preserves osascript.
  resetFake();
  resetAlertsForTest();
  fake.window = { active: false, platform: "macos" };
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: "\n\n" } : null);
  prAlerts(events, () => "all");
  await flush();
  assert.equal(calls(/^osascript /).length, 1);
});

test("cross-mod UI actions dispatch to xdg-open and hide macOS-only bundle button on linux", async () => {
  fake.window = { platform: "linux" };

  // 1. desktop.openDesktop
  await openDesktop("local_abc");
  assert.ok(fake.execs.includes("xdg-open claude://code/continue?session=local_abc"));

  // 2. commands.openPR
  fake.execs.length = 0;
  fake.spaces = [{ id: "sp1", active: true, folder: "/work/app" }];
  fake.panes = [{ pane: "p1", cwd: "/work/app" }];
  fake.focused = { pane: "p1" };
  fake.exec = (cmd, args) => {
    if (cmd === "gh" && args[0] === "pr") {
      return {
        stdout: JSON.stringify({
          number: 12, url: "https://github.com/acme/app/pull/12", title: "Fix",
          updatedAt: "2026-01-01T00:00:00Z", author: { login: "me" },
          headRepository: { name: "app" }, headRepositoryOwner: { login: "acme" },
        }),
      };
    }
    if (cmd === "git") return { stdout: "/work/app\n" };
    return null;
  };
  await openPR();
  assert.ok(fake.execs.includes("xdg-open https://github.com/acme/app/pull/12"));

  // 3. inbox-away PR open
  fake.execs.length = 0;
  const away = Object.assign(new AwayViews(), {
    digest: { finished: [], waiting: [], prs: [{ title: "PR #5", url: "https://github.com/acme/app/pull/5", at: 1 }], quota: [], seconds: 0, said: {} },
    waitingReasons: () => ({}),
  });
  away.buildAway()[0].go();
  assert.deepEqual(fake.execs, ["xdg-open https://github.com/acme/app/pull/5"]);

  // 4. inbox-trees folder & backups open
  fake.execs.length = 0;
  const trees = Object.assign(new TreeViews(), { workflowTasks: [], backupsKb: 10 });
  trees.rowMoves({ path: "/work/wt1", gone: false, group: "safe", merged: true }, 1000).folder();
  find(trees.backupsRow(theme), "wt-backups-open").handlers.on_click({}, fakeCx());
  assert.equal(fake.execs[0], "xdg-open /work/wt1");
  assert.match(fake.execs[1], /^xdg-open /);

  // 5. workflow-detail evidence Open file
  fake.execs.length = 0;
  const wd = new WorkflowDetail();
  const ev = wd.evidence(theme, { id: "t1", evidence: [{ id: "e1", path: "/work/shot.png", kind: "screenshot", label: "shot" }] }, fakeCx());
  find(ev, "workflow-open-e1").handlers.on_click({}, fakeCx());
  assert.deepEqual(fake.execs, ["xdg-open /work/shot.png"]);

  // 6. inbox-actions Copy PR URL: native cx.write_to_clipboard, and fallback error notice when cx lacks it
  fake.execs.length = 0;
  const act = Object.assign(new ActionViews(), { actionMenu: { entry: {}, mode: "actions" }, h: { focus() {} } });
  const copyItem = act.actionMenuItems({ id: "pr-1", copyUrl: "https://github.com/acme/app/pull/1", allActions: () => [] })
    .find((i) => i.id === "copy-url-pr-1");
  const cxWithClip = fakeCx();
  copyItem.run(cxWithClip);
  await flush();
  assert.equal(cxWithClip.clipboard, "https://github.com/acme/app/pull/1");
  assert.deepEqual(fake.execs, []);
  assert.equal(fake.notices.at(-1).title, "Copied PR URL");

  const cxNoClip = { notify() {}, stop_propagation() {} };
  fake.exec = () => ({ code: 127, stdout: "", stderr: "Install wl-copy, xclip, or xsel to copy to the clipboard\n" });
  copyItem.run(cxNoClip);
  await flush();
  assert.equal(fake.notices.at(-1).title, "Could not copy PR URL");
  assert.equal(fake.notices.at(-1).level, "error");

  // 7. Spaces port tag & server row open
  resetFake();
  fake.window = { platform: "linux" };
  fake.spaces = [{ id: "sp1", name: "app", folder: "/work/app", machine: null, active: true, tabs: [{ id: "tb1" }] }];
  const spacesView = new Spaces(), spCx = fakeCx();
  spacesView.init({}, spCx);
  const rows = spacesView.lifeRows(theme, "sp1", {
    terminals: [],
    servers: [{ pid: 99, title: "vite", cwd: "/work/app", app: null, ports: [3000] }],
  }, false);
  const portNode = find(rows[0], "sv-sp1-99-port-3000");
  portNode.handlers.on_click({}, spCx);
  find(rows[0], "sv-sp1-99").handlers.on_click({}, spCx);
  assert.deepEqual(fake.execs, ["xdg-open http://localhost:3000", "xdg-open http://localhost:3000"]);

  // 8. Agents PR tag, Desktop link, and elsewhereRow bundle button (hidden on Linux, shown on macOS)
  resetFake();
  fake.window = { platform: "linux" };
  fake.agents = [{ address: "t1", status: "working", space: "sp1", space_name: "app", pane: "p1", tab: "tb1", seq: 1 }];
  fake.panes = [{ pane: "p1", tab: "tb1", cwd: "/work/app", terminal: "t1", branch: "feat" }];
  fake.spaces = [{ id: "sp1", name: "app", tabs: [{ id: "tb1", name: "app" }] }];
  fake.stored["relevo.agentPRs"] = { t1: { number: 7, url: "https://github.com/acme/app/pull/7", add: 10, del: 2, ci: "SUCCESS" } };
  fake.stored["relevo.desktop"] = [{ id: "dk1", state: "review", title: "Session", project: "app", at: 100 }];
  fake.stored["relevo.elsewhere"] = [{ id: "ew1", state: "review", title: "Other", project: "app", app: "iTerm2", bundle: "com.googlecode.iterm2", at: 100 }];
  const agentsView = new Agents(), agCx = fakeCx();
  agentsView.init({}, agCx);
  agentsView.openOutside = "dk1";
  const agTree = agentsView.render(agCx);
  find(agTree, "pr-t1").handlers.on_click({}, agCx);
  find(agTree, "dk-open-dk1").handlers.on_click({}, agCx);
  agentsView.openOutside = "ew1";
  assert.equal(find(agentsView.render(agCx), "ew-open-ew1"), null, "macOS-only Show <app> button is hidden on Linux");
  assert.deepEqual(fake.execs, [
    "xdg-open https://github.com/acme/app/pull/7",
    "xdg-open claude://code/continue?session=dk1",
  ]);

  fake.window = { platform: "macos" };
  fake.execs.length = 0;
  const agMacTree = agentsView.render(agCx);
  const bundleBtn = find(agMacTree, "ew-open-ew1");
  assert.ok(bundleBtn, "Show <app> button renders on macOS");
  bundleBtn.handlers.on_click({}, agCx);
  assert.deepEqual(fake.execs, ["open -b com.googlecode.iterm2"]);
});
