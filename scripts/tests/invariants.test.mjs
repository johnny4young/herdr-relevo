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

function findWorkflowPinViolations(workflows) {
  const violations = [];
  const pinsByRepo = new Map();
  const centinelaCounts = new Map();

  for (const { name, content } of workflows) {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;

      const secretsMatch = line.match(/(?:^|[\s,{])["']?secrets["']?\s*:(.*)$/);
      if (secretsMatch) {
        const remainder = secretsMatch[1].replace(/(?:^|\s)#.*$/, "").trim();
        let inherited = /\binherit\b/i.test(remainder) || /^[|>]/.test(remainder);
        if (!inherited && remainder === "") {
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = lines[j].trim();
            if (next === "" || next.startsWith("#")) continue;
            inherited = /^["']?inherit\b/i.test(next);
            break;
          }
        }
        if (inherited) violations.push(`${name}:${i + 1}: ${line.trim()}`);
      }

      if (!/(?:^|[\s,{])["']?uses["']?\s*:/.test(line)) continue;
      const usesMatch = line.match(/^\s*(?:-\s*)?uses:\s+(.+)$/);
      if (!usesMatch) {
        violations.push(`${name}:${i + 1}: ${line.trim()}`);
        continue;
      }
      const ref = usesMatch[1].trim();
      if (ref.startsWith("./")) continue;
      const pinMatch = ref.match(/^([^/@\s"']+\/[^/@\s"']+)(?:\/[^@\s"']+)?@([0-9a-f]{40} # v\d+\.\d+\.\d+)$/);
      if (!pinMatch) {
        violations.push(`${name}:${i + 1}: ${ref}`);
        continue;
      }
      const [, ownerRepo, pin] = pinMatch;
      const repoKey = ownerRepo.toLowerCase();
      if (!pinsByRepo.has(repoKey)) pinsByRepo.set(repoKey, new Set());
      pinsByRepo.get(repoKey).add(pin);
      if (repoKey === "centinela-dev/centinela") {
        centinelaCounts.set(name, (centinelaCounts.get(name) ?? 0) + 1);
      }
    }
  }

  for (const [repo, pins] of pinsByRepo) {
    if (pins.size !== 1) {
      violations.push(`${repo}: mismatched pins (${[...pins].join(", ")})`);
    }
  }

  return { violations, centinelaCounts };
}

test("every GitHub Actions workflow pins external actions by commit SHA, avoids secrets: inherit, and aligns shared action pins", () => {
  const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(files.length > 0, "expected workflow files under .github/workflows");

  const workflows = files.map((name) => ({ name, content: readFileSync(join(workflowsDir, name), "utf8") }));
  const { violations, centinelaCounts } = findWorkflowPinViolations(workflows);

  assert.deepEqual(violations, []);
  assert.equal(centinelaCounts.get("centinela.yml"), 2);
  assert.equal(centinelaCounts.get("centinela-execute.yml"), 1);
});

test("workflow pin check fails closed on YAML syntax bypass forms and mixed-case pin drift", () => {
  const shaA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
  const shaB = "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";

  const bypassCases = [
    ["multiline uses", "steps:\n  - uses:\n      actions/checkout@v7\n"],
    ["multiline secrets inherit", "jobs:\n  call:\n    secrets:\n      inherit\n"],
    ["folded block scalar secrets inherit", "jobs:\n  call:\n    secrets: >-\n      inherit\n"],
    ["literal block scalar secrets inherit", "jobs:\n  call:\n    secrets: |\n      inherit\n"],
    ["flow mapping uses", 'steps:\n  - { name: "a # b", uses: actions/checkout@v7 }\n'],
    ["flow mapping secrets inherit", "jobs:\n  call: { secrets: inherit }\n"],
    ["flow mapping uses and secrets inherit", `jobs:\n  execute: { uses: org/repo/.github/workflows/x.yml@${shaA}, secrets: inherit }\n`],
    ["quoted uses key", `steps:\n  - "uses": actions/checkout@${shaA} # v7.0.1\n`],
    ["quoted secrets key", 'jobs:\n  call:\n    "secrets": inherit\n'],
    ["whitespace before uses colon", `steps:\n  - uses : actions/checkout@${shaA} # v7.0.1\n`],
    ["whitespace before secrets colon", "jobs:\n  call:\n    secrets : inherit\n"],
  ];

  for (const [label, content] of bypassCases) {
    const { violations } = findWorkflowPinViolations([{ name: "test.yml", content }]);
    assert.ok(violations.length > 0, `expected violation for ${label}`);
  }

  // Mixed-case owner/repo drift across workflows must be treated as the same repository.
  const drift = findWorkflowPinViolations([
    { name: "a.yml", content: `steps:\n  - uses: Actions/checkout@${shaA} # v7.0.1\n` },
    { name: "b.yml", content: `steps:\n  - uses: actions/checkout@${shaB} # v7.2.0\n` },
  ]);
  assert.ok(
    drift.violations.some((v) => v.includes("actions/checkout: mismatched pins")),
    `expected mixed-case drift violation, got: ${JSON.stringify(drift.violations)}`,
  );

  const centinelaCase = findWorkflowPinViolations([
    { name: "centinela.yml", content: `steps:\n  - uses: Centinela-Dev/Centinela@${shaA} # v2.0.0\n` },
  ]);
  assert.deepEqual(centinelaCase.violations, []);
  assert.equal(centinelaCase.centinelaCounts.get("centinela.yml"), 1);

  // Explicit secrets mapping and comments remain allowed.
  const clean = findWorkflowPinViolations([
    {
      name: "clean.yml",
      content: [
        "# uses: actions/checkout@v7",
        "# secrets: inherit",
        "jobs:",
        "  call:",
        "    uses: ./.github/workflows/ci.yml",
        "    secrets: # explicit secrets only, never inherit",
        "      TOKEN: ${{ secrets.TOKEN }}",
      ].join("\n"),
    },
  ]);
  assert.deepEqual(clean.violations, []);
});
