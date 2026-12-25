// The landing page stays whole: its pictures are the ones site.mjs draws, at their real size, and nothing loads from another host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { PICTURES } from "../shots/site.mjs";

const site = fileURLToPath(new URL("../../site/", import.meta.url));
const html = readFileSync(join(site, "index.html"), "utf8");
const attr = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
const tags = (name) => html.match(new RegExp(`<${name}\\b[^>]*>`, "g")) ?? [];
// A PNG says its size in its first chunk.
const size = (file) => {
  const png = readFileSync(join(site, file));
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};

test("the page shows every picture site.mjs draws, and no other", () => {
  const drawn = PICTURES.map(([file]) => `shots/${file}`).sort();
  assert.deepEqual(readdirSync(join(site, "shots")).map((file) => `shots/${file}`).sort(), drawn);
  assert.deepEqual([...new Set(html.match(/shots\/[\w-]+\.png/g))].sort(), drawn);
});

test("every picture is set at half its pixels, so nothing moves when it loads, and says what it shows", () => {
  const pictures = [...tags("img"), ...tags("source")];
  assert.ok(pictures.length >= 8);
  for (const tag of pictures) {
    const file = attr(tag, "src") ?? attr(tag, "srcset");
    const [width, height] = size(file);
    assert.deepEqual([Number(attr(tag, "width")) * 2, Number(attr(tag, "height")) * 2], [width, height], file);
    if (tag.startsWith("<img")) assert.ok(attr(tag, "alt")?.length > 20, `${file} has an alt`);
  }
  for (const tag of tags("button")) {
    const file = attr(tag, "data-shot");
    if (file) assert.deepEqual(size(file), size("shots/turns.png"), `${file} swaps in at the same size`);
  }
});

test("the page loads its files from its own folder and nowhere else", () => {
  const loads = [...tags("script"), ...tags("link"), ...tags("img"), ...tags("source")]
    .map((tag) => attr(tag, "src") ?? attr(tag, "srcset") ?? attr(tag, "href"));
  for (const file of loads) {
    assert.doesNotMatch(file, /^([a-z]+:)?\/\/|^\//, file);
    assert.ok(existsSync(join(site, file)), file);
  }
  assert.doesNotMatch(readFileSync(join(site, "site.css"), "utf8"), /url\(|@import/);
  assert.doesNotMatch(readFileSync(join(site, "site.js"), "utf8"), /\bimport\b|fetch\(|https?:/);
});

// Chrome blocks module scripts on file:// pages, and the README says to open index.html from disk.
test("the page's script runs when the page is opened from disk", () => {
  for (const tag of tags("script")) {
    assert.equal(attr(tag, "type"), undefined, tag);
    assert.match(tag, /\sdefer\b/, tag);
  }
});

test("every link inside the page lands, and every control finds what it names", () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const hrefs = tags("a").map((tag) => attr(tag, "href"));
  assert.ok(hrefs.every((href) => href && href !== "#"));
  for (const href of hrefs) {
    if (href.startsWith("#")) assert.ok(ids.has(href.slice(1)), href);
    else assert.match(href, /^https:\/\/github\.com\/johnny4young\/herdr-relevo/, href);
  }
  for (const name of ["commandfor", "aria-labelledby"]) {
    for (const id of [...html.matchAll(new RegExp(`\\s${name}="([^"]+)"`, "g"))].map((m) => m[1])) assert.ok(ids.has(id), `${name}=${id}`);
  }
});
