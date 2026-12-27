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
    .filter((tag) => attr(tag, "rel") !== "canonical")
    .map((tag) => attr(tag, "src") ?? attr(tag, "srcset") ?? attr(tag, "href"));
  for (const file of loads) {
    assert.doesNotMatch(file, /^([a-z]+:)?\/\/|^\//, file);
    assert.ok(existsSync(join(site, file)), file);
  }
  for (const file of readdirSync(site).filter((name) => name.endsWith(".css"))) {
    const css = readFileSync(join(site, file), "utf8");
    assert.doesNotMatch(css, /url\(|@import/, file);
    assert.doesNotMatch(css, /border-left\b|border-inline-start\b/, `${file} must not use left accent bars`);
  }
  for (const file of readdirSync(site).filter((name) => name.endsWith(".js"))) {
    const js = readFileSync(join(site, file), "utf8");
    assert.doesNotMatch(js, /\bimport\b|fetch\(|XMLHttpRequest|WebSocket|EventSource|https?:/, file);
  }
});

// A share card needs absolute addresses, and the picture's real size.
test("the page names the address it is published at, and a picture of its own for the share card", () => {
  const address = "https://johnny4young.github.io/herdr-relevo/";
  const meta = (name) => attr(tags("meta").find((tag) => attr(tag, "property") === name) ?? "", "content");
  assert.equal(attr(tags("link").find((tag) => attr(tag, "rel") === "canonical"), "href"), address);
  assert.equal(meta("og:url"), address);
  const image = meta("og:image");
  assert.ok(image.startsWith(`${address}shots/`), image);
  assert.deepEqual([Number(meta("og:image:width")), Number(meta("og:image:height"))], size(image.slice(address.length)));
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
  for (const id of [...html.matchAll(/\scommandfor="([^"]+)"/g)].map((m) => m[1])) {
    assert.ok(ids.has(id), `commandfor=${id}`);
  }
  for (const name of ["aria-labelledby", "aria-controls", "aria-describedby"]) {
    for (const value of [...html.matchAll(new RegExp(`\\s${name}="([^"]+)"`, "g"))].map((m) => m[1])) {
      for (const id of value.trim().split(/\s+/).filter(Boolean)) assert.ok(ids.has(id), `${name}=${id}`);
    }
  }
  for (const required of ["demo", "demo-app", "demo-stage", "demo-live"]) {
    assert.ok(ids.has(required), `missing #${required}`);
  }
});
