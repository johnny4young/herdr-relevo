// Repository invariants: shared mod library symlinks, mod manifests, hardened git calls, and GitHub Actions workflow pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_READ } from "../../mods/relevo/lib/git.js";
import { QUIET } from "../../mods/relevo/runtime/worktree.mjs";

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

// Git calls in `source` that run outside the sandbox without GIT_READ or QUIET. A text check, not a parser: it catches
// slips. runtime/run-git.mjs's outsideGit adds its own flags, and lib/trusted-git.js is the sandbox.
const SHELL_READ = GIT_READ.join(" ");
const shellSlips = (text) => [...text.matchAll(/(?:[(;&|`]|^['"]?|\bdo|\bthen|\belse)\s*git (?!version)(.*)/gm)].map((m) => m[1])
  .filter((rest) => !rest.startsWith(SHELL_READ) && !/^['"] \+ GIT_READ\.join\(" "\)/.test(rest)).map((rest) => `git ${rest}`);
function gitSlips(source) {
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  const sandboxed = new Set(["inSandbox", "inFolder", "inTree", ...[...code.matchAll(/(\w+) = sandbox\(/g)].map((m) => m[1])]);
  const slips = [];
  for (const m of code.matchAll(/(?:(\w+)\(\s*(?:[\w.]+,\s*)?\[?|,|\[)\s*(["'])git\2,\s*\[?\s*(?:["']-C["'], [\w.]+, )?([^\]]*)/g)) {
    const [, callee, , args] = m;
    if (sandboxed.has(callee) || /^["']--version["']/.test(args)) continue;
    const remote = /["'](fetch|ls-remote)["']/.exec(args)?.[1];
    if (!/^\.\.\.(GIT_READ|QUIET)\b/.test(args) || (remote && !args.includes("...PROTOCOLS"))
      || (remote === "fetch" && !(args.includes('"--no-tags"') && /\.\.\.outside\.env$/.test(code.slice(0, m.index))))) slips.push(m[0].slice(0, 120));
  }
  for (const [, script] of code.matchAll(/\bexec\(\s*["']sh["'], \[["']-c["'], (\w+|(["'`]).*?\2)[,\]]/g)) {
    slips.push(...shellSlips(/^\w/.test(script) ? new RegExp(`const ${script} =\\s*([^]*?);\\n`).exec(code)?.[1] ?? "" : script));
  }
  return slips;
}

test("git outside the sandbox always runs with GIT_READ, and a fetch with outsideGit, PROTOCOLS and --no-tags", () => {
  assert.deepEqual(QUIET.slice(0, GIT_READ.length), GIT_READ);
  for (const bad of ['exec("git", ["-C", dir, "status"])', "run(\n  ['git', '-C', dir, 'log'])", 'exec("env", [...env, "git", "status"])', 'exec("git", [...GIT_READ, "ls-remote", "origin"])',
    'exec("env", [...outside.env, "git", ...GIT_READ, ...PROTOCOLS, "fetch", "origin"])', 'exec("git", [...GIT_READ, ...PROTOCOLS, "fetch", "--no-tags"])',
    'exec("sh", ["-c", \'cd "$1" && git status\', "sh", dir])', 'const S = \'for d; do u=$(git -C "$d" status); done\';\nexec("sh", ["-c", S, "sh"])']) assert.equal(gitSlips(bad).length, 1, bad);
  for (const good of ['const run = sandbox(exec);\nrun(["git", "status"])', 'this.inTree("git", ...args)', 'exec("git", [...GIT_READ, "status"])', 'exec("sh", ["-c", \'echo "git has no record"\', "sh"])']) assert.deepEqual(gitSlips(good), [], good);

  const slips = [];
  for (const file of readdirSync(modsDir, { recursive: true }).filter((f) => /\.(m?js|sh)$/.test(f) && !/(^|\/)test\//.test(f)).sort()) {
    if (/\/(run-git\.mjs|trusted-git\.js)$/.test(file)) continue;
    const source = readFileSync(join(modsDir, file), "utf8");
    slips.push(...(file.endsWith(".sh") ? shellSlips(source) : gitSlips(source)).map((s) => `${file}: ${s}`));
  }
  assert.deepEqual(slips, []);
});
