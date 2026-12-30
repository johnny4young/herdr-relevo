// Inbox mixes in every class of its inbox-*.js files; a repeated method name would silently replace another.
import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { URL } from "node:url";

const { Inbox } = await import("../inbox.js");

test("every Inbox mixin is registered and no two methods share a name", async () => {
  const files = readdirSync(new URL("../", import.meta.url)).filter((f) => /^inbox-.+\.js$/.test(f));
  const mixins = (await Promise.all(files.map((f) => import(`../${f}`))))
    .flatMap((mod) => Object.values(mod)).filter((x) => typeof x === "function" && /^class\b/.test(String(x)));
  assert.ok(mixins.some((m) => m.name === "RunTaskViews"), "found the mixins");
  const wrong = [];
  for (const mixin of mixins) {
    for (const name of Object.getOwnPropertyNames(mixin.prototype)) {
      if (name === "constructor") continue;
      const mixed = Object.getOwnPropertyDescriptor(Inbox.prototype, name);
      if (mixed?.value !== mixin.prototype[name]) wrong.push(`${mixin.name}.${name} is not on Inbox, or another mixin replaced it`);
      // Assigning over a class's own method keeps it non-enumerable; a new name is enumerable.
      else if (!mixed.enumerable) wrong.push(`${mixin.name}.${name} replaces Inbox's own method`);
    }
  }
  assert.deepEqual(wrong, []);
});
