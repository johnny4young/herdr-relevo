// Quiet text stays readable in any theme, on any row, selected or not.
import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { URL } from "node:url";

const { contrast, raise, readable } = await import("../lib/readable.js");

const SURFACES = ["background", "chrome", "surface", "raised", "hover", "selected"];
const DARK = { background: "#222436", chrome: "#1e2030", surface: "#222436", raised: "#2f334d", hover: "#2f334d", selected: "#2f334d", foreground: "#c8d3f5", muted: "#828bb8", dim: "#545c7e", accent: "#82aaff" };
const LIGHT = { background: "#f3f4f8", chrome: "#e4e6ec", surface: "#eceef3", raised: "#dfe2ea", hover: "#e3e6ed", selected: "#d3d8e4", foreground: "#2e3148", muted: "#7a7e96", dim: "#a0a4b8", accent: "#1d5fe0" };

test("contrast is WCAG's", () => {
  assert.equal(contrast("#000000", "#ffffff"), 21);
  assert.equal(contrast("#777777", "#777777"), 1);
  assert.equal(contrast("#767676", "#ffffff").toFixed(2), "4.54");
});

for (const [name, theme] of Object.entries({ dark: DARK, light: LIGHT })) {
  test(`${name}: dim and muted reach 4.5:1 on every surface and keep their order`, () => {
    const t = readable(theme), least = (ink) => Math.min(...SURFACES.map((s) => contrast(t[ink], t[s])));
    assert.ok(contrast(theme.dim, theme.selected) < 4.5, "the theme alone falls short");
    assert.ok(least("dim") >= 4.5);
    assert.ok(least("muted") > least("dim"));
    assert.ok(least("foreground") > least("muted"));
    assert.equal(t.accent, theme.accent);
    assert.equal(theme.dim, { dark: "#545c7e", light: "#a0a4b8" }[name], "the app's own theme is left as it is");
  });
}

test("inks that already read well, and colors it can't parse, stay the theme's", () => {
  const fine = { ...DARK, dim: "#a9b4dc", muted: "#b8c3e8" };
  assert.deepEqual([readable(fine).dim, readable(fine).muted], [fine.dim, fine.muted]);
  assert.equal(readable({ ...DARK, dim: "red" }).dim, "red");
  assert.equal(raise("#808080", "#909090", ["#888888"], 4.5), "#909090", "no mix reaches it: the text color");
});

test("a theme change is seen at once", () => {
  assert.notEqual(readable(DARK).dim, readable(LIGHT).dim);
  assert.equal(readable({ ...DARK, accent: "#ffffff" }).accent, "#ffffff");
});

test("no panel takes the theme straight from Herdr", () => {
  const mods = new URL("../../", import.meta.url), found = [];
  for (const mod of readdirSync(mods)) {
    for (const file of readdirSync(new URL(`${mod}/`, mods)).filter((f) => f.endsWith(".js"))) {
      const names = [...readFileSync(new URL(`${mod}/${file}`, mods), "utf8").matchAll(/import \{([^}]*)\} from ["']herdr["']/g)].flatMap((m) => m[1].split(",").map((n) => n.trim()));
      if (names.includes("theme")) found.push(`${mod}/${file}`);
    }
  }
  assert.deepEqual(found, []);
});
