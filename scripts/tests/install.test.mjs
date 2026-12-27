// The installer against throwaway Herdr folders and a small copy of a checkout. Nothing here touches the real home.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import {
  install, uninstall, doctor, plan, readManifest, main, smokeTest, stopIdleCoordinator,
  MIN_NODE, parseNodeVersion, compareNodeVersion, minNodeVersion, checkNodeVersion,
} from "../relevo.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let base, source, root, lines;
const log = (line) => lines.push(line);
const put = (dir, rel, body) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
const get = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const has = (rel) => fs.existsSync(path.join(root, rel));
const hows = (steps) => Object.fromEntries(steps.filter((s) => s.how !== "same").map((s) => [s.rel, s.how]));

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-install-")));
  source = path.join(base, "src"); root = path.join(base, "app"); lines = [];
  fs.mkdirSync(root);
  for (const mod of ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs"]) {
    put(source, `mods/${mod}/mod.json`, "{}");
    put(source, `mods/${mod}/main.js`, `// ${mod} v1\n`);
  }
  put(source, "mods/relevo/lib/a.js", "a1\n");
  put(source, "mods/relevo/test/a.test.mjs", "never installed\n");
  put(source, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal" }];\n');
  put(source, "layouts/relevo.json", "{}\n"); put(source, "layouts/relevo.svg", "<svg/>\n");
  put(source, "keys.json", JSON.stringify({ "layout:relevo": { "cmd-j": "relevo.next-waiting", "cmd-alt-p": "relevo.launch-personal", "cmd-alt-o": "relevo.launch-work" } }));
  put(source, "CHANGELOG.md", "# Changelog\n\n## 1.2.3 · today\n");
});
const standIns = [];
afterEach(() => {
  for (const child of standIns.splice(0)) child.kill();
  fs.rmSync(base, { recursive: true, force: true });
});

test("a first install writes the files, config.js and the keys of the accounts there, and records them", () => {
  install({ source, root, log });
  assert.equal(get("mods/relevo/lib/a.js"), "a1\n");
  assert.equal(has("mods/relevo/test/a.test.mjs"), false);
  assert.match(get("mods/relevo/config.js"), /personal/);
  assert.deepEqual(JSON.parse(get("keys.json")), { "layout:relevo": { "cmd-j": "relevo.next-waiting", "cmd-alt-p": "relevo.launch-personal" } });
  const manifest = readManifest(root);
  assert.equal(manifest.version, "1.2.3");
  assert.equal("mods/relevo/config.js" in manifest.files, false);
  assert.equal(Object.keys(manifest.files).length, 13);
  assert.match(lines.at(-1), /^Installed Relevo 1\.2\.3 in .*: 14 new, 2 keys\.$/);
});

test("a file one mod links from another is installed as a copy; a link out of the mods is left out", () => {
  put(base, "elsewhere.js", "not ours\n");
  fs.symlinkSync("../relevo/lib/a.js", path.join(source, "mods/relevo-spaces/a.js"));
  fs.symlinkSync(path.join(base, "elsewhere.js"), path.join(source, "mods/relevo-spaces/b.js"));
  install({ source, root, log });
  assert.equal(get("mods/relevo-spaces/a.js"), "a1\n");
  assert.ok(fs.lstatSync(path.join(root, "mods/relevo-spaces/a.js")).isFile());
  assert.equal(has("mods/relevo-spaces/b.js"), false);
  for (const link of ["relevo-spaces/trusted-git.js", "relevo-files/lib/trusted-git.js", "relevo-agents/lib/tasks.js", "relevo-spaces/lib/tasks.js", "relevo-files/lib/tasks.js", "relevo-spaces/lib/ended-shells.js", "relevo-tabs/lib/ended-shells.js"]) {
    assert.ok(fs.realpathSync(path.join(REPO, "mods", link)).endsWith(`mods/relevo/lib/${path.basename(link)}`));
  }
});

test("running it again changes nothing, and a dry run writes nothing at all", () => {
  install({ source, root, dry: true, log });
  assert.deepEqual(fs.readdirSync(root), []);
  assert.match(lines.at(-1), /^Would install/);
  install({ source, root });
  const before = fs.statSync(path.join(root, "mods/relevo/main.js")).mtimeMs;
  lines = []; install({ source, root, log });
  assert.deepEqual(lines, [`Installed Relevo 1.2.3 in ${root}: nothing to change.`]);
  assert.equal(fs.statSync(path.join(root, "mods/relevo/main.js")).mtimeMs, before);
  assert.equal(has("relevo-install/backups"), false);
});

test("an update replaces what was left as installed, keeps a changed file with the new one beside it, and removes what is no longer shipped", () => {
  install({ source, root });
  put(root, "mods/relevo/main.js", "// mine\n");
  put(root, "mods/relevo/config.js", "// my accounts\n");
  put(root, "mods/relevo/icons/me.png", "png");
  put(source, "mods/relevo/main.js", "// relevo v2\n");
  put(source, "mods/relevo/lib/a.js", "a2\n");
  put(source, "mods/relevo/config.js", "// a new example\n");
  fs.rmSync(path.join(source, "mods/relevo-tabs/main.js"));
  put(source, "mods/relevo/lib/b.js", "b\n");
  const { steps } = install({ source, root, log });
  assert.deepEqual(hows(steps), { "mods/relevo/main.js": "keep", "mods/relevo/lib/a.js": "update", "mods/relevo/lib/b.js": "new", "mods/relevo-tabs/main.js": "remove" });
  assert.equal(get("mods/relevo/main.js"), "// mine\n");
  assert.equal(get("mods/relevo/main.js.new"), "// relevo v2\n");
  assert.equal(get("mods/relevo/lib/a.js"), "a2\n");
  assert.equal(get("mods/relevo/config.js"), "// my accounts\n");
  assert.equal(get("mods/relevo/icons/me.png"), "png");
  assert.equal(has("mods/relevo-tabs/main.js"), false);
  const backup = path.join(root, "relevo-install/backups", fs.readdirSync(path.join(root, "relevo-install/backups"))[0]);
  assert.equal(fs.readFileSync(path.join(backup, "mods/relevo/lib/a.js"), "utf8"), "a1\n");
  assert.equal(fs.readFileSync(path.join(backup, "mods/relevo-tabs/main.js"), "utf8"), "// relevo-tabs v1\n");
  // Once merged and the .new deleted, the same version is not offered again; the next one is.
  fs.rmSync(path.join(root, "mods/relevo/main.js.new"));
  assert.deepEqual(hows(install({ source, root }).steps), { "mods/relevo/main.js": "stay" });
  assert.equal(has("mods/relevo/main.js.new"), false);
  put(source, "mods/relevo/main.js", "// relevo v3\n");
  install({ source, root });
  assert.equal(get("mods/relevo/main.js.new"), "// relevo v3\n");
});

test("files copied by hand before any record are replaced with a backup; a key or command already bound stays", () => {
  put(root, "mods/relevo/main.js", "// copied by hand, older\n");
  put(root, "keys.json", JSON.stringify({ global: { "cmd-k": "relevo.next-waiting" }, "layout:relevo": { "cmd-alt-p": "something.else" } }));
  const { steps } = install({ source, root, log });
  assert.equal(hows(steps)["mods/relevo/main.js"], "adopt");
  assert.equal(get("mods/relevo/main.js"), "// relevo v1\n");
  const stamp = fs.readdirSync(path.join(root, "relevo-install/backups"))[0];
  assert.equal(fs.readFileSync(path.join(root, "relevo-install/backups", stamp, "mods/relevo/main.js"), "utf8"), "// copied by hand, older\n");
  assert.deepEqual(JSON.parse(get("keys.json")), { global: { "cmd-k": "relevo.next-waiting" }, "layout:relevo": { "cmd-alt-p": "something.else" } });
  assert.ok(lines.some((l) => /cmd-alt-p \(relevo\.launch-personal\) not added/.test(l)));
});

test("a linked keys.json stays linked, and one that is not JSON is left alone", () => {
  put(base, "dotfiles/keys.json", "{}");
  fs.symlinkSync(path.join(base, "dotfiles/keys.json"), path.join(root, "keys.json"));
  install({ source, root });
  assert.equal(fs.lstatSync(path.join(root, "keys.json")).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(base, "dotfiles/keys.json"), "utf8"))["layout:relevo"]["cmd-j"], "relevo.next-waiting");
  fs.writeFileSync(path.join(base, "dotfiles/keys.json"), "// comments\n{}");
  install({ source, root, log });
  assert.equal(fs.readFileSync(path.join(base, "dotfiles/keys.json"), "utf8"), "// comments\n{}");
  assert.ok(lines.some((l) => /not plain JSON/.test(l)));
});

test("a checkout with nothing to install, or a Herdr folder that isn't there, fails and writes nothing", () => {
  fs.rmSync(path.join(source, "mods/relevo-files"), { recursive: true });
  assert.throws(() => plan(source, root), /not a Relevo checkout: mods\/relevo-files\/mod\.json is missing/);
  assert.equal(main(["install", "--source", source, "--root", root], { log, env: {} }), 1);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(main(["install", "--root", path.join(base, "nowhere")], { log, env: {} }), 1);
  assert.equal(main(["install", "--frob"], { log, env: {} }), 2);
  assert.equal(main(["nonsense"], { log, env: {} }), 2);
});

test("doctor passes a whole install and names what is missing, changed or waiting", () => {
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 1);
  assert.match(lines.at(-1), /^FAIL  Relevo is not installed/);
  install({ source, root });
  lines = [];
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 0);
  assert.deepEqual(lines, ["ok    13 files of Relevo 1.2.3", "ok    config.js is there", `ok    Runs use ${process.execPath}`]);
  assert.equal(get("relevo-install/node"), `${process.execPath}\n`);
  fs.rmSync(path.join(root, "mods/relevo/lib/a.js"));
  put(root, "mods/relevo/main.js", "// mine\n");
  put(root, "mods/relevo/main.js.new", "// theirs\n");
  put(source, "CHANGELOG.md", "## 1.3.0\n");
  lines = [];
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 1);
  assert.deepEqual(lines, ["FAIL  missing: mods/relevo/lib/a.js. Run install.", "warn  changed since install (kept as yours): mods/relevo/main.js",
    "warn  mods/relevo/main.js.new waits: merge it into your file, then delete it", "ok    config.js is there", `ok    Runs use ${process.execPath}`,
    "warn  installed 1.2.3, this checkout is 1.3.0: run install to update", "warn  the install is behind this checkout: 1 file differs. Run install to update"]);
});

test("doctor says when the install lags this checkout at the same version", () => {
  install({ source, root });
  put(source, "mods/relevo/main.js", "// merged after the install\n");
  put(source, "mods/relevo/lib/b.js", "// new\n");
  lines = [];
  doctor({ source, root, filesOnly: true, log });
  assert.ok(lines.includes("warn  the install is behind this checkout: 2 files differ. Run install to update"), lines.join("\n"));
  install({ source, root });
  lines = [];
  doctor({ source, root, filesOnly: true, log });
  assert.ok(!lines.some((l) => l.includes("behind")));
});

test("doctor checks the programs, the community mod and the keys", () => {
  install({ source, root });
  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  for (const name of ["git", "hc", "jq", "claude"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.join(root, "mods/issues"));
  fs.writeFileSync(path.join(root, "keys.json"), "{}");
  const result = doctor({ source, root, env: { PATH: bin, HOME: base }, log });
  assert.equal(result.failed, 1);
  assert.ok(lines.includes("FAIL  gh is not on PATH"));
  assert.ok(lines.includes("ok    mod issues") && lines.includes("ok    claude") && lines.includes("ok    hc"));
  assert.ok(lines.some((l) => /^warn  2 of Relevo's keys are not in keys\.json \(relevo\.next-waiting, relevo\.launch-personal\)/.test(l)));
});

test("doctor names the space-folders mod and how to set up an outdated hook", () => {
  put(source, "mods/relevo/hooks/relevo-labels.sh", 'echo "personal (.claude): outdated"; exit 1\n');
  install({ source, root });
  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "jq"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.join(root, "mods/space-folders"));
  doctor({ source, root, env: { PATH: `${bin}${path.delimiter}/bin${path.delimiter}/usr/bin`, HOME: base }, log });
  assert.ok(lines.includes(`warn  the space-folders mod is no longer needed: Spaces keeps the same folders. Remove ${path.join(root, "mods/space-folders")}`));
  const hook = path.join(root, "mods/relevo/hooks/relevo-labels.sh");
  assert.ok(lines.some((l) => l.startsWith("warn  the optional hook") && l.includes("personal (.claude): outdated") && l.endsWith(`To set it up: bash ${hook} --install (see hooks/HOOK.md)`)));
});

test("smoke records what it found, fails with nothing installed, and doctor asks for it after an update", async () => {
  const run = async (command, args) => ({ code: 0, stderr: "", stdout: {
    "herdr-app --version": "herdr-app 0.1.16\n", "hc --version": "hc 0.1.21\n", "herdr-app status": '{"errors":[]}',
    "hc ls": '{"terminals":[]}' }[`${command} ${args[0]}`] ?? "" });
  const empty = await smokeTest({ root, run, log });
  assert.equal(empty.failed, 1, "no mods: a failure, never an empty pass");
  assert.equal(JSON.parse(get("relevo-install/smoke.json")).passed, false);

  install({ source, root });
  lines = [];
  assert.equal((await smokeTest({ root, run, log })).failed, 0);
  assert.ok(lines.includes("ok    mod relevo-tabs loads") && lines.at(-1) === "Smoke passed.");
  assert.deepEqual(JSON.parse(get("relevo-install/smoke.json")), { ...JSON.parse(get("relevo-install/smoke.json")), app: "0.1.16", core: "0.1.21", passed: true });

  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  const version = (name, v) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} ${v}"\n`, { mode: 0o755 });
  version("herdr-app", "0.1.16"); version("hc", "0.1.21");
  lines = [];
  doctor({ source, root, env: { PATH: bin, HOME: base }, log });
  assert.ok(lines.includes("ok    smoke passed on herdr-app 0.1.16 / hc 0.1.21"));
  version("hc", "0.1.22");
  lines = [];
  doctor({ source, root, env: { PATH: bin, HOME: base }, log });
  assert.ok(lines.includes("warn  herdr-app 0.1.16 / hc 0.1.22 not smoke-tested yet: run smoke"));
});

test("--only hides the other panels in the installed layout, and later installs keep the choice", () => {
  const shipped = `${JSON.stringify({ id: "root", children: [{ id: "spaces" }, { id: "agents" }, { id: "tabs" }, { id: "files" }, { id: "inbox-button" }, { id: "inbox" }] }, null, 2)}\n`;
  put(source, "layouts/relevo.json", shipped);
  const hidden = () => JSON.parse(get("layouts/relevo.json")).children.filter((n) => n.hidden).map((n) => n.id);
  assert.equal(main(["install", "--only", "spaces,nope", "--source", source, "--root", root], { log }), 2);
  assert.ok(lines.at(-1).includes("unknown panel nope"));
  assert.equal(main(["install", "--only", "spaces,agents", "--source", source, "--root", root], { log }), 0);
  assert.deepEqual(hidden(), ["tabs", "files", "inbox-button", "inbox"]);
  assert.deepEqual(JSON.parse(get("relevo-install/panels.json")).on, ["spaces", "agents"]);
  assert.equal(install({ source, root }).count.update ?? 0, 0, "an update keeps the choice instead of showing everything");
  assert.deepEqual(hidden(), ["tabs", "files", "inbox-button", "inbox"]);
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 0);
  install({ source, root, panels: ["spaces", "agents", "tabs", "files", "reviews"] });
  assert.equal(get("layouts/relevo.json"), shipped, "every panel on is the shipped file again");
});

test("uninstall removes what it installed, keeps what the person changed and their config.js", () => {
  install({ source, root });
  put(root, "mods/relevo/main.js", "// mine\n");
  put(root, "mods/relevo/icons/me.png", "png");
  uninstall({ root, dry: true });
  assert.equal(has("mods/relevo-agents/main.js"), true);
  const { removed, kept } = uninstall({ root, log });
  assert.deepEqual({ removed, kept }, { removed: 12, kept: 1 });
  assert.equal(has("mods/relevo-agents"), false);
  assert.equal(get("mods/relevo/main.js"), "// mine\n");
  assert.equal(has("mods/relevo/config.js") && has("mods/relevo/icons/me.png") && has("keys.json"), true);
  assert.equal(has("mods/relevo/lib"), false);
  assert.throws(() => uninstall({ root }), /No install record/);
});

test("this checkout installs whole into a new folder, passes its doctor and uninstalls", () => {
  const run = (...args) => spawnSync(process.execPath, [path.join(REPO, "scripts/relevo.mjs"), ...args, "--root", root], { encoding: "utf8" });
  const dry = run("install", "--dry-run");
  assert.equal(dry.status, 0, dry.stdout);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(run("install").status, 0);
  assert.ok(has("mods/relevo/runtime/roles/reviewer.md") && has("mods/relevo/hooks/relevo-labels.sh") && has("layouts/relevo.json"));
  assert.equal(has("mods/relevo/test"), false);
  const check = run("doctor", "--files-only");
  assert.equal(check.status, 0, check.stdout);
  assert.equal(run("uninstall").status, 0);
  assert.equal(has("mods/relevo-tabs"), false);
});

test("a key still on the command Relevo gave it before moves to the new one; one the person rebound since stays", () => {
  const keys = (map) => put(source, "keys.json", JSON.stringify({ "layout:relevo": map }));
  put(root, "keys.json", JSON.stringify({ "layout:relevo": { "cmd-alt-3": "relevo.panel-inbox", "cmd-alt-4": "relevo.panel-issues" } }));
  keys({ "cmd-alt-3": "relevo.panel-reviews", "cmd-alt-4": "relevo.panel-runs", "cmd-alt-5": "relevo.panel-issues" });
  install({ source, root, log });
  assert.deepEqual(JSON.parse(get("keys.json"))["layout:relevo"], { "cmd-alt-3": "relevo.panel-reviews", "cmd-alt-4": "relevo.panel-runs", "cmd-alt-5": "relevo.panel-issues" });
  assert.ok(lines.includes("key    cmd-alt-4: relevo.panel-issues → relevo.panel-runs"));
  // With a record, only what Relevo itself installed moves.
  put(root, "keys.json", JSON.stringify({ "layout:relevo": { "cmd-alt-3": "relevo.panel-reviews", "cmd-alt-4": "relevo.panel-issues", "cmd-alt-5": "relevo.panel-runs" } }));
  keys({ "cmd-alt-3": "relevo.panel-prs", "cmd-alt-4": "relevo.panel-runs", "cmd-alt-5": "relevo.panel-issues" });
  install({ source, root });
  assert.deepEqual(JSON.parse(get("keys.json"))["layout:relevo"], { "cmd-alt-3": "relevo.panel-prs", "cmd-alt-4": "relevo.panel-issues", "cmd-alt-5": "relevo.panel-runs" });
});

test("doctor says when the node Runs use is gone", () => {
  install({ source, root });
  fs.writeFileSync(path.join(root, "relevo-install/node"), "/nowhere/node\n");
  lines = [];
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 1);
  assert.ok(lines.includes("FAIL  Runs use /nowhere/node, which is gone. Run install again."));
});

test("an install keeps the ten newest backups and leaves other folders there alone", () => {
  install({ source, root, log });
  const dir = path.join(root, "relevo-install/backups");
  for (let n = 0; n < 12; n++) fs.mkdirSync(path.join(dir, `2020-01-${String(n + 10).padStart(2, "0")}T00-00-00-000Z`), { recursive: true });
  fs.mkdirSync(path.join(dir, "mine"));
  put(source, "mods/relevo/lib/a.js", "a2\n");
  install({ source, root, log });
  const left = fs.readdirSync(dir).sort();
  assert.equal(left.length, 11);
  assert.ok(left.includes("mine"));
  assert.ok(!left.includes("2020-01-10T00-00-00-000Z") && !left.includes("2020-01-12T00-00-00-000Z") && left.includes("2020-01-13T00-00-00-000Z"));
  assert.ok(left.some((name) => name.startsWith(new Date().toISOString().slice(0, 4))), "this install's backup is kept");
});

// A stand-in coordinator: a process whose command line reads like the installed one serving this folder.
function coordinator(tasks) {
  const args = ["-e", "setInterval(() => {}, 1000)", path.join(root, "mods/relevo/runtime/cli.mjs"), "--home", root, "serve"];
  const child = spawn(process.execPath, args, { stdio: "ignore" });
  child.commandLine = [process.execPath, ...args].join(" ");
  standIns.push(child);
  put(root, "relevo-workflow/engine.lock/owner.json", JSON.stringify({ pid: child.pid, token: "t" }));
  put(root, "relevo-workflow/state.json", JSON.stringify({ tasks }));
  return { child, gone: new Promise((resolve) => child.on("exit", (_code, signal) => resolve(signal))) };
}

test("an update of the runs code stops an idle coordinator and leaves a busy one to finish", { timeout: 10000 }, async () => {
  const ps = (pid) => standIns.find((c) => c.pid === pid && c.exitCode === null && c.signalCode === null)?.commandLine ?? "";
  install({ source, root, log, coordinator: { ps } });
  const idle = coordinator([{ state: "accepted", attempts: [{ state: "done" }] }]);
  await wait(200);
  put(source, "mods/relevo/lib/a.js", "a2\n");
  install({ source, root, log, coordinator: { ps } });
  assert.equal(await idle.gone, "SIGTERM");
  assert.ok(lines.some((l) => /stopped the idle Runs coordinator/.test(l)));
  const busy = coordinator([{ state: "running", attempts: [{ state: "running" }] }]);
  await wait(200);
  put(source, "mods/relevo/lib/a.js", "a3\n");
  install({ source, root, log, coordinator: { ps } });
  await wait(200);
  assert.equal(busy.child.exitCode, null, "a coordinator with a run open keeps running");
  assert.ok(lines.some((l) => /keeps the previous version/.test(l)));
  const other = coordinator([]);
  await wait(200);
  put(source, "mods/relevo/main.js", "// relevo v2\n");
  install({ source, root, log, coordinator: { ps } });
  await wait(200);
  assert.equal(other.child.exitCode, null, "an update outside the runs code leaves it alone");
});

test("uninstall rejects manifest paths escaping the app root", () => {
  const outside = path.join(path.dirname(root), `outside-${process.pid}.txt`);
  fs.writeFileSync(outside, "keep");
  put(root, "relevo-install/installed.json", JSON.stringify({
    version: "0.1.0", files: { [`../${path.basename(outside)}`]: "deadbeef" },
  }));
  assert.throws(() => uninstall({ root }), /Unsafe path/);
  assert.equal(fs.existsSync(outside), true);
  fs.rmSync(outside, { force: true });
});

test("parseNodeVersion parses release and prerelease versions and rejects invalid input", () => {
  assert.deepEqual(parseNodeVersion("26"), { major: 26, minor: 0, patch: 0, pre: null, text: "26" });
  assert.deepEqual(parseNodeVersion("26.15"), { major: 26, minor: 15, patch: 0, pre: null, text: "26.15" });
  assert.deepEqual(parseNodeVersion("26.15.1"), { major: 26, minor: 15, patch: 1, pre: null, text: "26.15.1" });
  assert.deepEqual(parseNodeVersion("v26.15.1"), { major: 26, minor: 15, patch: 1, pre: null, text: "26.15.1" });
  assert.deepEqual(parseNodeVersion("v26.15.1+build.1"), { major: 26, minor: 15, patch: 1, pre: null, text: "26.15.1" });
  assert.deepEqual(parseNodeVersion("27.0.0-alpha.0.4.0"), { major: 27, minor: 0, patch: 0, pre: "alpha.0.4.0", text: "27.0.0-alpha.0.4.0" });
  for (const bad of ["", null, undefined, 123, "lts/*", "26.15.1-", "26.15.1-alpha..0", "abc"]) {
    assert.equal(parseNodeVersion(bad), null, `expected null for ${String(bad)}`);
  }
});

test("compareNodeVersion orders releases and prereleases per SemVer and throws on invalid input", () => {
  assert.equal(compareNodeVersion("26.15.0", "26.15.1"), -1);
  assert.equal(compareNodeVersion("26.15.1", "26.16.0"), -1);
  assert.equal(compareNodeVersion("26.15.1", "v26.15.1"), 0);
  assert.equal(compareNodeVersion("26.15.1-rc.0", "26.15.1"), -1);
  assert.equal(compareNodeVersion("26.15.1", "26.15.1-rc.0"), 1);
  assert.equal(compareNodeVersion("27.0.0-alpha.0.3.0", "27.0.0-alpha.0.4.0"), -1);
  assert.equal(compareNodeVersion("27.0.0-alpha.0.4.0", "27.0.0-alpha.0.10.0"), -1);
  for (const bad of ["lts/*", null, ""]) {
    assert.throws(() => compareNodeVersion(bad, "26.15.1"), TypeError);
    assert.throws(() => compareNodeVersion("26.15.1", bad), TypeError);
  }
});

test("minNodeVersion enforces MIN_NODE floor and respects higher .nvmrc values without NaN", () => {
  assert.equal(minNodeVersion(source), MIN_NODE);
  put(source, ".nvmrc", "26\n");
  assert.equal(minNodeVersion(source), "26.15.1");
  put(source, ".nvmrc", "26.15.1\n");
  assert.equal(minNodeVersion(source), "26.15.1");
  put(source, ".nvmrc", "26.16.0\n");
  assert.equal(minNodeVersion(source), "26.16.0");
  put(source, ".nvmrc", "28\n");
  assert.equal(minNodeVersion(source), "28");
  put(source, ".nvmrc", "lts/*\n");
  assert.equal(minNodeVersion(source), "26.15.1");
});

test("checkNodeVersion flags CVE-2026-143945, handles Node 27 prereleases fail-closed, and respects .nvmrc", () => {
  for (const vuln of ["26.0.0", "26.15.0", "26.15.1-rc.0", "27.0.0-alpha.0.3.0"]) {
    const r = checkNodeVersion(vuln, { source });
    assert.equal(r.ok, false, vuln);
    assert.equal(r.cve, "CVE-2026-143945", vuln);
    assert.match(r.reason, /CVE-2026-143945/);
  }
  const nightly = checkNodeVersion("27.0.0-nightly20261210", { source });
  assert.equal(nightly.ok, false);
  assert.equal(nightly.cve, "CVE-2026-143945");
  assert.match(nightly.reason, /cannot confirm the fix/);

  const old = checkNodeVersion("24.11.0", { source });
  assert.equal(old.ok, false);
  assert.equal(old.cve, null);
  assert.match(old.reason, /26\.15\.1/);

  for (const safe of ["26.15.1", "26.16.0", "27.0.0-alpha.0.4.0", "27.0.0-beta.0", "27.0.0"]) {
    const r = checkNodeVersion(safe, { source });
    assert.equal(r.ok, true, safe);
  }

  put(source, ".nvmrc", "27\n");
  assert.equal(checkNodeVersion("27.0.0-rc.0", { source }).ok, false);

  put(source, ".nvmrc", "28\n");
  const a3 = checkNodeVersion("27.0.0-alpha.0.3.0", { source });
  assert.equal(a3.ok, false);
  assert.equal(a3.cve, "CVE-2026-143945");
  assert.match(a3.reason, />= 28/);
  assert.doesNotMatch(a3.reason, /Node 26 LTS/);

  const a4 = checkNodeVersion("27.0.0-alpha.0.4.0", { source });
  assert.equal(a4.ok, false);
  assert.equal(a4.cve, null);
  assert.match(a4.reason, />= 28/);
  assert.doesNotMatch(a4.reason, /Node 26 LTS/);
});

test("install rejects vulnerable Node before writing anything, including on dry-run", () => {
  assert.throws(() => install({ source, root, nodeVersion: "26.15.0", log }), /CVE-2026-143945.*26\.15\.1/);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.throws(() => install({ source, root, dry: true, nodeVersion: "26.15.0", log }), /CVE-2026-143945.*26\.15\.1/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("main install enforces .nvmrc floor on normal and dry-run invocations", () => {
  put(source, ".nvmrc", "99.0.0\n");
  assert.equal(main(["install", "--source", source, "--root", root], { log, env: {} }), 1);
  assert.ok(lines.some((l) => l.includes("99.0.0")), lines.join("\n"));
  assert.deepEqual(fs.readdirSync(root), []);
  lines = [];
  assert.equal(main(["install", "--dry-run", "--source", source, "--root", root], { log, env: {} }), 1);
  assert.ok(lines.some((l) => l.includes("99.0.0")), lines.join("\n"));
  assert.deepEqual(fs.readdirSync(root), []);
});

test("main doctor enforces .nvmrc floor and exits 1", () => {
  install({ source, root });
  put(source, ".nvmrc", "99.0.0\n");
  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  for (const name of ["git", "gh", "hc", "jq", "claude"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.join(root, "mods/issues"));
  lines = [];
  assert.equal(main(["doctor", "--source", source, "--root", root], { log, env: { PATH: bin, HOME: base } }), 1);
  assert.ok(lines.some((l) => l.startsWith("FAIL  ") && l.includes("99.0.0")), lines.join("\n"));
});

test("node-only reinstall stops an idle coordinator, leaves a busy one, logs restart reminder, and handles stale coordinators", { timeout: 10000 }, async () => {
  const ps = (pid) => standIns.find((c) => c.pid === pid && c.exitCode === null && c.signalCode === null)?.commandLine ?? "";
  install({ source, root, nodeVersion: "26.15.1", coordinator: { ps } });
  assert.equal(readManifest(root).nodeVersion, "26.15.1");

  // Dry-run after nodeVersion upgrade reports node update and writes nothing.
  lines = [];
  install({ source, root, dry: true, log, nodeVersion: "26.16.0", coordinator: { ps } });
  assert.ok(lines.some((l) => l.startsWith("node   ") && l.includes("Node 26.16.0")), lines.join("\n"));
  assert.match(lines.at(-1), /: node\.$/);
  assert.equal(readManifest(root).nodeVersion, "26.15.1");

  // Real reinstall after nodeVersion upgrade stops idle coordinator and reminds to restart Herdr/Glance.
  const idle = coordinator([{ state: "accepted", attempts: [{ state: "done" }] }]);
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  assert.equal(await idle.gone, "SIGTERM");
  assert.equal(readManifest(root).nodeVersion, "26.16.0");
  assert.ok(lines.some((l) => l.includes("restart Herdr") && l.includes("Glance")), lines.join("\n"));
  assert.match(lines.at(-1), /: node\.$/);

  // Changing pinned node path with a busy coordinator leaves it running and still logs node update.
  fs.writeFileSync(path.join(root, "relevo-install/node"), "/old/node/bin/node\n");
  const busy = coordinator([{ state: "running", attempts: [{ state: "running" }] }]);
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  await wait(200);
  assert.equal(busy.child.exitCode, null);
  assert.ok(lines.some((l) => /keeps the previous version/.test(l)));
  assert.match(lines.at(-1), /: node\.$/);

  // Manifest missing nodeVersion triggers node update and stops idle coordinator.
  const legacy = readManifest(root);
  delete legacy.nodeVersion;
  fs.writeFileSync(path.join(root, "relevo-install/installed.json"), `${JSON.stringify(legacy, null, 2)}\n`);
  const idleLegacy = coordinator([]);
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  assert.equal(await idleLegacy.gone, "SIGTERM");
  assert.match(lines.at(-1), /: node\.$/);

  // Deleted pin on an existing install triggers node update.
  fs.rmSync(path.join(root, "relevo-install/node"));
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  assert.equal(get("relevo-install/node"), `${process.execPath}\n`);
  assert.match(lines.at(-1), /: node\.$/);

  // Unchanged pin and manifest, but idle coordinator running on a different Node path is stopped.
  const stale = coordinator([]);
  stale.child.commandLine = stale.child.commandLine.replace(process.execPath, "/old/node/bin/node");
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  assert.equal(await stale.gone, "SIGTERM");
  assert.ok(lines.some((l) => /stopped the idle Runs coordinator/.test(l)));

  // Unchanged pin and manifest with idle coordinator already on process.execPath logs nothing extra and leaves it alone.
  const current = coordinator([]);
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  await wait(200);
  assert.equal(current.child.exitCode, null);
  assert.deepEqual(lines, [`Installed Relevo 1.2.3 in ${root}: nothing to change.`]);
});

test("doctor checks shell Node version and probes the pinned node binary with one definitive line", () => {
  install({ source, root });
  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  for (const name of ["git", "gh", "hc", "jq", "claude"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const env = { PATH: bin, HOME: base };

  // Shell node check (host-independent via probeNode).
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.0", probeNode: () => "v26.16.0" }).failed, 1);
  assert.ok(lines.some((l) => l.startsWith("FAIL  ") && l.includes("CVE-2026-143945") && l.includes("26.15.1")), lines.join("\n"));

  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1", probeNode: () => "v26.15.1" }).failed, 0);
  assert.ok(lines.includes("ok    node 26.15.1"));

  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.16.0", probeNode: () => "v26.16.0" }).failed, 0);
  assert.ok(lines.includes("ok    node 26.16.0"));

  // Real executable stubs pinned in relevo-install/node.
  const stub = path.join(base, "node-stub");
  const setStub = (body) => {
    fs.writeFileSync(stub, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, "relevo-install/node"), `${stub}\n`);
  };
  const runsUseLines = () => lines.filter((l) => l.includes(`Runs use ${stub}`));

  // Vulnerable pinned stub while shell is 26.15.1 -> single FAIL line, no contradictory ok line.
  setStub("echo v26.15.0");
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 1);
  assert.equal(runsUseLines().length, 1, lines.join("\n"));
  assert.match(runsUseLines()[0], /^FAIL  .*CVE-2026-143945.*26\.15\.1.*run install to update/);

  // Vulnerable pinned stub while shell is also 26.15.0 -> advises upgrading Node.js and running install.
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.0" }).failed, 2);
  assert.equal(runsUseLines().length, 1, lines.join("\n"));
  assert.match(runsUseLines()[0], /^FAIL  .*CVE-2026-143945.*upgrade Node\.js and run install/);

  // Safe pinned stub behind shell 26.16.0 -> single warn line, does not fail.
  setStub("echo v26.15.1");
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.16.0" }).failed, 0);
  assert.equal(runsUseLines().length, 1, lines.join("\n"));
  assert.match(runsUseLines()[0], /^warn  .*Node 26\.15\.1.*Node 26\.16\.0.*run install to update/);

  // Broken stub (non-zero exit) -> single FAIL line.
  setStub("exit 1");
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 1);
  assert.equal(runsUseLines().length, 1, lines.join("\n"));
  assert.match(runsUseLines()[0], /^FAIL  .*did not report a Node\.js version/);

  // Garbage stdout stub -> single FAIL line.
  setStub("echo not-a-version");
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 1);
  assert.equal(runsUseLines().length, 1, lines.join("\n"));
  assert.match(runsUseLines()[0], /^FAIL  .*did not report a Node\.js version/);

  // Matching safe stub -> single ok line with version.
  setStub("echo v26.15.1");
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 0);
  assert.equal(runsUseLines().length, 1, lines.join("\n"));
  assert.equal(runsUseLines()[0], `ok    Runs use ${stub} (Node 26.15.1)`);
});

test("checkNodeVersion fails closed on non-numeric 27.0.0-alpha.* prereleases", () => {
  for (const sneaky of ["27.0.0-alpha.nightly20261210", "27.0.0-alpha.0.3-pre", "27.0.0-alpha.0.4-rc1"]) {
    const r = checkNodeVersion(sneaky, { source });
    assert.equal(r.ok, false, sneaky);
    assert.equal(r.cve, "CVE-2026-143945", sneaky);
    assert.match(r.reason, /cannot confirm the fix/, sneaky);
  }
});

test("doctor rejects relative paths, directories, and loose/multi-line node -v output for pinned node", () => {
  install({ source, root });
  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  for (const name of ["git", "gh", "hc", "jq", "claude"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const env = { PATH: bin, HOME: base };

  // Directory path fails both --files-only and full doctor.
  const dirPin = path.join(base, "node-dir");
  fs.mkdirSync(dirPin);
  fs.writeFileSync(path.join(root, "relevo-install/node"), `${dirPin}\n`);
  lines = [];
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 1);
  assert.ok(lines.some((l) => l.startsWith("FAIL  ") && l.includes(dirPin)), lines.join("\n"));
  lines = [];
  assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 1);
  assert.ok(!lines.some((l) => l.startsWith("ok    Runs use ")), lines.join("\n"));

  // Relative path fails even if an entry with that name exists in cwd and a fake `node` is on PATH.
  fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\necho v26.15.1\n", { mode: 0o755 });
  const relDir = path.join(base, "cwd"); fs.mkdirSync(relDir);
  fs.mkdirSync(path.join(relDir, "node"));
  fs.writeFileSync(path.join(root, "relevo-install/node"), "node\n");
  const prevCwd = process.cwd();
  try {
    process.chdir(relDir);
    lines = [];
    assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 1);
    assert.ok(lines.some((l) => l.startsWith("FAIL  ") && l.includes("not an absolute path")), lines.join("\n"));
    lines = [];
    assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 1);
    assert.ok(lines.some((l) => l.startsWith("FAIL  ") && l.includes("not an absolute path")), lines.join("\n"));
    assert.ok(!lines.some((l) => l.startsWith("ok    Runs use ")), lines.join("\n"));
  } finally {
    process.chdir(prevCwd);
  }

  // Multi-line or major-only stdout from pinned binary is rejected.
  const stub = path.join(base, "loose-stub");
  for (const script of ["printf '27\\nnot-node\\n'", "echo 27", "printf 'v26.15.1\\nextra\\n'"]) {
    fs.writeFileSync(stub, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, "relevo-install/node"), `${stub}\n`);
    lines = [];
    assert.equal(doctor({ source, root, env, log, nodeVersion: "26.15.1" }).failed, 1, script);
    assert.ok(lines.some((l) => l.startsWith("FAIL  ") && l.includes("did not report a Node.js version")), `${script}\n${lines.join("\n")}`);
  }
});

test("in-place Node upgrade stops a previously busy coordinator once idle, and space-prefixed paths do not false-match", { timeout: 10000 }, async () => {
  const ps = (pid) => standIns.find((c) => c.pid === pid && c.exitCode === null && c.signalCode === null)?.commandLine ?? "";
  install({ source, root, nodeVersion: "26.15.1", coordinator: { ps } });

  // Busy coordinator at process.execPath during in-place upgrade -> recorded as staleCoordinator.
  const busy = coordinator([{ state: "running", attempts: [{ state: "running" }] }]);
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  await wait(200);
  assert.equal(busy.child.exitCode, null);
  assert.equal(readManifest(root).staleCoordinator?.pid, busy.child.pid);

  // Same coordinator becomes idle -> second install stops it even though process.execPath and nodeVersion now match.
  put(root, "relevo-workflow/state.json", JSON.stringify({ tasks: [] }));
  lines = [];
  install({ source, root, log, nodeVersion: "26.16.0", coordinator: { ps } });
  assert.equal(await busy.gone, "SIGTERM");
  assert.equal(readManifest(root).staleCoordinator, undefined);
  assert.ok(lines.some((l) => /stopped the idle Runs coordinator/.test(l)));

  // Space-prefix path does not false-match onlyIfDifferentNode.
  const cli = path.join(root, "mods/relevo/runtime/cli.mjs");
  const spaced = coordinator([]);
  spaced.child.commandLine = `/opt/node 26.15.0/bin/node ${cli} --home ${root} serve`;
  await wait(200);
  assert.equal(stopIdleCoordinator(root, { ps, onlyIfDifferentNode: "/opt/node" }), "stopped");
  assert.equal(await spaced.gone, "SIGTERM");

  // Exact match with spaces in path is left alone.
  const exactSpaced = coordinator([]);
  exactSpaced.child.commandLine = `/opt/node 26.15.1/bin/node ${cli} --home ${root} serve`;
  await wait(200);
  assert.equal(stopIdleCoordinator(root, { ps, onlyIfDifferentNode: "/opt/node 26.15.1/bin/node" }), "none");
  assert.equal(exactSpaced.child.exitCode, null);
});

test("oversized numeric versions do not crash or break compareNodeVersion antisymmetry", () => {
  const huge = "9".repeat(309);
  assert.equal(parseNodeVersion(huge), null);
  const res = checkNodeVersion(huge, { source });
  assert.equal(res.ok, false);
  assert.equal(res.version, null);
  put(source, ".nvmrc", `${huge}\n`);
  assert.equal(minNodeVersion(source), MIN_NODE);

  const a = `26.15.1-${"2".repeat(309)}`;
  const b = `26.15.1-${"3".repeat(309)}`;
  assert.equal(compareNodeVersion(a, b), -1);
  assert.equal(compareNodeVersion(b, a), 1);
  assert.equal(compareNodeVersion(a, a), 0);
});
