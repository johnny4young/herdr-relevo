// `doctor --json` and `--redact`, against throwaway Herdr folders with stand-ins for every program.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { install, main } from "../relevo.mjs";
import { names, quotaPolling } from "../doctor-report.mjs";
import { smoke } from "../../mods/relevo/lib/smoke.js";

const DOCS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/doctor.md");
const MODS = ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs"];
const HOOK = "mods/relevo/hooks/relevo-labels.sh";
let base, home, source, root, bin;
const put = (dir, rel, body, mode) => { const file = path.join(dir, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body, { mode }); return file; };
const program = (name, body) => put(bin, name, `#!/bin/sh\n${body}\n`, 0o755);
const tracks = (...files) => program("git", `case "$*" in *ls-files*) printf '${files.join("\\0")}\\0';; *) echo "git version 2.47.1 (Apple Git-154)";; esac`);
const run = (...args) => {
  const lines = [];
  const code = main(["doctor", "--source", source, "--root", root, ...args], { log: (line) => lines.push(line), env: { PATH: bin, HOME: home } });
  return { code, text: lines.join("\n"), json: () => { assert.equal(lines.length, 1); return JSON.parse(lines[0]); } };
};

// The folders carry a person's, a client's and a repository's name, so any that shows is a leak.
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-doctor-")));
  home = path.join(base, "jdoe"); source = path.join(home, "acme/secret-repo"); root = path.join(home, ".config/herdr-app"); bin = path.join(base, "bin");
  for (const mod of MODS) { put(source, `mods/${mod}/mod.json`, "{}"); put(source, `mods/${mod}/main.js`, `// ${mod}\n`); }
  put(source, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "acme" }, { key: "direct" }];\nexport const QUOTA_POLLING = "passive";\n');
  put(source, HOOK, 'echo "acme (.claude): installed"\n');
  put(source, "layouts/relevo.json", "{}\n"); put(source, "layouts/relevo.svg", "<svg/>\n");
  put(source, "keys.json", JSON.stringify({ "layout:relevo": { "cmd-j": "relevo.next-waiting", "cmd-1": "relevo.launch-direct", "cmd-2": "relevo.launch-acme", "cmd-3": "relevo.launch-best" } }));
  put(source, "CHANGELOG.md", "## 0.30.0 · today\n"); put(source, ".nvmrc", "26\n");
  fs.mkdirSync(root, { recursive: true });
  install({ source, root });
  put(root, "mods/issues/mod.json", "{}");
  put(root, "relevo-install/smoke.json", JSON.stringify({ app: "0.1.21", core: "0.1.23", passed: true, failures: [] }));
  fs.mkdirSync(bin);
  fs.symlinkSync("/bin/bash", path.join(bin, "bash"));
  for (const [name, says] of Object.entries({ "git-lfs": "git-lfs/3.5.1 (GitHub; darwin arm64)", "herdr-app": "herdr-app 0.1.21", hc: "hc 0.1.23", jq: "jq-1.7", claude: "2.1.347 (Claude Code)", codex: "codex-cli 0.180.0", "terminal-notifier": "" })) program(name, `echo "${says}"`);
  tracks("mods/relevo/main.js");
  program("gh", 'echo "gh version 2.63.0"');
  program("herdr", 'echo "claude: current (v11) (/h/hook.sh)"; echo "codex: outdated (v9 < v10) (/h/hook.sh)"');
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

test("--json prints the documented report and exits 0 on a healthy install", () => {
  const { code, json } = run("--json"), report = json();
  assert.equal(code, 0, JSON.stringify(report.checks));
  const documented = JSON.parse(/```json\n([\s\S]*?)```/.exec(fs.readFileSync(DOCS, "utf8"))[1]);
  const shape = (value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, shape(v)])) : null;
  assert.deepEqual(shape(report), shape(documented), "docs/doctor.md shows every field and no other");
  assert.deepEqual(report.relevo, { installed: "0.30.0", checkout: "0.30.0", root, source });
  assert.deepEqual(report.herdr, { app: "0.1.21", hc: "0.1.23", smoke: "passed" });
  assert.deepEqual([report.git, report.gitLfs, report.gh], ["2.47.1", "3.5.1", { version: "2.63.0", signedIn: true }]);
  assert.deepEqual(report.agents, { claude: { version: "2.1.347", herdrHook: "current" }, codex: { version: "0.180.0", herdrHook: "outdated" }, agy: null });
  assert.deepEqual(report.claudeHook, { ok: true, accounts: [{ account: "acme", folder: ".claude", state: "installed" }] });
  assert.equal(report.node.runs.path, process.execPath);
  assert.equal(report.quotaPolling, "passive");
  assert.equal(report.checks.filter((check) => check.level !== "ok").length, 0);
});

test("--json reports what it found when Relevo is not installed, and runs no program with --files-only", () => {
  fs.rmSync(path.join(root, "relevo-install"), { recursive: true });
  const absent = run("--json"), report = absent.json();
  assert.equal(absent.code, 1);
  assert.deepEqual([report.ok, report.relevo.installed, report.git, report.herdr.app], [false, null, "2.47.1", "0.1.21"]);
  install({ source, root });
  for (const name of fs.readdirSync(bin)) if (name !== "bash") program(name, `touch "${base}/ran"`);
  const files = run("--json", "--files-only");
  assert.equal(files.code, 0);
  assert.equal(files.json().agents, null);
  assert.equal(fs.existsSync(path.join(base, "ran")), false);
});

test("--redact hides folders, accounts and error details in JSON and in plain text", () => {
  put(root, HOOK, 'echo "acme (.claude-acme): outdated"; echo "direct (.claude): not installed"; echo "claude (.claude-solo): installed"; exit 1\n');
  put(root, "keys.json", "{}");
  put(root, "relevo-install/node", put(home, "acme/bin/node", "#!/bin/sh\necho v26.15.1\n", 0o755));
  put(root, "relevo-install/smoke.json", JSON.stringify({ app: "0.1.21", core: "0.1.23", passed: false, failures: ["the window reports 2 errors: jdoe-mac: /Users/jdoe/acme token tok_123"] }));
  fs.mkdirSync(path.join(root, "mods/space-folders"));
  fs.symlinkSync("gone.png", path.join(root, "mods/relevo/acme.png"));
  // HOME through a link, as /var is on a Mac.
  fs.symlinkSync(home, path.join(base, "alias")); home = path.join(base, "alias");
  const json = run("--json", "--redact"), text = run("--redact"), report = json.json();
  for (const out of [json.text, text.text]) for (const secret of ["jdoe", "acme", "secret-repo", "solo", "tok_123", base]) assert.ok(!out.includes(secret), `${secret} shows in:\n${out}`);
  assert.deepEqual([report.relevo.root, report.relevo.source, report.node.runs.path], ["~/.config/herdr-app", "<repo>", "<node>"]);
  assert.deepEqual(report.claudeHook.accounts, [
    { account: "<account-1>", folder: "<folder>", state: "outdated" },
    { account: "<account-2>", folder: ".claude", state: "not installed" },
    { account: "claude", folder: "<folder>", state: "installed" },
  ]);
  assert.deepEqual(report.files.brokenLinks.installed, ["<file>"]);
  for (const out of [json.text, text.text]) {
    assert.match(out, /relevo\.launch-<account-2>, relevo\.launch-<account-1>, relevo\.launch-best/, "a key and the hook name an account alike");
    assert.match(out, /smoke failed on herdr-app 0\.1\.21 \/ hc 0\.1\.23: the window reports 2 errors"?$/m);
  }
  assert.match(run("--json").text, /acme\/secret-repo/, "without --redact it says where");
});

test("--redact hides the account of a key that moves to a new command", () => {
  const record = path.join(root, "relevo-install/installed.json"), installed = JSON.parse(fs.readFileSync(record, "utf8"));
  delete installed.keys;
  fs.writeFileSync(record, JSON.stringify(installed));
  put(root, "keys.json", JSON.stringify({ "layout:relevo": { "cmd-3": "relevo.launch-acme", "cmd-j": "relevo.jdoe's own" } }));
  const { text } = run("--redact");
  assert.match(text, /cmd-3: relevo\.launch-<account-1> → relevo\.launch-best/);
  assert.match(text, /cmd-j: <command> → relevo\.next-waiting/);
  assert.doesNotMatch(text, /acme|jdoe/);
});

test("--redact names the files git tracks and hides the ones you added", () => {
  put(source, "mods/relevo/acme-notes.js", "mine\n"); put(source, "mods/relevo/acme-plan.js", "mine\n");
  install({ source, root });
  fs.rmSync(path.join(root, "mods/relevo/acme-notes.js")); fs.rmSync(path.join(root, "mods/relevo/main.js"));
  put(root, "mods/relevo/acme-plan.js", "edited\n"); put(root, "mods/relevo/acme-plan.js.new", "");
  fs.rmSync(path.join(source, "mods/relevo-tabs"), { recursive: true }); fs.symlinkSync("gone", path.join(source, "mods/relevo-tabs"));
  const { text, json } = run("--json", "--redact", "--files-only"), { files } = json();
  assert.doesNotMatch(text, /acme/);
  assert.deepEqual(files.missing.toSorted(), ["<file>", "mods/relevo/main.js"]);
  assert.deepEqual([files.changed, files.pending, files.brokenLinks.checkout], [["<file>"], ["<file>"], ["mods/relevo-tabs"]]);
  assert.match(run("--redact", "--files-only").text, /missing: <file>\. Run install/);
});

test("--redact shows a program's answer only when it is a version", () => {
  put(root, "relevo-install/node", put(base, "node", "#!/bin/sh\necho /Users/jdoe\necho v26.15.1\n", 0o755));
  program("git", 'echo "proxy 10.1.2.3:3128/acme"'); program("herdr-app", 'echo "herdr-app 0.1.21-dev+jdoe@host"');
  put(root, HOOK, 'echo "acme (.claude): jdoe"; exit 1\n'); put(source, ".nvmrc", "99-acme\n");
  const json = run("--json", "--redact"), report = json.json();
  for (const out of [json.text, run("--redact").text]) assert.doesNotMatch(out, /jdoe|acme|10\.1\.2/);
  assert.deepEqual([report.git, report.herdr.app, report.node.runs.version, report.claudeHook.accounts[0].state], ["<version>", "<version>", "<version>", "unknown"]);
});

test("--redact keeps a version manager's node and hides a Herdr folder of your own", () => {
  const show = names({ root: "/srv/acme/herdr", source: "/x", home: "/Users/jdoe", redact: true });
  assert.equal(show.root, "<herdr-app>");
  assert.equal(show.node("/Users/jdoe/.nvm/versions/node/v26.15.1/bin/node"), "~/.nvm/versions/node/v26.15.1/bin/node");
  assert.equal(show.node("/opt/homebrew/bin/node"), "/opt/homebrew/bin/node");
  assert.equal(show.node("/opt/homebrew/Cellar/node/26.15.1_1/bin/node"), "/opt/homebrew/Cellar/node/26.15.1_1/bin/node");
  for (const file of ["/Users/jdoe/.nvm/../acme/node", "/usr/local/acme/bin/node", "/Users/jdoe/.nvm/versions/node/acme/bin/node", "/opt/homebrew/bin/acme/node"]) assert.equal(show.node(file), "<node>", file);
});

test("--redact names every failure smoke can write without its details", async () => {
  const show = names({ root: "/r", source: "/s", home: "/h", redact: true });
  const terminal = JSON.stringify({ terminals: [{ address: "jdoe-mac/t1", state: "live" }] });
  const answers = [
    { installed: [], run: async () => ({ code: 1, stdout: "", stderr: "jdoe" }) },
    { installed: ["relevo"], run: async (_, [verb]) => ({ code: verb === "check" ? 1 : 0, stdout: "{}", stderr: "jdoe" }) },
    { installed: [], run: async (_, [verb]) => ({ code: 0, stdout: verb === "status" ? '{"errors":["jdoe"]}' : '{"terminals":[{}]}' }) },
    { installed: [], run: async (_, [verb]) => ({ code: verb === "read" ? 1 : 0, stdout: verb === "ls" ? terminal : verb === "get" ? "jdoe" : "{}", stderr: "jdoe" }) },
    { installed: [], run: async (_, [verb]) => ({ code: 0, stdout: verb === "ls" ? terminal : "{}" }) },
  ];
  const failures = (await Promise.all(answers.map(({ run: r, installed }) => smoke({ run: r, modsDir: "/Users/jdoe/mods", installed })))).flatMap((r) => r.results).filter((r) => r.level === "fail").map((r) => r.text);
  assert.ok(failures.length > 10);
  for (const failure of failures) {
    assert.notEqual(show.smoke(failure), "another failure", failure);
    assert.ok(!show.smoke(failure).includes("jdoe"), show.smoke(failure));
  }
  assert.equal(show.smoke("mod acme does not load: x"), "another failure");
  assert.equal(show.smoke("hc get --json lacks status_ms, labels"), "hc get --json lacks status_ms, labels");
  assert.equal(new Set(failures.filter((f) => f.startsWith("hc ls")).map(show.smoke)).size, 2);
});

test("gh is signed in when its active account works, and doctor never shows which", () => {
  program("gh", `printf '%s\\n' "  ✓ Logged in to github.com account jdoe-gh (keyring)" "  - Active account: true" "  - Token: gho_abc" "  X Failed to log in to github.com account old"; exit 1`);
  const json = run("--json"), text = run();
  assert.equal(json.json().gh.signedIn, true);
  assert.doesNotMatch(text.text, /not signed in/);
  for (const out of [json.text, text.text]) assert.doesNotMatch(out, /jdoe-gh|gho_abc/);
  program("gh", `echo asked >> "${base}/gh"; case "$*" in *"--hostname github.com"*) exit 1;; --version) ;; *) echo "Logged in to ghe.acme.com account jdoe"; echo "  - Active account: true"; exit 1;; esac`);
  assert.equal(run("--json").json().gh.signedIn, false, "another host's login does not count");
  assert.equal(fs.readFileSync(path.join(base, "gh"), "utf8"), "asked\nasked\n", "one for the login, one for the version");
  program("gh", "kill -9 $$");
  assert.equal(run("--json").json().gh.signedIn, null, "an answer cut off says nothing");
  assert.doesNotMatch(run().text, /not signed in/);
  program("gh", "exit 1");
  assert.equal(run("--json").json().gh.signedIn, false);
  assert.match(run().text, /gh is not signed in/);
});

test("a broken link in the checkout fails doctor by name, and one of yours only warns", () => {
  fs.symlinkSync("gone.png", path.join(root, "mods/relevo/mine.png"));
  const own = run("--files-only");
  assert.equal(own.code, 0);
  assert.match(own.text, /warn {2}broken link: mods\/relevo\/mine\.png/);
  fs.symlinkSync("../relevo/lib/gone.js", path.join(source, "mods/relevo-spaces/gone.js"));
  const { code, json } = run("--files-only", "--json");
  assert.equal(code, 1);
  assert.deepEqual(json().files.brokenLinks, { installed: ["mods/relevo/mine.png"], checkout: ["mods/relevo-spaces/gone.js"] });
});

test("quotaPolling reads config.js without running it", () => {
  const cases = { 'export const QUOTA_POLLING = "direct";': "direct", "export const QUOTA_POLLING = 'passive' // mine": "passive", '// export const QUOTA_POLLING = "direct";': "default",
    "": "default", 'export const QUOTA_POLLING = "other";': "default", "export const QUOTA_POLLING = process.env.MODE;": "unknown", "export { QUOTA_POLLING };": "unknown" };
  for (const [text, mode] of Object.entries(cases)) assert.equal(quotaPolling(`export const A = 1;\n${text}\n`), mode, text);
  assert.equal(quotaPolling(undefined), null);
});

test("an error of doctor is still JSON, and redacted keeps only its code", () => {
  fs.rmSync(path.join(source, "keys.json"));
  const plain = run("--json");
  assert.equal(plain.code, 1);
  assert.match(plain.json().checks[0].text, /keys\.json/);
  const hidden = run("--json", "--redact");
  assert.deepEqual(hidden.json(), { schemaVersion: 1, ok: false, redacted: true, checks: [{ level: "fail", text: "doctor could not finish (ENOENT). Without --redact it says why" }] });
  assert.equal(run("--redact").text.split("\n").at(-1), "relevo: doctor could not finish (ENOENT). Without --redact it says why");
});

test("only doctor takes --redact", () => {
  const lines = [];
  assert.equal(main(["stats", "--redact"], { log: (line) => lines.push(line), env: { HOME: home } }), 2);
  assert.match(lines[0], /Unknown option: --redact/);
});
