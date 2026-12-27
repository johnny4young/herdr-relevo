// The installer against throwaway Herdr folders and a small copy of a checkout. Nothing here touches the real home.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { install, uninstall, doctor, plan, readManifest, main, smokeTest } from "../relevo.mjs";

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

function setupDoctorBin(names) {
  const bin = path.join(base, "bin");
  fs.rmSync(bin, { recursive: true, force: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return bin;
}

test("doctor warns on Codex Intel Mac EOL (darwin x64) unless codex is absent or USE_CODEX is false", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const bin = setupDoctorBin(["git", "gh", "hc", "jq", "codex"]);
  const baseEnv = { PATH: bin, HOME: base };

  // Default (omitted USE_CODEX) on darwin x64 emits non-blocking warn.
  lines = [];
  assert.equal(doctor({ source, root, env: baseEnv, platform: "darwin", arch: "x64", log }).failed, 0);
  const eolLine = lines.find((l) => l.startsWith("warn  ") && l.includes("2027-01-15"));
  assert.ok(eolLine, lines.join("\n"));
  assert.match(eolLine, /x64|x86_64|Intel Mac/i);
  assert.match(eolLine, /Rosetta|arm64/i);

  // Explicit USE_CODEX = true and commented-out USE_CODEX = false both warn.
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal" }];\n// export const USE_CODEX = false;\n');
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "x64", log });
  assert.ok(lines.some((l) => l.startsWith("warn  ") && l.includes("2027-01-15")), lines.join("\n"));

  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal" }];\nexport const USE_CODEX = true;\n');
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "x64", log });
  assert.ok(lines.some((l) => l.startsWith("warn  ") && l.includes("2027-01-15")), lines.join("\n"));

  // USE_CODEX = false suppresses the warning.
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal" }];\nexport const USE_CODEX = false;\n');
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "x64", log });
  assert.ok(!lines.some((l) => l.includes("2027-01-15")), lines.join("\n"));

  // Absent codex on PATH suppresses the warning.
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal" }];\nexport const USE_CODEX = true;\n');
  const noCodexBin = setupDoctorBin(["git", "gh", "hc", "jq", "claude"]);
  lines = [];
  doctor({ source, root, env: { PATH: noCodexBin, HOME: base }, platform: "darwin", arch: "x64", log });
  assert.ok(!lines.some((l) => l.includes("2027-01-15")), lines.join("\n"));

  // Non-x64 macOS and non-Darwin platforms do not trigger the warning.
  const codexBin = setupDoctorBin(["git", "gh", "hc", "jq", "codex"]);
  for (const [platform, arch] of [["darwin", "arm64"], ["linux", "x64"]]) {
    lines = [];
    doctor({ source, root, env: { PATH: codexBin, HOME: base }, platform, arch, log });
    assert.ok(!lines.some((l) => l.includes("2027-01-15")), `${platform}/${arch}: ${lines.join("\n")}`);
  }
});

test("doctor warns on unpinned Claude opus alias in DEEP_REVIEW and respects env, launcher and settings.json pins", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const bin = setupDoctorBin(["git", "gh", "hc", "jq", "claude"]);
  const baseEnv = { PATH: bin, HOME: base };
  const hasOpusWarn = () => lines.some((l) => l.startsWith("warn  ") && l.includes("Opus 5.6") && l.includes("ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5-5") && /ZDR|30-day/i.test(l));

  // Omitted DEEP_REVIEW falls back to DEFAULT_DEEP_REVIEW (uses "opus") -> warns, non-blocking.
  lines = [];
  assert.equal(doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log }).failed, 0);
  assert.ok(hasOpusWarn(), lines.join("\n"));

  // Explicit "opus" and "opus[1m]" both warn; comment and "https://" in launcher do not confuse parsing.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "https://example.test claude", claudeDir: ".claude" }];',
    '// export const DEEP_REVIEW = [{ account: "repo", model: "sonnet", effort: "high" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus[1m]", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(hasOpusWarn(), lines.join("\n"));

  // Global env pin suppresses warning (for both claude-opus-5-5 and claude-opus-5-6).
  for (const pin of ["claude-opus-5-5", "claude-opus-5-6"]) {
    lines = [];
    doctor({ source, root, env: { ...baseEnv, ANTHROPIC_DEFAULT_OPUS_MODEL: pin }, platform: "darwin", arch: "arm64", log });
    assert.ok(!hasOpusWarn(), `pin=${pin}: ${lines.join("\n")}`);
  }

  // Empty env pin does NOT suppress warning.
  lines = [];
  doctor({ source, root, env: { ...baseEnv, ANTHROPIC_DEFAULT_OPUS_MODEL: "   " }, platform: "darwin", arch: "arm64", log });
  assert.ok(hasOpusWarn(), lines.join("\n"));

  // Account launcher pin suppresses warning, while empty launcher assignment does not.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "ANTHROPIC_DEFAULT_OPUS_MODEL= claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(hasOpusWarn(), lines.join("\n"));

  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5-5 claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasOpusWarn(), lines.join("\n"));

  // Explicit pinned model IDs or sonnet do not warn.
  for (const model of ["claude-opus-5-5", "claude-opus-5-6", "sonnet"]) {
    put(root, "mods/relevo/config.js", [
      'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude" }];',
      `export const DEEP_REVIEW = [{ account: "repo", model: "${model}", effort: "high" }];`,
    ].join("\n"));
    lines = [];
    doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
    assert.ok(!hasOpusWarn(), `model=${model}: ${lines.join("\n")}`);
  }

  // Multi-account "repo" requires pinning across every Claude account; named account checks only itself.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [',
    '  { key: "personal", launcher: "claude", claudeDir: ".claude" },',
    '  { key: "work", launcher: "CLAUDE_CONFIG_DIR=$HOME/.claude-work claude", claudeDir: ".claude-work" },',
    '];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  put(base, ".claude/settings.json", JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" } }));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(hasOpusWarn(), "work is unpinned so repo still warns");

  // Named account "work" still warns while unpinned, but "personal" does not.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [',
    '  { key: "personal", launcher: "claude", claudeDir: ".claude" },',
    '  { key: "work", launcher: "CLAUDE_CONFIG_DIR=$HOME/.claude-work claude", claudeDir: ".claude-work" },',
    '];',
    'export const DEEP_REVIEW = [{ account: "personal", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasOpusWarn(), "personal is pinned via settings.json");

  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [',
    '  { key: "personal", launcher: "claude", claudeDir: ".claude" },',
    '  { key: "work", launcher: "CLAUDE_CONFIG_DIR=$HOME/.claude-work claude", claudeDir: ".claude-work" },',
    '];',
    'export const DEEP_REVIEW = [{ account: "work", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(hasOpusWarn(), "work is not pinned yet");

  // Once work also pins in settings.json, both "work" and "repo" are clean.
  put(base, ".claude-work/settings.json", JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" } }));
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [',
    '  { key: "personal", launcher: "claude", claudeDir: ".claude" },',
    '  { key: "work", launcher: "CLAUDE_CONFIG_DIR=$HOME/.claude-work claude", claudeDir: ".claude-work" },',
    '];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasOpusWarn(), "both personal and work are pinned");

  // Non-Claude reviewer or absent claude binary suppresses the warning.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude-missing" }];',
    'export const DEEP_REVIEW = [{ account: "codex", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasOpusWarn(), "codex reviewer does not trigger Claude Opus warning");

  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude-missing" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  const noClaudeBin = setupDoctorBin(["git", "gh", "hc", "jq", "codex"]);
  lines = [];
  doctor({ source, root, env: { PATH: noClaudeBin, HOME: base }, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasOpusWarn(), "no claude on PATH suppresses warning");
});

test("doctor warns when a Claude reviewer in DEEP_REVIEW omits effort", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const bin = setupDoctorBin(["git", "gh", "hc", "jq", "claude"]);
  const baseEnv = { PATH: bin, HOME: base };
  const hasEffortWarn = () => lines.some((l) => l.startsWith("warn  ") && l.includes("effort") && l.includes("medium") && l.includes("2.1.354"));

  // Missing effort field on Claude reviewer -> warns, non-blocking.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "sonnet" }];',
  ].join("\n"));
  lines = [];
  assert.equal(doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log }).failed, 0);
  assert.ok(hasEffortWarn(), lines.join("\n"));

  // Empty effort string on Claude reviewer -> warns.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "claude-opus-5-5", effort: "" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(hasEffortWarn(), lines.join("\n"));

  // Explicit effort set -> no warning.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "sonnet", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasEffortWarn(), lines.join("\n"));

  // Codex reviewer without effort -> no Claude effort warning.
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "codex", model: "" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
  assert.ok(!hasEffortWarn(), lines.join("\n"));

  // Empty DEEP_REVIEW, non-literal JS expressions, and malformed settings.json never throw or false-positive.
  for (const snippet of [
    'export const DEEP_REVIEW = [];',
    'export const DEEP_REVIEW = buildReviewers();',
    'export const DEEP_REVIEW = [...baseReviewers];',
  ]) {
    put(root, "mods/relevo/config.js", `export const ACCOUNTS = [{ key: "personal", claudeDir: ".claude" }];\n${snippet}\n`);
    lines = [];
    doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
    assert.ok(!hasEffortWarn(), snippet);
    assert.ok(!lines.some((l) => l.includes("Opus 5.6")), snippet);
  }

  put(base, ".claude/settings.json", "{ not valid json");
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude", claudeDir: ".claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  assert.equal(doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log }).failed, 0);
  assert.ok(lines.some((l) => l.startsWith("warn  ") && l.includes("Opus 5.6")));

  // CLAUDE_CONFIG_DIR fallback when claudeDir is omitted.
  const customDir = path.join(base, "custom-claude");
  put(base, "custom-claude/settings.json", JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" } }));
  put(root, "mods/relevo/config.js", [
    'export const ACCOUNTS = [{ key: "personal", launcher: "claude" }];',
    'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
  ].join("\n"));
  lines = [];
  doctor({ source, root, env: { ...baseEnv, CLAUDE_CONFIG_DIR: customDir }, platform: "darwin", arch: "arm64", log });
  assert.ok(!lines.some((l) => l.includes("Opus 5.6")), lines.join("\n"));
});

test("doctor bails out cleanly on dynamic ACCOUNTS export", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const bin = setupDoctorBin(["git", "gh", "hc", "jq", "claude"]);
  const baseEnv = { PATH: bin, HOME: base };

  // Dynamic/non-literal ACCOUNTS export bails out cleanly without false-positive Opus or effort warnings.
  for (const accountsSnippet of [
    "export const ACCOUNTS = buildAccounts();",
    "export const ACCOUNTS = [...baseAccounts];",
  ]) {
    put(root, "mods/relevo/config.js", [
      accountsSnippet,
      'export const DEEP_REVIEW = [{ account: "repo", model: "opus" }];',
    ].join("\n"));
    lines = [];
    doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
    assert.ok(!lines.some((l) => l.includes("Opus 5.6")), `${accountsSnippet}: ${lines.join("\n")}`);
    assert.ok(!lines.some((l) => l.includes("effort") && l.includes("medium")), `${accountsSnippet}: ${lines.join("\n")}`);
  }
});

test("doctor treats dynamic launcher or claudeDir as indeterminate for Opus pin check", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"));
  const bin = setupDoctorBin(["git", "gh", "hc", "jq", "claude"]);
  const baseEnv = { PATH: bin, HOME: base };

  // Dynamic launcher (template interpolation) or dynamic claudeDir (identifier) bails out of Opus pin check cleanly.
  for (const acct of [
    '{ key: "personal", launcher: `ANTHROPIC_DEFAULT_OPUS_MODEL=${MODEL} claude`, claudeDir: ".claude-missing" }',
    '{ key: "personal", launcher: "claude", claudeDir: WORK_CLAUDE_DIR }',
  ]) {
    put(root, "mods/relevo/config.js", [
      `export const ACCOUNTS = [${acct}];`,
      'export const DEEP_REVIEW = [{ account: "repo", model: "opus", effort: "high" }];',
    ].join("\n"));
    lines = [];
    doctor({ source, root, env: baseEnv, platform: "darwin", arch: "arm64", log });
    assert.ok(!lines.some((l) => l.includes("Opus 5.6")), `${acct}: ${lines.join("\n")}`);
  }
});
