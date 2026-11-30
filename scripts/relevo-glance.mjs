#!/usr/bin/env node
// Thin CLI wrapper around mods/relevo/runtime/glance-server.mjs.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { runGlanceCli } from "../mods/relevo/runtime/glance-server.mjs";

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isEntrypoint) {
  runGlanceCli(process.argv.slice(2))
    .then((code) => { if (code !== 0) process.exitCode = code; })
    .catch((err) => { console.error(`glance: ${err?.message ?? err}`); process.exitCode = 1; });
}
