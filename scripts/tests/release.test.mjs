// The release archive, install-release.sh, `relevo update`, the Homebrew formula and its tap updater.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildReleaseArchive } from "../release-archive.mjs";
import { readManifest, versionOf } from "../relevo.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VERSION = versionOf(REPO);
const INSTALLER = path.join(REPO, "scripts/install-release.sh");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-release-test-")));
const run = (command, ...args) => {
  const r = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  assert.equal(r.status, 0, `${command} ${args.join(" ")}\n${r.stdout}${r.stderr}`);
  return r.stdout;
};

let shared, unpacked, base, routes, server, requests, env;
before(() => {
  shared = temp();
  run("tar", "-xzf", buildReleaseArchive({ repo: REPO, version: VERSION, out: path.join(shared, "dist") }), "-C", shared);
  unpacked = path.join(shared, `herdr-relevo-${VERSION}`);
});
after(() => fs.rmSync(shared, { recursive: true, force: true }));

beforeEach(async () => {
  base = temp(); routes = {}; requests = [];
  server = http.createServer((req, res) => {
    requests.push(req.url);
    const answer = routes[req.url.split("/releases/")[1]];
    if (typeof answer === "string") res.writeHead(302, { Location: answer }).end();
    else res.writeHead(answer ? 200 : 404).end(answer);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  for (const name of ["git", "gh", "hc", "jq", "claude"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  env = { HOME: base, TMPDIR: base, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), RELEVO_RELEASE_BASE_URL: `http://127.0.0.1:${server.address().port}` };
});
afterEach(() => { server.closeAllConnections(); server.close(); fs.rmSync(base, { recursive: true, force: true }); });

// Publishes a version on the local server: the real archive's files, changed by `change`.
function publish(version, change = () => {}, sum = null) {
  const parent = path.join(base, `v${version}`), name = `herdr-relevo-${version}`, dir = path.join(parent, name);
  fs.cpSync(unpacked, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "VERSION"), `${version}\n`);
  change(dir);
  run("tar", "-czf", path.join(parent, "a.tar.gz"), "-C", parent, name);
  const archive = fs.readFileSync(path.join(parent, "a.tar.gz"));
  routes[`download/v${version}/${name}.tar.gz`] = archive;
  routes[`download/v${version}/SHA256SUMS.txt`] = Buffer.from(`${sum ?? sha256(archive)}  ${name}.tar.gz\n`);
}
// Not spawnSync: the server answers from this process.
const start = (command, args, { input = "", extra = {} } = {}) => new Promise((resolve) => {
  const child = spawn(command, args, { env: { ...env, ...extra } });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  child.on("close", (status) => resolve({ status, out }));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
});
const piped = (args, extra) => start("sh", ["-s", "--", ...args], { input: fs.readFileSync(INSTALLER), extra });
const relevo = (...args) => start(process.execPath, [path.join(REPO, "scripts/relevo.mjs"), ...args]);
const appFolder = (name) => { const dir = path.join(base, name); fs.mkdirSync(dir); return dir; };

test("a release holds checksummed files with no links or tests, and its scripts find what they import", () => {
  run("sh", "-c", 'cd "$1" && if command -v sha256sum >/dev/null; then sha256sum -c SHA256SUMS.txt; else shasum -a 256 -c SHA256SUMS.txt; fi', "sh", path.join(shared, "dist"));
  const entries = fs.readdirSync(unpacked, { recursive: true, withFileTypes: true });
  assert.deepEqual(entries.filter((e) => e.isSymbolicLink() || e.name === "test" || e.name.startsWith("._")).map((e) => e.name), []);
  assert.equal(run(process.execPath, path.join(unpacked, "scripts/relevo.mjs"), "--version"), `${VERSION}\n`);
  assert.ok(fs.statSync(path.join(unpacked, "mods/relevo/hooks/relevo-labels.sh")).mode & 0o111);
  // Homebrew rewrites `#!/usr/bin/env node` on any file inside libexec, which would make installed mod hashes diverge from a checkout.
  const modShebangs = fs.readdirSync(path.join(unpacked, "mods"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".mjs"))
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => fs.readFileSync(file, "utf8").startsWith("#!"));
  assert.deepEqual(modShebangs, []);
  for (const name of fs.readdirSync(path.join(unpacked, "scripts")).filter((file) => file.endsWith(".mjs"))) {
    const source = fs.readFileSync(path.join(unpacked, "scripts", name), "utf8");
    for (const [, from] of source.matchAll(/(?:from |import\()["'](\.[^"']+)["']/g)) assert.ok(fs.existsSync(path.join(unpacked, "scripts", from)), `${name} imports ${from}`);
  }
});

test("a release of the wrong version, or with a file missing, writes nothing", () => {
  const out = path.join(base, "out"), broken = path.join(base, "broken");
  assert.throws(() => buildReleaseArchive({ repo: REPO, version: "9.9.9", out }), /Asked for 9\.9\.9/);
  fs.cpSync(unpacked, broken, { recursive: true });
  fs.rmSync(path.join(broken, "NOTICE"));
  assert.throws(() => buildReleaseArchive({ repo: broken, version: VERSION, out }), /NOTICE/);
  assert.equal(fs.existsSync(out), false);
});

test("install-release.sh refuses a wrong checksum, a link or another version before it touches the app folder", async () => {
  const root = appFolder("app");
  publish("1.0.1", undefined, "c".repeat(64));
  publish("1.0.2", (dir) => fs.symlinkSync("/tmp/outside", path.join(dir, "link")));
  publish("1.0.3", (dir) => fs.linkSync(path.join(dir, "VERSION"), path.join(dir, "hard")));
  publish("1.0.4", (dir) => fs.writeFileSync(path.join(dir, "VERSION"), "1.0.0\n"));
  for (const [version, why] of [["1.0.1", /SHA-256 mismatch/], ["1.0.2", /unsupported entry/], ["1.0.3", /unsupported entry/], ["1.0.4", /VERSION mismatch/]]) {
    const r = await piped(["--version", version, "--root", root]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, why);
  }
  for (const url of ["http://localhost:@example.com", "http://example.com"]) assert.match((await piped(["--root", root], { RELEVO_RELEASE_BASE_URL: url })).out, /refusing non-HTTPS/);
  for (const args of [["--root="], ["--version="], ["--version", ""]]) assert.equal((await piped([...args, "--root", root])).status, 2, args.join(" "));
  assert.equal((await piped(["--repo", "owner/..", "--root", root])).status, 2);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("install-release.sh installs the latest release from a pipe, and only its own doctor run may fail quietly", async () => {
  const root = appFolder("herdr app");
  publish("1.0.0");
  routes.latest = "/owner/repo/releases/tag/v1.0.0";
  const first = await piped(["--root", root]);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /FAIL {2}mod issues is missing[\s\S]*Relevo 1\.0\.0 is installed; doctor found items to finish/);
  assert.equal(readManifest(root).version, "1.0.0");
  assert.equal(fs.statSync(path.join(root, "mods/relevo/main.js")).mode & 0o777, 0o666 & ~process.umask(), "the person's umask applies");
  assert.equal((await piped(["doctor", "--root", root])).status, 1);
  fs.mkdirSync(path.join(root, "mods/issues"));
  assert.doesNotMatch((await piped([`--root=${root}`])).out, /items to finish/);
  assert.equal((await piped(["uninstall", "--root", root])).status, 0);
  assert.equal(readManifest(root), null);
});

test("relevo update installs the latest release, keeps the person's files, and refuses an older one", async () => {
  const root = appFolder("app"), put = (rel, text) => fs.writeFileSync(path.join(root, rel), text), get = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  publish("1.0.0");
  publish("1.1.0", (dir) => fs.appendFileSync(path.join(dir, "mods/relevo/main.js"), "// 1.1.0\n"));
  routes.latest = "/owner/repo/releases/tag/v1.1.0";
  assert.equal((await relevo("update", "--version", "v1.0.0", "--root", root)).status, 0);
  put("mods/relevo/config.js", "// my config\n");
  put("mods/relevo/main.js", "// my edit\n");

  const dry = await relevo("update", "--dry-run", "--root", root);
  assert.match(dry.out, /Would install Relevo 1\.1\.0/);
  assert.equal(readManifest(root).version, "1.0.0");

  const updated = await relevo("update", "--root", root);
  assert.equal(updated.status, 0, updated.out);
  assert.match(updated.out, /files of Relevo 1\.1\.0/, "doctor ran");
  assert.equal(readManifest(root).version, "1.1.0");
  assert.equal(get("mods/relevo/config.js"), "// my config\n");
  assert.equal(get("mods/relevo/main.js"), "// my edit\n");
  assert.match(get("mods/relevo/main.js.new"), /\/\/ 1\.1\.0\n$/);

  fs.rmSync(path.join(root, "mods/relevo/settings.js"));
  const report = await start(process.execPath, [path.join(base, "v1.0.0/herdr-relevo-1.0.0/scripts/relevo.mjs"), "doctor", "--redact", "--root", root]);
  assert.match(report.out, /^FAIL {2}missing: mods\/relevo\/settings\.js\. Run update\.$/m, "an older command names the file, and what repairs it");

  requests = [];
  const older = await relevo("update", "--version", "1.0.0", "--root", root);
  assert.equal(older.status, 1);
  assert.match(older.out, /Installed Relevo 1\.1\.0 is newer than 1\.0\.0/);
  assert.deepEqual(requests, []);
  const back = await relevo("update", "--version", "1.0.0", "--allow-downgrade", "--skip-doctor", "--root", root);
  assert.equal(back.status, 0, back.out);
  assert.doesNotMatch(back.out, /ok {4}/);
  assert.equal(readManifest(root).version, "1.0.0");
});

test("install-release.sh deletes its download when it is stopped", { timeout: 10000 }, async () => {
  const arrived = new Promise((resolve) => { server.removeAllListeners("request"); server.on("request", resolve); });
  const tmp = appFolder("tmp");
  const child = spawn("sh", [INSTALLER, "--root", base], { env: { ...env, TMPDIR: tmp }, stdio: "ignore", detached: true });
  await arrived;
  assert.equal(fs.readdirSync(tmp).length, 1);
  process.kill(-child.pid, "SIGTERM");
  assert.equal(await new Promise((resolve) => child.on("close", resolve)), 143);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("the tap updater installs the packaged formula with the release's URL and checksum, and never goes back", () => {
  const script = path.join(REPO, "scripts/update-homebrew-tap.sh"), sum = "a1b2c3d4".repeat(8);
  const update = (extra, ...args) => spawnSync(script, args, { encoding: "utf8", env: { ...process.env, TAP_DEPLOY_KEY: "", RELEVO_TAP_REMOTE: "", ...extra } });
  const skipped = update({ GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: path.join(base, "summary.md") }, "1.2.3", sum);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /::warning::TAP_DEPLOY_KEY is not set/);

  const bare = path.join(base, "tap.git"), seed = path.join(base, "seed"), tap = { RELEVO_TAP_REMOTE: bare };
  const formula = () => run("git", "-C", bare, "show", "main:Formula/relevo.rb");
  run("git", "init", "-q", "--bare", "--initial-branch=main", bare);
  run("git", "clone", "-q", bare, seed);
  fs.mkdirSync(path.join(seed, "Formula"));
  fs.writeFileSync(path.join(seed, "Formula/relevo.rb"), 'class Relevo < Formula\n  url "https://example.com/v1.2.2/herdr-relevo-1.2.2.tar.gz"\n  sha256 "old"\nend\n');
  run("git", "-C", seed, "add", ".");
  run("git", "-C", seed, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init");
  run("git", "-C", seed, "push", "-q", "origin", "HEAD:main");
  for (const args of [["1.2", sum], ["1.2.3", "0".repeat(64)], ["1.2.3"]]) assert.equal(update(tap, ...args).status, 2);
  const pushed = update(tap, "1.10.0", sum);
  assert.equal(pushed.status, 0, pushed.stderr);
  const expected = fs.readFileSync(path.join(REPO, "packaging/Formula/relevo.rb"), "utf8")
    .replace(/url ".*"/, 'url "https://github.com/johnny4young/herdr-relevo/releases/download/v1.10.0/herdr-relevo-1.10.0.tar.gz"').replace(/sha256 ".*"/, `sha256 "${sum}"`);
  assert.equal(formula(), expected);
  assert.match(update(tap, "1.10.0", sum).stdout, /already at v1\.10\.0/);
  assert.match(update(tap, "1.9.0", sum).stdout, /has v1\.10\.0, newer than v1\.9\.0/);
  assert.equal(formula(), expected);
});

test("a release is published once from main, and only the newest version becomes the latest", () => {
  const repo = path.join(base, "repo"), calls = path.join(base, "calls"), sum = "b".repeat(64), old = "d".repeat(64);
  fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n- New\n\n## 1.2.3 · today\n\n- One\n- Two\n\n## 1.2.2 · before\n\n- Old\n");
  fs.writeFileSync(path.join(repo, "dist/SHA256SUMS.txt"), `${sum}  herdr-relevo-1.2.3.tar.gz\n`);
  const git = (...args) => run("git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args);
  git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "one"); git("update-ref", "refs/remotes/origin/main", "HEAD");
  // Stands in for gh: answers list, view and download, and notes every call with the release notes it was given.
  fs.writeFileSync(path.join(base, "bin/gh"), `#!/bin/sh
echo "$2 $*" >> "$CALLS"
case "$2" in
  list) [ -z "$DOWN" ] || { echo "HTTP 502" >&2; exit 1; }; printf "$RELEASES" ;;
  view) printf "$ASSETS" ;;
  upload) [ -z "$UPLOAD_FAILS" ] || exit 1 ;;
  create) for last; do :; done; cp "$last" "$CALLS.notes" ;;
  download) for last; do :; done; echo "${old}  herdr-relevo-1.2.3.tar.gz" > "$last/SHA256SUMS.txt" ;;
esac
`);
  fs.rmSync(path.join(base, "bin/git"));
  const publish = (extra) => {
    fs.writeFileSync(calls, "");
    const r = spawnSync("bash", [path.join(REPO, "scripts/publish-release.sh"), "v1.2.3"], { cwd: repo, encoding: "utf8", env: { ...env, PATH: `${path.join(base, "bin")}:${process.env.PATH}`, CALLS: calls, RELEASES: "", ASSETS: "", DOWN: "", ...extra } });
    const log = fs.readFileSync(calls, "utf8");
    return { status: r.status, sum: r.stdout.trim(), log, did: log.split("\n").filter(Boolean).map((line) => line.split(" ")[0]) };
  };
  const first = publish({ RELEASES: "v1.2.2 false\\nv1.3.0 true\\n" });
  assert.deepEqual([first.status, first.sum, first.did], [0, sum, ["list", "create", "upload", "edit"]]);
  assert.match(first.log, /--draft=false --latest=true/);
  assert.equal(fs.readFileSync(`${calls}.notes`, "utf8").trim(), "## 1.2.3 · today\n\n- One\n- Two");
  const draft = publish({ RELEASES: "v1.10.0 false\\nv1.2.3 true\\n" });
  assert.deepEqual(draft.did, ["list", "upload", "edit"]);
  assert.match(draft.log, /--draft=false --latest=false/);

  const again = publish({ RELEASES: "v1.2.3 false\\n", ASSETS: "SHA256SUMS.txt\\nherdr-relevo-1.2.3.tar.gz\\ninstall-release.sh\\n" });
  assert.deepEqual([again.status, again.sum, again.did], [0, old, ["list", "view", "download"]], "the published files stay");
  assert.deepEqual(publish({ UPLOAD_FAILS: "1" }).did, ["list", "create", "upload"], "a draft without its files stays a draft");
  for (const bad of [{ DOWN: "1" }, { RELEASES: "v1.2.3 true\\nv1.2.3 false\\n" }, { RELEASES: "v1.2.3 false\\n" }, { RELEASES: "v1.2.3 false\\n", ASSETS: "SHA256SUMS.txt\\n" }]) {
    const r = publish(bad);
    assert.equal(r.status, 1);
    assert.deepEqual(r.did.filter((name) => name !== "list" && name !== "view"), [], JSON.stringify(bad));
  }
  git("commit", "-q", "--allow-empty", "-m", "not on main");
  assert.deepEqual([publish({}).status, publish({}).did], [1, []]);
});

test("only a tag starts release.yml, and its actions are pinned to a commit", () => {
  const workflow = fs.readFileSync(path.join(REPO, ".github/workflows/release.yml"), "utf8");
  const actions = workflow.match(/uses: (?!\.\/).+/g);
  assert.deepEqual(actions.filter((line) => !/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line)), []);
  assert.match(workflow, /^on:\n {2}push:\n {4}tags:\n {6}- "v\*"\n\npermissions:/m);
});
