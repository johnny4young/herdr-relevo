// node scripts/shots/site.mjs [--only name,name]: draws the landing page's pictures into site/shots from the mods with demo data.
// Needs Google Chrome (CHROME names another); fails when a picture comes out empty.
import { URL, fileURLToPath } from "node:url";
import { main } from "./readme.mjs";

// Panels: name, scene, size, environment.
export const PANELS = [
  ["bar", "leftbar", "268x600", { HEIGHT: "600" }], ["now", "inbox-sel", "380x600"],
  ["turns", "turns", "380x600"], ["turns-graphite", "turns", "380x600", { THEME: "graphite" }], ["turns-day", "turns", "380x600", { THEME: "day" }],
  ["run", "runs", "400x600", { RUN: "g1" }], ["task", "runs", "400x600", { RUN: "g1", TASK: "t1", TWICE: "1" }],
  ["diff", "review", "700x460"], ["diff-narrow", "review", "400x560"], ["accounts", "accounts", "440x340"], ["usage", "usage", "880x450", { HOVER: "3" }],
];
// Pictures: file under site/shots, page size, frames, environment. Each is cut to its frames, on no backdrop.
export const PICTURES = [
  ["app.png", "auto", ["bar:268x602", "term:work:700x602", "now:380x602"]], ["now.png", "auto", ["now:380x602"]],
  ["turns.png", "auto", ["turns:380x602"]], ["turns-graphite.png", "auto", ["turns-graphite:380x602"], { THEME: "graphite" }], ["turns-day.png", "auto", ["turns-day:380x602"], { THEME: "day" }],
  ["run.png", "auto", ["run:400x602"]], ["task.png", "auto", ["task:400x602"]], ["diff.png", "auto", ["diff:700x462"]], ["diff-narrow.png", "auto", ["diff-narrow:400x562"]],
  ["accounts.png", "auto", ["accounts:440x342"]], ["usage.png", "auto", ["usage:880x452"]],
];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main("site", { panels: PANELS, pictures: PICTURES, dest: fileURLToPath(new URL("../../site/shots", import.meta.url)), env: { PAD: "0", BACKDROP: "none" } });
}
