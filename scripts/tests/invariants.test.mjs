// Repository invariants: shared mod library symlinks, mod manifests, and GitHub Actions workflow pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const modsDir = join(root, "mods");
const workflowsDir = join(root, ".github", "workflows");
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

test("every GitHub Actions workflow pins external actions by commit SHA, avoids secrets: inherit, and aligns shared action pins", () => {
  const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(files.length > 0, "expected workflow files under .github/workflows");

  const violations = [];
  const pinsByRepo = new Map();
  const centinelaCounts = new Map();

  for (const name of files) {
    const lines = readFileSync(join(workflowsDir, name), "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*secrets:\s*["']?inherit\b/.test(line)) {
        violations.push(`${name}:${i + 1}: ${line.trim()}`);
      }
      const usesMatch = line.match(/^\s*(?:-\s*)?uses:\s+(.+)$/);
      if (!usesMatch) continue;
      const ref = usesMatch[1].trim();
      if (ref.startsWith("./")) continue;
      const pinMatch = ref.match(/^([^/@\s"']+\/[^/@\s"']+)(?:\/[^@\s"']+)?@([0-9a-f]{40} # v\d+\.\d+\.\d+)$/);
      if (!pinMatch) {
        violations.push(`${name}:${i + 1}: ${ref}`);
        continue;
      }
      const [, ownerRepo, pin] = pinMatch;
      if (!pinsByRepo.has(ownerRepo)) pinsByRepo.set(ownerRepo, new Set());
      pinsByRepo.get(ownerRepo).add(pin);
      if (ownerRepo === "centinela-dev/centinela") {
        centinelaCounts.set(name, (centinelaCounts.get(name) ?? 0) + 1);
      }
    }
  }

  for (const [repo, pins] of pinsByRepo) {
    if (pins.size !== 1) {
      violations.push(`${repo}: mismatched pins (${[...pins].join(", ")})`);
    }
  }

  assert.deepEqual(violations, []);
  assert.equal(centinelaCounts.get("centinela.yml"), 2);
  assert.equal(centinelaCounts.get("centinela-execute.yml"), 1);
});
