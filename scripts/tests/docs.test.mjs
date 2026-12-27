// Keeps README.md and docs/comparison.md honest: relative links and anchors resolve, the comparison stays dated, sourced and free of logos.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const readmePath = join(root, "README.md");
const comparisonPath = join(root, "docs/comparison.md");

function stripFencedCode(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (!fence && match) {
      fence = match[1][0];
      out.push("");
      continue;
    }
    if (fence && new RegExp(`^\\s*${fence}{3,}\\s*$`).test(line)) {
      fence = null;
      out.push("");
      continue;
    }
    out.push(fence ? "" : line);
  }
  return out.join("\n");
}

function stripInlineCode(text) {
  return text.replace(/`+[^`]*`+/g, "");
}

function githubSlug(heading) {
  const plain = heading
    .trim()
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
  return plain;
}

function collectHeadingSlugs(md) {
  const counts = new Map();
  const slugs = new Set();
  for (const line of stripFencedCode(md).split(/\r?\n/)) {
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const base = githubSlug(m[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

function collectReferenceDefs(md) {
  const defs = new Map();
  for (const line of stripFencedCode(md).split(/\r?\n/)) {
    const m = line.match(/^\s*\[([^\]]+)\]:\s*<?(\S+?)>?(?:\s|$)/);
    if (m) defs.set(m[1].toLowerCase(), m[2]);
  }
  return defs;
}

function collectReferenceUsages(md) {
  const cleaned = stripInlineCode(stripFencedCode(md))
    .split(/\r?\n/)
    .filter((line) => !/^\s*\[[^\]]+\]:\s/.test(line))
    .join("\n");
  const usages = [];
  for (const m of cleaned.matchAll(/!?\[([^\]]*)\]\[([^\]]*)\]/g)) {
    const id = (m[2] || m[1]).trim().toLowerCase();
    if (id) usages.push({ raw: m[0], id });
  }
  return usages;
}

function collectMarkdownTargets(md) {
  const cleaned = stripInlineCode(stripFencedCode(md));
  const targets = [];
  for (const m of cleaned.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    targets.push(m[1]);
  }
  for (const [, target] of collectReferenceDefs(md)) {
    targets.push(target);
  }
  return targets;
}

function parseFirstTable(md) {
  const lines = stripFencedCode(md).split(/\r?\n/);
  const rows = [];
  let inTable = false;
  for (const line of lines) {
    if (/^\s*\|.+\|\s*$/.test(line)) {
      inTable = true;
      rows.push(
        line
          .trim()
          .slice(1, -1)
          .split(/(?<!\\)\|/)
          .map((cell) => cell.trim())
      );
    } else if (inTable) {
      break;
    }
  }
  assert.ok(rows.length >= 3, "expected a markdown comparison table");
  const [header, separator, ...body] = rows;
  assert.ok(
    separator.every((cell) => /^:?-{3,}:?$/.test(cell)),
    "expected a markdown table separator row"
  );
  return { header, body };
}

function cellHasExternalSource(cell, refDefs) {
  if (/https?:\/\/\S+/.test(cell)) return true;
  for (const m of cell.matchAll(/\[([^\]]*)\]\[([^\]]*)\]/g)) {
    const id = (m[2] || m[1]).toLowerCase();
    const url = refDefs.get(id);
    if (url && /^https?:\/\//.test(url)) return true;
  }
  return false;
}

test("docs/comparison.md exists with a valid review date and freshness policy", () => {
  assert.ok(existsSync(comparisonPath), "docs/comparison.md must exist");
  const md = readFileSync(comparisonPath, "utf8");
  const dateMatch = md.match(/^(?:Last reviewed|Reviewed):\s*(\d{4}-\d{2}-\d{2})\b/m);
  assert.ok(dateMatch, "docs/comparison.md must carry a visible 'Last reviewed: YYYY-MM-DD' date");
  const parsed = new Date(`${dateMatch[1]}T00:00:00Z`);
  assert.equal(parsed.toISOString().slice(0, 10), dateMatch[1], "review date must be a real calendar date");
  assert.match(md, /refresh|re-verif|stale|out of date|remove/i, "docs/comparison.md must state a freshness/staleness reminder");
});

test("docs/comparison.md covers all 6 tools and required dimensions with sourced cells", () => {
  const md = readFileSync(comparisonPath, "utf8");
  const refDefs = collectReferenceDefs(md);
  const { header, body } = parseFirstTable(md);

  const expectedTools = ["Relevo", "Claude Code", "Conductor", "Paradev", "Vibe Kanban", "Claude Squad"];
  for (const tool of expectedTools) {
    assert.ok(
      header.some((col) => col.toLowerCase().includes(tool.toLowerCase())),
      `comparison table header must include ${tool}`
    );
  }

  const rowLabels = body.map((row) => row[0].toLowerCase());
  const requiredDimensions = [
    /local|cloud/,
    /account/,
    /review/,
    /test/,
    /worktree/,
    /stack/,
    /phone|mobile/,
    /sandbox|ledger/,
    /price|license/,
  ];
  for (const dim of requiredDimensions) {
    assert.ok(
      rowLabels.some((label) => dim.test(label)),
      `comparison table must include a row matching ${dim}`
    );
  }

  const relevoIdx = header.findIndex((col) => col.toLowerCase().includes("relevo"));
  assert.ok(relevoIdx > 0, "Relevo column must appear in the comparison table");

  for (const row of body) {
    assert.equal(row.length, header.length, `row "${row[0]}" column count must match header`);
    for (let i = 1; i < row.length; i++) {
      if (i === relevoIdx) continue;
      const cell = row[i];
      assert.doesNotMatch(
        cell,
        /\b(?:does not have|doesn't have|no support for)\b/i,
        `avoid absolute negative phrasing in "${row[0]}" / "${header[i]}": ${cell}`
      );
      const sourced = cellHasExternalSource(cell, refDefs) || /not found in its documentation/i.test(cell);
      assert.ok(
        sourced,
        `non-Relevo cell "${row[0]}" / "${header[i]}" must cite an https source or say "not found in its documentation"`
      );
    }
  }
});

test("docs/comparison.md embeds no logos or machine paths and includes honesty & migration sections", () => {
  const md = readFileSync(comparisonPath, "utf8");
  const stripped = stripFencedCode(md);
  assert.doesNotMatch(stripped, /!\[[^\]]*\]\(/, "docs/comparison.md must not embed markdown images/logos");
  assert.doesNotMatch(stripped, /<img\b/i, "docs/comparison.md must not embed HTML <img> tags");
  assert.doesNotMatch(md, /\/Users\/|\/home\/[a-z]/, "docs/comparison.md must not contain local home paths");

  const slugs = collectHeadingSlugs(md);
  assert.ok(slugs.has("when-another-tool-is-the-better-choice"), "missing 'When another tool is the better choice' heading");
  assert.ok(slugs.has("coming-from-another-tool"), "missing 'Coming from another tool' heading");
  assert.match(md, /Maintenance/, "migration guide must mention Maintenance");
  assert.match(md, /Adopt as run/, "migration guide must mention Adopt as run");
});

test("relative markdown links, reference links and heading anchors in README.md and docs/comparison.md resolve", () => {
  const slugCache = new Map();
  const slugsFor = (filePath) => {
    if (!slugCache.has(filePath)) {
      slugCache.set(filePath, collectHeadingSlugs(readFileSync(filePath, "utf8")));
    }
    return slugCache.get(filePath);
  };

  for (const docPath of [readmePath, comparisonPath]) {
    const md = readFileSync(docPath, "utf8");
    const baseDir = dirname(docPath);
    const refDefs = collectReferenceDefs(md);
    for (const usage of collectReferenceUsages(md)) {
      assert.ok(refDefs.has(usage.id), `unresolved reference link "${usage.raw}" in ${docPath}`);
    }
    for (const target of collectMarkdownTargets(md)) {
      if (/^(?:https?:|mailto:|tel:)/i.test(target)) continue;
      const [rawPath, fragment] = target.split("#");
      const targetFile = rawPath ? resolve(baseDir, rawPath) : docPath;
      assert.ok(existsSync(targetFile), `broken relative link "${target}" in ${docPath}`);
      if (fragment) {
        const slugs = slugsFor(targetFile);
        assert.ok(slugs.has(fragment.toLowerCase()), `broken heading anchor "${target}" in ${docPath}`);
      }
    }
  }
});

test("README.md links to docs/comparison.md and its migration guide", () => {
  const readme = readFileSync(readmePath, "utf8");
  const targets = collectMarkdownTargets(readme);
  assert.ok(targets.includes("docs/comparison.md"), "README.md must link to docs/comparison.md");
  assert.ok(
    targets.includes("docs/comparison.md#coming-from-another-tool"),
    "README.md must link to docs/comparison.md#coming-from-another-tool"
  );
});
