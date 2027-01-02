// The installer against throwaway Herdr folders and a small copy of a checkout. Nothing here touches the real home.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { install, uninstall, doctor, plan, readManifest, main, smokeTest, nodeProblem, versionOf, stableNodePath } from "../relevo.mjs";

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
  assert.equal("homebrew" in manifest, false);
  assert.equal("mods/relevo/config.js" in manifest.files, false);
  assert.equal(Object.keys(manifest.files).length, 13);
  assert.match(lines.at(-1), /^Installed Relevo 1\.2\.3 in .*: 14 new, 2 keys\.$/);
});

test("an install from Homebrew records its prefix; a release over it keeps it and a clone ends it", () => {
  const keg = path.join(base, "brew/Cellar/relevo/1.2.3/libexec");
  fs.cpSync(source, keg, { recursive: true });
  install({ source: keg, root, log });
  assert.equal(readManifest(root).homebrew, path.join(base, "brew"));
  install({ source, root, log });
  assert.equal(readManifest(root).homebrew, path.join(base, "brew"));
  put(source, ".git", "gitdir: elsewhere\n");
  install({ source, root, log });
  assert.equal("homebrew" in readManifest(root), false);
});

test("a file one mod links from another is installed as a copy; a link out of the mods is left out", () => {
  put(base, "elsewhere.js", "not ours\n");
  fs.symlinkSync("../relevo/lib/a.js", path.join(source, "mods/relevo-spaces/a.js"));
  fs.symlinkSync(path.join(base, "elsewhere.js"), path.join(source, "mods/relevo-spaces/b.js"));
  install({ source, root, log });
  assert.equal(get("mods/relevo-spaces/a.js"), "a1\n");
  assert.ok(fs.lstatSync(path.join(root, "mods/relevo-spaces/a.js")).isFile());
  assert.equal(has("mods/relevo-spaces/b.js"), false);
  for (const link of [
    "relevo-spaces/trusted-git.js", "relevo-files/lib/trusted-git.js",
    "relevo-agents/lib/tasks.js", "relevo-spaces/lib/tasks.js", "relevo-files/lib/tasks.js",
    "relevo-spaces/lib/ended-shells.js", "relevo-tabs/lib/ended-shells.js",
    "relevo-agents/lib/platform.js", "relevo-files/lib/platform.js", "relevo-spaces/lib/platform.js",
    "relevo-agents/lib/machines.js", "relevo-spaces/lib/machines.js",
  ]) {
    assert.ok(fs.realpathSync(path.join(REPO, "mods", link)).endsWith(`mods/relevo/lib/${path.basename(link)}`));
  }
});

test("running it again changes nothing, and a dry run writes nothing at all", () => {
  install({ source, root, dry: true, log });
  assert.deepEqual(fs.readdirSync(root), []);
  assert.match(lines.at(-1), /^Would install/);
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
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
  const expectedNode = stableNodePath(process.execPath);
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 0);
  assert.deepEqual(lines, ["ok    13 files of Relevo 1.2.3", "ok    config.js is there", `ok    Runs use ${expectedNode}`]);
  assert.equal(get("relevo-install/node"), `${expectedNode}\n`);
  fs.rmSync(path.join(root, "mods/relevo/lib/a.js"));
  put(root, "mods/relevo/main.js", "// mine\n");
  put(root, "mods/relevo/main.js.new", "// theirs\n");
  put(source, "CHANGELOG.md", "## 1.3.0\n");
  lines = [];
  assert.equal(doctor({ source, root, filesOnly: true, log }).failed, 1);
  assert.deepEqual(lines, ["FAIL  missing: mods/relevo/lib/a.js. Run install.", "warn  changed since install (kept as yours): mods/relevo/main.js",
    "warn  mods/relevo/main.js.new waits: merge it into your file, then delete it", "ok    config.js is there", `ok    Runs use ${expectedNode}`,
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

test("doctor warns about Codex on an Intel Mac, only where Codex is installed and on", () => {
  install({ source, root });
  const bin = path.join(base, "bin"), config = path.join(root, "mods/relevo/config.js"); fs.mkdirSync(bin);
  const warned = (platform, arch) => { lines = []; doctor({ source, root, env: { PATH: bin, HOME: base }, log, platform, arch }); return lines.some((l) => /^warn {2}.*Codex.*2027-01-15/.test(l)); };
  assert.equal(warned("darwin", "x64"), false);
  fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.deepEqual([warned("darwin", "x64"), warned("darwin", "arm64"), warned("linux", "x64")], [true, false, false]);
  fs.appendFileSync(config, "\n// export const USE_CODEX = false;\n");
  assert.equal(warned("darwin", "x64"), true);
  fs.appendFileSync(config, "export const USE_CODEX = false;\n");
  assert.equal(warned("darwin", "x64"), false);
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

test("a Node without the JSON.parse fix is refused, and .nvmrc can ask for a newer one", () => {
  for (const good of ["26.15.1", "v26.16.0", "27.0.0-alpha.0.4.0", "27.0.0-alpha.0.10.0", "26.16.0-rc.1", "27.0.0-rc.0", "27.0.0"]) assert.equal(nodeProblem(good, source), null, good);
  for (const bad of ["24.11.0", "26.9.0", "26.15.0", "26.15.1-rc.1", "27.0.0-alpha.0.3.0", "27.0.0-nightly20261210abc", ""]) assert.match(nodeProblem(bad, source) ?? "", /CVE-2026-143945/, bad);
  put(source, ".nvmrc", "26\n");
  assert.match(nodeProblem("26.15.0", source), /use Node\.js 26\.15\.1 or newer/);
  put(source, ".nvmrc", "26.17.0\n");
  assert.match(nodeProblem("26.16.0", source), /use Node\.js 26\.17\.0 or newer/);
});

test("an install with a vulnerable Node writes nothing", () => {
  for (const dry of [true, false]) assert.throws(() => install({ source, root, dry, nodeVersion: "26.15.0" }), /CVE-2026-143945/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("doctor checks the version of this Node and of the one Runs use", () => {
  install({ source, root });
  const bin = path.join(base, "bin"), pinned = path.join(base, "node"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, "relevo-install/node"), `${pinned}\n`);
  const check = (says, nodeVersion) => {
    fs.writeFileSync(pinned, `#!/bin/sh\n${says}\n`, { mode: 0o755 });
    lines = [];
    doctor({ source, root, env: { PATH: bin, HOME: base }, log, nodeVersion });
    return lines.filter((l) => l.includes(`Runs use ${pinned}`)).join("\n");
  };
  assert.equal(check("echo v26.15.1", "26.15.1"), `ok    Runs use ${pinned} (v26.15.1)`);
  assert.match(check("echo v26.15.1", "26.16.0"), /^warn  .*older than this shell's Node 26\.16\.0: run install/);
  assert.match(check("exit 1", "26.15.1"), /^FAIL  .*unknown version/);
  assert.match(check("echo v26.15.0", "26.15.0"), /^FAIL  .*v26\.15\.0 .*CVE-2026-143945, then run install$/);
  assert.ok(lines.some((l) => l.startsWith("FAIL  Node 26.15.0 ")), lines.join("\n"));
});

test("doctor says when the live coordinator still uses another Node", () => {
  install({ source, root });
  put(root, "relevo-workflow/engine.lock/owner.json", JSON.stringify({ pid: 1 }));
  const warned = (node) => {
    lines = [];
    doctor({ source, root, env: { PATH: base, HOME: base }, log, ps: () => `${node} ${path.join(root, "mods/relevo/runtime/cli.mjs")} --home ${root} serve\n` });
    return lines.some((l) => /^warn  the Runs coordinator .*another Node/.test(l));
  };
  assert.equal(warned("/old/node"), true);
  assert.equal(warned(process.execPath), false);
  const link = path.join(base, "node-link");
  fs.symlinkSync(process.execPath, link);
  put(root, "relevo-install/node", `${link}\n`);
  assert.equal(warned(fs.realpathSync(process.execPath)), false, "the link leads to the coordinator's node");
  assert.equal(warned("/old/node"), true);
});

test("an update that stopped halfway is reported, and the next one still replaces what it wrote", () => {
  install({ source, root });
  put(source, "mods/relevo/main.js", "// 1.3.0\n"); put(source, "mods/relevo/lib/a.js", "// 1.3.0\n"); put(source, "CHANGELOG.md", "## 1.3.0 · x\n");
  const blocked = path.join(root, "mods/relevo/main.js");
  // The rename onto main.js fails once lib/a.js is written, as when the disk is full.
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === blocked) throw Error("disk full"); rename(from, to); };
  try { assert.throws(() => install({ source, root }), /disk full/); } finally { fs.renameSync = rename; }
  assert.equal(get("mods/relevo/lib/a.js"), "// 1.3.0\n");
  assert.equal(readManifest(root).version, "1.2.3");
  doctor({ source, root, filesOnly: true, log });
  assert.ok(lines.includes("FAIL  The last update did not finish. Run install."));
  assert.deepEqual(lines.filter((line) => line.includes("kept as yours")), []);

  put(source, "mods/relevo/main.js", "// 1.4.0\n"); put(source, "mods/relevo/lib/a.js", "// 1.4.0\n"); put(source, "CHANGELOG.md", "## 1.4.0 · x\n");
  install({ source, root });
  assert.equal(get("mods/relevo/lib/a.js"), "// 1.4.0\n");
  assert.equal(fs.existsSync(path.join(root, "mods/relevo/lib/a.js.new")), false);
  assert.equal(readManifest(root).pending, undefined);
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
  const oldNode = coordinator([]);
  await wait(200);
  lines = [];
  install({ source, root, log, nodeVersion: "99.0.0", coordinator: { ps } });
  assert.equal(await oldNode.gone, "SIGTERM", "a new Node alone stops it too");
  assert.ok(lines.some((l) => /^node .*Glance and its forwarder/.test(l)));
  assert.equal(readManifest(root).nodeVersion, "99.0.0");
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

test("doctor asks for terminal-notifier only on a Mac whose Herdr has no OS notifications of its own", () => {
  install({ source, root });
  const bin = path.join(base, "bin"); fs.mkdirSync(bin);
  const warned = (platform) => {
    lines = [];
    doctor({ source, root, env: { PATH: bin, HOME: base }, platform, log });
    return lines.some((l) => l.includes("terminal-notifier is not installed"));
  };
  assert.equal(warned("darwin"), true);
  assert.equal(warned("linux"), false);
  fs.writeFileSync(path.join(root, "herdr.d.ts"), "export function notify(n: object): string;\n");
  assert.equal(warned("darwin"), true);
  fs.appendFileSync(path.join(root, "herdr.d.ts"), "export function systemNotify(notification: object): null;\n");
  assert.equal(warned("darwin"), false);
  fs.appendFileSync(path.join(root, "mods/relevo/config.js"), '\nexport const ALERTS_VIA = "terminal-notifier";\n');
  assert.equal(warned("darwin"), true, "Settings asks for it");
  assert.equal(warned("linux"), false);
});

test("install and doctor give the command that installs herdr-issues, until it is there", () => {
  const app = path.join(base, "my app"), command = `cp -R "$tmp/mods/issues" '${app}/mods'/issues`;
  fs.mkdirSync(app);
  install({ source, root: app, log });
  assert.ok(lines.find((line) => line.startsWith("note   mod issues is missing")).includes(command));
  lines = []; doctor({ source, root: app, env: { PATH: "", HOME: base }, log });
  assert.ok(lines.find((line) => line.startsWith("FAIL  mod issues is missing")).includes(command));
  lines = []; doctor({ source, root: app, redact: true, env: { PATH: "", HOME: base }, log });
  assert.match(lines.find((line) => line.startsWith("FAIL  mod issues")), / <herdr-app>\/mods\/issues /);
  fs.mkdirSync(path.join(app, "mods/issues"));
  lines = []; install({ source, root: app, log }); doctor({ source, root: app, env: { PATH: "", HOME: base }, log });
  assert.deepEqual(lines.filter((line) => line.includes("issues")), ["ok    mod issues"]);
});

test("an older source does not replace a newer install unless asked, and doctor does not call it behind", () => {
  put(source, "VERSION", "1.10.0\n");
  install({ source, root });
  put(source, "VERSION", "not a version\n");
  assert.equal(versionOf(source), "1.2.3");
  put(source, "mods/relevo/main.js", "// older\n");
  assert.throws(() => install({ source, root }), /Installed Relevo 1\.10\.0 is newer than 1\.2\.3\. Pass --allow-downgrade/);
  lines = []; doctor({ source, root, env: { PATH: "", HOME: base }, log });
  assert.ok(lines.includes("warn  installed 1.10.0 is newer than this source (1.2.3)"));
  assert.deepEqual(lines.filter((line) => /behind|run install/i.test(line)), []);
  fs.rmSync(path.join(root, "mods/relevo/lib/a.js"));
  lines = []; doctor({ source, root, filesOnly: true, log });
  assert.ok(lines.includes("FAIL  missing: mods/relevo/lib/a.js. Run update."));
  install({ source, root, allowDowngrade: true });
  assert.equal(readManifest(root).version, "1.2.3");
});

test("Runs use Homebrew's link to node, which stays when it upgrades", () => {
  const node = path.join(base, "Cellar/node@26/26.15.1/bin/node"), link = path.join(base, "opt/node@26/bin/node");
  put(base, "Cellar/node@26/26.15.1/bin/node", "");
  assert.equal(stableNodePath(node), node, "not linked");
  fs.mkdirSync(path.join(base, "opt"));
  fs.symlinkSync(path.join(base, "Cellar/node@26/26.15.1"), path.join(base, "opt/node@26"));
  assert.equal(stableNodePath(node), link);
  assert.equal(stableNodePath("/usr/local/bin/node"), "/usr/local/bin/node");
});

test("main prints the version, and takes the update options only where they apply", () => {
  for (const command of ["version", "--version", "-v"]) {
    lines = [];
    assert.equal(main([command, "--source", source], { log }), 0);
    assert.deepEqual(lines, ["1.2.3"]);
  }
  for (const args of [["update", "--version"], ["install", "--version", "1.2.3"], ["install", "--skip-doctor"], ["doctor", "--allow-downgrade"]]) assert.equal(main([...args, "--root", root], { log }), 2, args.join(" "));
});
