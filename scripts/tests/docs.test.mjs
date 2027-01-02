// The comparison stays dated and sourced, and the relative links in README.md and in it resolve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { URL, fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (file) => readFileSync(file, "utf8").replace(/^```[\s\S]*?^```/gm, "");
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").replace(/\s/g, "-");
const anchors = (file) => [...read(file).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1]));

test("relative links, anchors and reference links in README.md and the comparison resolve", () => {
  for (const name of ["README.md", "docs/comparison.md"]) {
    const file = join(root, name), md = read(file);
    const named = new Map([...md.matchAll(/^\[([^\]]+)\]: (\S+)/gm)].map((m) => [m[1], m[2]]));
    for (const [, id] of md.matchAll(/\]\[([^\]]+)\]/g)) assert.ok(named.has(id), `${name}: no link named ${id}`);
    const inline = [...md.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
    for (const target of [...inline, ...named.values()]) {
      if (/^(https?|mailto):/.test(target)) continue;
      const [path, anchor] = target.split("#");
      const to = path ? join(dirname(file), path) : file;
      assert.ok(existsSync(to), `${name}: ${target} does not exist`);
      if (anchor) assert.ok(anchors(to).includes(anchor), `${name}: no heading for ${target}`);
    }
  }
});

// The table may be removed once it goes stale, so no tool or row is required.
test("the comparison is dated, and every claim about another product names its source", () => {
  const md = read(join(root, "docs/comparison.md"));
  assert.match(md, /^Last reviewed: \d{4}-\d{2}-\d{2}$/m);
  for (const row of md.match(/^\| \*\*.*\|$/gm) ?? []) {
    for (const cell of row.split("|").slice(3, -1)) assert.match(cell, /\]\[[\w-]+\]|not found in its documentation/i);
  }
});

test("comparison stays aligned with README multi-account Codex support when the row is present", () => {
  const readme = read(join(root, "README.md"));
  if (!readme.includes("CODEX_ACCOUNTS")) return;
  const comparison = read(join(root, "docs/comparison.md"));
  const accountsRow = comparison.match(/^\| \*\*Several accounts\*\* \|.*\|$/m)?.[0];
  if (!accountsRow) return;
  const relevoCell = accountsRow.split("|")[2] ?? "";
  assert.doesNotMatch(relevoCell, /\bsingle\s+codex\b/i, "docs/comparison.md still claims single Codex while README documents CODEX_ACCOUNTS");
  assert.match(relevoCell, /\bCODEX_ACCOUNTS\b/, "docs/comparison.md should reflect CODEX_ACCOUNTS in the Several accounts row");
});
