// From this folder: node --test 'test/*.test.mjs'.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FOLDER_COLORS, folderColor, machineLook } from "../folder-colors.js";

test("folderColor maps palette keys, passes custom colors through, and falls back when empty", () => {
  for (const [key, hex] of Object.entries(FOLDER_COLORS)) {
    assert.equal(folderColor(key, "#fallback"), hex);
  }
  assert.equal(folderColor("#abcdef", "#fallback"), "#abcdef");
  assert.equal(folderColor(null, "#fallback"), "#fallback");
  assert.equal(folderColor("", "#fallback"), "#fallback");
  assert.equal(folderColor(undefined, "#fallback"), "#fallback");
});

test("machineLook assigns deterministic colors by machine list position and tracks availability", () => {
  const machines = [
    { name: "" },
    { name: "alpha", layout: "ready" },
    { name: "beta", layout: "unavailable" },
    { name: "gamma", layout: "ready" },
  ];
  const a = machineLook("alpha", machines);
  const b = machineLook("beta", machines);
  const c = machineLook("gamma", machines);

  assert.equal(a.away, false);
  assert.equal(b.away, true);
  assert.equal(c.away, false);
  assert.equal(new Set([a.color, b.color, c.color]).size, 3);
  assert.deepEqual(machineLook("alpha", machines), a);
});

test("machineLook hashes unlisted machines deterministically and wraps palette cleanly", () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ name: `m${i}`, layout: "ready" }));
  assert.equal(machineLook("m0", many).color, machineLook("m5", many).color);

  const first = machineLook("unknown-box", []);
  const second = machineLook("unknown-box", []);
  assert.deepEqual(first, second);
  assert.equal(first.away, false);
  assert.ok(Object.values(FOLDER_COLORS).includes(first.color));
});
