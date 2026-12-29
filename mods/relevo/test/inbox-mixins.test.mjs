// Contract test for Inbox mixin registration: preserves exports and guards against prototype method collisions.
import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

const { MERGED, RunViews } = await import("../inbox-runs.js");
const { RunTaskViews } = await import("../inbox-run-task.js");

test("inbox-runs.js and inbox-run-task.js preserve expected exports", () => {
  assert.equal(MERGED, "relevo.runs.merged");
  assert.equal(typeof RunViews, "function");
  assert.equal(typeof RunTaskViews, "function");
});

test("all Inbox mixins discovered from inbox.js have zero duplicate or colliding prototype methods", async () => {
  const inboxSrc = readFileSync(new URL("../inbox.js", import.meta.url), "utf8");

  const mixinMatch = inboxSrc.match(/for\s*\(\s*const\s+views\s+of\s+\[([^\]]+)\]\s*\)/);
  assert.ok(mixinMatch, "expected mixin registration loop in inbox.js");
  const mixinNames = mixinMatch[1].split(",").map((name) => name.trim()).filter(Boolean);
  assert.ok(mixinNames.includes("RunViews"), "expected RunViews in inbox.js mixin list");
  assert.ok(mixinNames.includes("RunTaskViews"), "expected RunTaskViews in inbox.js mixin list");

  const importPaths = new Map();
  for (const match of inboxSrc.matchAll(/^import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["'];/gm)) {
    const [, names, spec] = match;
    for (const part of names.split(",")) {
      const cleaned = part.trim().split(/\s+as\s+/).at(-1);
      if (cleaned) importPaths.set(cleaned, spec);
    }
  }

  const classStart = inboxSrc.indexOf("export class Inbox {");
  assert.ok(classStart >= 0, "expected export class Inbox in inbox.js");
  const classTail = inboxSrc.slice(classStart);
  const classEnd = classTail.indexOf("\n}\n");
  assert.ok(classEnd > 0, "expected closing brace of class Inbox in inbox.js");
  const classBody = classTail.slice(0, classEnd);

  const ownMethods = new Set();
  for (const match of classBody.matchAll(/^  (?:async )?([A-Za-z_]\w*)\(.*\{/gm)) {
    ownMethods.add(match[1]);
  }
  assert.ok(ownMethods.has("init"), "expected Inbox own method init");
  assert.ok(ownMethods.has("item"), "expected Inbox own method item");
  assert.ok(ownMethods.has("headOf"), "expected Inbox own method headOf");

  const seen = new Map();
  const duplicates = [];
  const ownCollisions = [];

  for (const name of mixinNames) {
    const spec = importPaths.get(name);
    assert.ok(spec, `missing import statement for mixin ${name}`);
    const mod = await import(new URL(spec, new URL("../inbox.js", import.meta.url)));
    const Mixin = mod[name];
    assert.equal(typeof Mixin, "function", `expected ${name} to be a class exported from ${spec}`);

    for (const method of Object.getOwnPropertyNames(Mixin.prototype)) {
      if (method === "constructor") continue;
      if (seen.has(method)) duplicates.push(`${method} (${seen.get(method)} and ${name})`);
      else seen.set(method, name);
      if (ownMethods.has(method)) ownCollisions.push(`${method} (Inbox and ${name})`);
    }
  }

  assert.deepEqual(duplicates, [], `duplicate mixin methods: ${duplicates.join(", ")}`);
  assert.deepEqual(ownCollisions, [], `mixin methods colliding with Inbox: ${ownCollisions.join(", ")}`);
});
