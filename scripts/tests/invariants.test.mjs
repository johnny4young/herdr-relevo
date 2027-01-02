// Repository invariants: shared mod library symlinks, mod manifests, git calls, and GitHub Actions workflow pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_ENV_UNSET, SH_GIT_READ, gitRead } from "../../mods/relevo/lib/git.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const modsDir = join(root, "mods");
const githubDir = join(root, ".github");
const relevoLibDir = realpathSync(join(modsDir, "relevo", "lib"));

function collectSymlinks(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "test" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) out.push(full);
    else if (stat.isDirectory()) collectSymlinks(full, out);
  }
  return out;
}

test("every shared library symlink across companion mods resolves to mods/relevo/lib", () => {
  const links = collectSymlinks(modsDir);
  assert.ok(links.length > 0, "expected shared library symlinks across mods");
  for (const link of links) {
    const rawTarget = readlinkSync(link);
    assert.ok(!rawTarget.startsWith("/"), `symlink must stay relative: ${link} -> ${rawTarget}`);
    assert.ok(existsSync(link), `broken symlink: ${link} -> ${rawTarget}`);
    const real = realpathSync(link);
    assert.ok(real.startsWith(`${relevoLibDir}/`), `symlink must target mods/relevo/lib: ${link} -> ${real}`);
  }
});

test("every mod has a valid mod.json pointing to an existing entry file", () => {
  const mods = readdirSync(modsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(mods, ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs"]);
  for (const mod of mods) {
    const manifestPath = join(modsDir, mod, "mod.json");
    assert.ok(existsSync(manifestPath), `${mod}/mod.json missing`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(typeof manifest.place, "string", `${mod}/mod.json must declare place`);
    assert.ok(existsSync(join(modsDir, mod, "main.js")), `${mod}/main.js missing`);
  }
});

test("every workflow pins each external action to one commit and never inherits secrets", () => {
  const bad = [];
  const pins = new Map();
  for (const name of readdirSync(githubDir, { recursive: true }).filter((f) => /(^workflows\/[^/]+|(^|\/)action)\.ya?ml$/.test(f))) {
    for (const line of readFileSync(join(githubDir, name), "utf8").split(/\r?\n/)) {
      if (/^\s*#/.test(line)) continue;
      // A line check, not a YAML parser: it catches slips, not deliberately obfuscated YAML.
      if (/\binherit\b/i.test(line.replace(/#.*/, ""))) bad.push(`${name}: ${line.trim()}`);
      if (!/\buses["']?\s*:/.test(line)) continue;
      const use = line.match(/^\s*(?:- )?uses: (?:\.\/\S+|([\w.-]+\/[\w.-]+)[\w./-]*@([0-9a-f]{40} # v\d+\.\d+\.\d+))$/);
      if (!use) bad.push(`${name}: ${line.trim()}`);
      else if (use[1]) pins.set(use[1].toLowerCase(), (pins.get(use[1].toLowerCase()) ?? new Set()).add(use[2]));
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(pins.size > 0, "no external actions found under .github");
  assert.deepEqual([...pins].filter(([, found]) => found.size > 1), []);
});

// Git that `source` starts by hand outside the sandbox, instead of by lib/git.js's gitRead or gitOutside. A text check
// for slips, not a parser: it reads calls that name git, and scripts given to sh in the call or in a const above it.
const inShell = (text) => [...text.matchAll(/(?:[(;&|`!]|^['"]?|\b(?:do|then|else|if|while))\s*((?:\w+=[^\s(]* )*git (?!version).*)/gm)].map((m) => m[1]).filter((c) => !c.startsWith(SH_GIT_READ));
function gitSlips(source) {
  const code = source.replace(/^\s*\/\/.*$/gm, "").replaceAll("' + SH_GIT_READ + '", SH_GIT_READ);
  const sandboxed = new Set(["inSandbox", "inFolder", "inTree", "sandboxGit", ...[...code.matchAll(/(\w+) = sandbox\(/g)].map((m) => m[1])]);
  const slips = [...code.matchAll(/(?:(\w+)\(\s*(?:[\w.]+,\s*)?\[?|,|\[)\s*(["'])(?:\/[\w/]+\/)?git\2,(?!\s*\["--version"\])\s*.{0,80}/g)].filter((m) => !sandboxed.has(m[1])).map((m) => m[0]);
  for (const [, callee, script] of code.matchAll(/(\w+)\(\s*\[?["'](?:\/bin\/)?(?:ba|z)?sh["'], \[?["']-c["'], (\w+|(["'`]).*?\3)[,\]]/g)) {
    if (!sandboxed.has(callee)) slips.push(...inShell(/^\w/.test(script) ? new RegExp(`const ${script} =\\s*([^]*?);\\n`).exec(code)?.[1] ?? "" : script));
  }
  return slips;
}

test("git outside the sandbox starts through gitRead, or gitOutside where it changes something", () => {
  for (const bad of ['exec("git", ["-C", dir, "status"])', "run(\n  ['git', '-C', dir, 'log'])", 'exec("env", [...env, "git", ...GIT_READ, "branch"])', 'exec("/usr/bin/git", ["log"])',
    'exec("sh", ["-c", \'cd "$1" && git status\', "sh", dir])', 'exec("/bin/sh", ["-c", "if git status; then :; fi"])', 'run(["sh", "-c", "LC_ALL=C git status"])',
    'const S = \'for d; do u=$(git -C "$d" status); done\';\nexec("sh", ["-c", S, "sh"])']) assert.equal(gitSlips(bad).length, 1, bad);
  for (const good of ['const run = sandbox(exec);\nrun(["git", "status"])', 'this.inTree("git", ...args)', 'exec(...gitRead("log"))', 'exec("sh", ["-c", \'echo "git has no record"\', "sh"])',
    "const S = 'x=$(' + SH_GIT_READ + ' log)';\nexec(\"sh\", [\"-c\", S])"]) assert.deepEqual(gitSlips(good), [], good);

  // The runtime's own three set the same flags and variable on their process; trusted-git.js is the sandbox.
  const own = /\/(trusted-git\.js|lib\/git\.js|runtime\/(run-git|worktree|change-diff)\.mjs)$/;
  const slips = [], changes = [];
  for (const file of readdirSync(modsDir, { recursive: true }).filter((f) => /\.(m?js|sh)$/.test(f) && !/(^|\/)test\//.test(f) && !own.test(f)).sort()) {
    const source = readFileSync(join(modsDir, file), "utf8");
    slips.push(...(file.endsWith(".sh") ? inShell(source) : gitSlips(source)).map((s) => `${file}: ${s}`));
    if (source.includes("gitOutside(")) changes.push(file);
  }
  assert.deepEqual(slips, []);
  assert.deepEqual(changes, ["relevo/lib/removal.js", "relevo/review.js"]);
  for (const change of [["branch", "-D", "x"], ["checkout", "x"], ["pull"], ["push"], ["fetch"], ["remote", "update"], ["worktree", "prune"]]) assert.throws(() => gitRead("-c", "a=b", "-C", "/r", ...change), /Not a read/);
});

test("gitRead unsets inherited GIT_* repository overrides so -C reads stay scoped to the target repo", (t) => {
  const [bin, args] = gitRead("-C", "/tmp/a", "rev-parse", "--git-common-dir");
  assert.equal(bin, "env");
  for (const flag of GIT_ENV_UNSET) assert.ok(args.includes(flag), `missing ${flag}`);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "relevo-gitread-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const a = join(base, "repo-a"), b = join(base, "repo-b");
  execFileSync("git", ["init", "-q", a]);
  execFileSync("git", ["init", "-q", b]);
  const [cmd, argv] = gitRead("-C", a, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const out = execFileSync(cmd, argv, { encoding: "utf8", env: { ...process.env, GIT_DIR: join(b, ".git"), GIT_COMMON_DIR: join(b, ".git") } }).trim();
  assert.equal(out, join(a, ".git"));
});
