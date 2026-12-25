// Every menu and dialog keeps to the size scale: scenes/overlays.mjs draws each one from the mods (no Chrome).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { OVERLAYS } from "../shots/scenes/overlays.mjs";
import { RADIUS, TEXT, inRadiusScale, inTextScale } from "../../mods/relevo/lib/scale.js";

const shots = fileURLToPath(new URL("../shots/", import.meta.url));
const styles = (html) => [...html.matchAll(/style="([^"]*)"/g)].map((m) => m[1]);
const px = (style, property) => [...style.matchAll(new RegExp(`(?:^|;)${property}:\\s*([\\d.]+)px`, "g"))].map((m) => Number(m[1]));
// An avatar's letter is sized from its box (0.6 of it), not from the scale.
const avatar = (style) => { const [w] = px(style, "width"), [h] = px(style, "height"), [size] = px(style, "font-size"); return w === h && Math.abs(size - w * 0.6) < 0.01; };
const off = (values, inScale) => [...new Set(values.filter((v) => !inScale(v)))];

test("the scale takes its own steps and marks up to 3 px, and nothing between", () => {
  assert.ok(Object.values(RADIUS).every(inRadiusScale) && [0, 1, 2, 3].every(inRadiusScale));
  assert.ok(![5, 9, 12].some(inRadiusScale));
  assert.ok(Object.values(TEXT).every(inTextScale));
  assert.ok(![12, 12.8, 14].some(inTextScale));
});

test("every overlay draws on the popover surface with radii and text sizes from the scale", () => {
  assert.ok(Object.keys(OVERLAYS).length >= 17);
  const work = mkdtempSync(join(tmpdir(), "relevo-overlays-test-"));
  try {
    for (const name of Object.keys(OVERLAYS)) {
      execFileSync(process.execPath, ["--import", join(shots, "register.mjs"), join(shots, "shoot.mjs"), join(shots, "scenes", "overlays.mjs"), join(work, `${name}.png`), "--html-only"],
        { env: { ...process.env, HERDR_APP_HOME: work, OVERLAY: name }, stdio: ["ignore", "ignore", "pipe"] });
      const html = readFileSync(join(work, `${name}.html`), "utf8");
      assert.match(html, /data-kind=/, name);
      assert.doesNotMatch(html, /\/Users\//, `${name} carries no machine path`);
      // rounded_full is drawn as 9999 px.
      const drawn = styles(html);
      assert.deepEqual(off(drawn.flatMap((s) => px(s, "border(?:-[a-z]+-[a-z]+)?-radius")).filter((r) => r < 9999), inRadiusScale), [], `${name}: radius off the scale`);
      assert.deepEqual(off(drawn.filter((s) => !avatar(s)).flatMap((s) => px(s, "font-size")), inTextScale), [], `${name}: text size off the scale`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
