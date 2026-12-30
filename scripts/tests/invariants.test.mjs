// Repository invariants: shared mod library symlinks, mod manifests, and GitHub Actions workflow pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
