import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fake, resetFake, setFakeCap, calls } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";

const { isLinux, isMacOS, openExternal, revealLabel, revealPath, trashFile, notifyFallback } = await import("../lib/platform.js");
const { openUrl } = await import("../ui.js");
const { openPR } = await import("../commands.js");
const { openDesktop } = await import("../desktop.js");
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
const XDG_OPEN = 'xdg-open "$1" >/dev/null 2>&1';
const execs = () => fake.execs.map((line) => line.replace(`sh -c ${XDG_OPEN} sh `, "xdg-open "));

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

test("without a window the platform is taken as macOS", () => {
  for (const [win, mac, linux] of [[{ platform: "macos" }, true, false], [{ platform: "linux" }, false, true], [null, true, false]]) {
    fake.window = win;
    assert.deepEqual([isMacOS(), isLinux()], [mac, linux]);
  }
});

test("openExternal and openUrl dispatch to open on macos and xdg-open on linux, rejecting invalid targets", async () => {
  for (const [plat, bin] of [["macos", "open"], ["linux", "xdg-open"]]) {
    fake.window = { platform: plat };
    fake.execs.length = 0;
    await openExternal("/work/repo");
    await openUrl("https://github.com/acme/app/pull/1");
    assert.deepEqual(execs(), [
      `${bin} /work/repo`,
      `${bin} https://github.com/acme/app/pull/1`,
    ]);

    fake.execs.length = 0;
    for (const bad of ["", null, undefined, "-a", "--help", "-R"]) await openExternal(bad);
    for (const badUrl of ["http://example.com", "file:///etc/passwd", "javascript:alert(1)", "https://a b", "-https://x"]) {
      await openUrl(badUrl);
    }
    assert.deepEqual(fake.execs, []);
  }
});

test("on linux a target that did not open says so once, and a slow browser says nothing", async () => {
  fake.window = { platform: "linux" };
  for (const [code, body] of [[127, "Install xdg-utils"], [3, "xdg-open failed with code 3"]]) {
    fake.notices.length = 0;
    fake.exec = () => ({ code });
    await openExternal("/work/repo");
    assert.deepEqual(fake.notices.map((n) => [n.title, n.body, n.level]), [["Could not open it", body, "error"]]);
  }
  fake.notices.length = 0;
  fake.exec = () => { throw Error("sh took longer than 30 s and was stopped"); };
  await openExternal("/work/repo");
  fake.window = { platform: "macos" };
  fake.exec = () => ({ code: 1 });
  await openExternal("/work/repo");
  assert.deepEqual(fake.notices, []);

  const dir = mkTmp("relevo-open-"), run = (PATH) => spawnSync("/bin/sh", ["-c", XDG_OPEN, "sh", "/work/a b"], { env: { PATH }, encoding: "utf8" });
  assert.equal(run(dir).status, 127);
  makeStub(dir, "xdg-open", `printf "%s" "$1" > "${dir}/target"; echo noise; echo noise >&2; exit 3`);
  const ran = run(dir);
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [3, "", ""]);
  assert.equal(fs.readFileSync(`${dir}/target`, "utf8"), "/work/a b");
});

test("revealPath selects the file on macos and opens its folder on linux", async () => {
  fake.window = { platform: "macos" };
  assert.equal(revealLabel(), "Reveal in Finder");
  await revealPath("/work/repo/file.js");
  fake.window = { platform: "linux" };
  assert.equal(revealLabel(), "Open parent folder");
  await revealPath("/work/repo/file.js");
  await revealPath("/top");
  assert.deepEqual(execs(), ["open -R /work/repo/file.js", "xdg-open /work/repo", "xdg-open /"]);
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
  assert.ok(execs().includes("xdg-open /work/src"));

  fake.exec = () => ({ code: 127, stdout: "", stderr: "Install gio or trash-put to move files to Trash\n" });
  find(linTree, "fm-trash").handlers.on_click({}, linCx);
  await flush();
  assert.equal(fake.notices.at(-1).title, "Not moved to Trash");
  assert.equal(fake.notices.at(-1).body, "Install gio or trash-put to move files to Trash");
  assert.equal(fake.notices.at(-1).level, "error");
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

  // The tool replaces the shell, so stopping the process Herdr started stops the move.
  for (const [bin, tool] of [[binGio, "gio"], [binPut, "trash-put"]]) {
    makeStub(bin, tool, `printf "%s" "$$" > "${out}"`);
    const { pid } = spawnSync("/bin/sh", args, { env: { PATH: bin } });
    assert.equal(fs.readFileSync(out, "utf8"), String(pid), tool);
  }

  const binEmpty = path.join(dir, "bin-empty"); fs.mkdirSync(binEmpty);
  assert.throws(
    () => execFileSync("/bin/sh", args, { env: { PATH: binEmpty }, encoding: "utf8" }),
    (err) => err.status === 127 && err.stderr.includes("Install gio or trash-put to move files to Trash"),
  );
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

  // notify-send turns \074 back into < in the body, so each backslash is doubled; the title is taken as it is.
  execCalls.length = 0;
  await notifyFallback("\\bfoo", "rg '\\bfoo' \\074a\\076");
  assert.deepEqual(execCalls, [["notify-send", ["-a", "Herdr", "--", "\\bfoo", "rg '\\\\bfoo' \\\\074a\\\\076"]]]);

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
  assert.ok(execs().includes("xdg-open claude://code/continue?session=local_abc"));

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
  assert.ok(execs().includes("xdg-open https://github.com/acme/app/pull/12"));

  // 3. inbox-away PR open
  fake.execs.length = 0;
  const away = Object.assign(new AwayViews(), {
    digest: { finished: [], waiting: [], prs: [{ title: "PR #5", url: "https://github.com/acme/app/pull/5", at: 1 }], quota: [], seconds: 0, said: {} },
    waitingReasons: () => ({}),
  });
  away.buildAway()[0].go();
  assert.deepEqual(execs(), ["xdg-open https://github.com/acme/app/pull/5"]);

  // 4. inbox-trees folder & backups open
  fake.execs.length = 0;
  const trees = Object.assign(new TreeViews(), { workflowTasks: [], backupsKb: 10 });
  trees.rowMoves({ path: "/work/wt1", gone: false, group: "safe", merged: true }, 1000).folder();
  find(trees.backupsRow(theme), "wt-backups-open").handlers.on_click({}, fakeCx());
  assert.equal(execs()[0], "xdg-open /work/wt1");
  assert.match(execs()[1], /^xdg-open /);

  // 5. workflow-detail evidence Open file
  fake.execs.length = 0;
  const wd = new WorkflowDetail();
  const ev = wd.evidence(theme, { id: "t1", evidence: [{ id: "e1", path: "/work/shot.png", kind: "screenshot", label: "shot" }] }, fakeCx());
  find(ev, "workflow-open-e1").handlers.on_click({}, fakeCx());
  assert.deepEqual(execs(), ["xdg-open /work/shot.png"]);

  // 6. inbox-actions Copy PR URL goes through Herdr, with no clipboard program
  fake.execs.length = 0;
  const act = Object.assign(new ActionViews(), { actionMenu: { entry: {}, mode: "actions" }, h: { focus() {} } });
  const copyItem = act.actionMenuItems({ id: "pr-1", copyUrl: "https://github.com/acme/app/pull/1", allActions: () => [] })
    .find((i) => i.id === "copy-url-pr-1");
  const cxWithClip = fakeCx();
  copyItem.run(cxWithClip);
  assert.equal(cxWithClip.clipboard, "https://github.com/acme/app/pull/1");
  assert.deepEqual(fake.execs, []);
  assert.equal(fake.notices.at(-1).title, "Copied PR URL");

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
  assert.deepEqual(execs(), ["xdg-open http://localhost:3000", "xdg-open http://localhost:3000"]);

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
  assert.deepEqual(execs(), [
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
