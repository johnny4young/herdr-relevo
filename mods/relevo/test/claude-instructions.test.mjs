import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../runtime/cli.mjs";
import { inspectInstructions, shareInstructions, dismissInstructions } from "../runtime/claude-instructions.mjs";
import * as example from "../config.example.js";
import { fake, resetFake } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";

const { Settings } = await import("../settings.js");
const WORK = { key: "work", label: "Work", claudeDir: ".claude-work" };
const IMPORT = "@~/.claude/CLAUDE.md";

beforeEach(resetFake);

// A home with global instructions and one more account; `files` are its paths under home.
function makeHome(t, files = {}, { md = "# Mine\n", rules = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-instructions-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of [".claude", ".claude-work"]) fs.mkdirSync(path.join(home, dir));
  const all = { ...(md === null ? {} : { ".claude/CLAUDE.md": md }), ...(rules ? { ".claude/rules/style.md": "# Style\n" } : {}), ...files };
  for (const [file, body] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), body);
  }
  return home;
}
const look = (home) => inspectInstructions(home, [WORK])[0];
const at = (home, file) => path.join(home, ".claude-work", file);

test("only an account in another folder that exists is checked, and only when there is something to share", (t) => {
  const home = makeHome(t);
  fs.symlinkSync(path.join(home, ".claude"), path.join(home, ".claude-alias"));
  const accounts = [".claude", ".claude/", ".claude-alias", ".claude-none", ".claude-work"].map((claudeDir) => ({ key: claudeDir, label: claudeDir, claudeDir }));
  assert.deepEqual(inspectInstructions(home, accounts).map((a) => a.key), [".claude-work"]);
  assert.deepEqual(inspectInstructions(makeHome(t, { ".claude/rules/.DS_Store": "" }, { md: " \n", rules: false }), [WORK]), []);
});

test("an account loads the global CLAUDE.md through an import, an import of an import, or a link", (t) => {
  const loads = (body, files = {}) => look(makeHome(t, { ".claude-work/CLAUDE.md": body, ...files }, { rules: false })).problems.length === 0;
  assert.ok(loads(`# Work\n\nSee ${IMPORT}\n`));
  assert.ok(loads("@../.claude/CLAUDE.md"));
  assert.ok(loads("@my\\ notes.md", { ".claude-work/my notes.md": IMPORT }));
  assert.ok(loads("@a.md", { ".claude-work/a.md": "@CLAUDE.md @b.md", ".claude-work/b.md": "@c.md", ".claude-work/c.md": IMPORT }), "four hops, past a cycle");
  assert.ok(!loads("@a.md", { ".claude-work/a.md": "@b.md", ".claude-work/b.md": "@c.md", ".claude-work/c.md": "@d.md", ".claude-work/d.md": IMPORT }), "a fifth is too far for Claude");
  for (const body of ["", "# Work", `\`${IMPORT}\``, `\`\`\`\n${IMPORT}\n\`\`\``, `~~~\n${IMPORT}`, `<!-- a\n${IMPORT} -->`, `me${IMPORT}`]) assert.ok(!loads(body), body);
  assert.ok(loads(`\`\`\`\ncode\n\`\`\`\n<!-- note --> ${IMPORT}`), "after code and a comment");

  const home = makeHome(t, {}, { rules: false });
  fs.symlinkSync(path.join(home, ".claude/CLAUDE.md"), at(home, "CLAUDE.md"));
  assert.deepEqual(look(home).problems, []);
});

test("sharing adds the import above the account's own text, links the rules and keeps a copy", (t) => {
  const own = Buffer.from([0x23, 0x20, 0xff, 0x0a]);
  const home = makeHome(t, { ".claude-work/CLAUDE.md": own });
  fs.chmodSync(at(home, "CLAUDE.md"), 0o640);
  const { changes } = look(home);
  assert.deepEqual(changes, [`Back up ~/.claude-work/CLAUDE.md and add ${IMPORT} at its top`, "Link ~/.claude-work/rules to ~/.claude/rules"]);
  const r = shareInstructions(home, WORK, changes, new Date("2026-12-27T01:02:03Z"));
  assert.deepEqual([r.error, r.backup, r.account.problems], [null, "~/.claude-work/CLAUDE.md.relevo-backup-20261227010203", []]);
  assert.deepEqual(fs.readFileSync(at(home, "CLAUDE.md")), Buffer.concat([Buffer.from(`${IMPORT}\n\n`), own]), "bytes that aren't UTF-8 stay");
  assert.equal(fs.statSync(at(home, "CLAUDE.md")).mode & 0o777, 0o640);
  assert.deepEqual(fs.readFileSync(at(home, "CLAUDE.md.relevo-backup-20261227010203")), own);
  assert.equal(fs.readlinkSync(at(home, "rules")), path.join(home, ".claude/rules"));
  // A second Apply of the same preview changes nothing.
  assert.match(shareInstructions(home, WORK, changes).error, /files changed/);
  assert.equal(fs.readFileSync(at(home, "CLAUDE.md"), "latin1").split(IMPORT).length, 2);
});

test("sharing creates a missing CLAUDE.md, and works in an account folder that is a link", (t) => {
  const home = makeHome(t);
  assert.deepEqual(shareInstructions(home, WORK, look(home).changes).account.problems, []);
  assert.equal(fs.readFileSync(at(home, "CLAUDE.md"), "utf8"), `${IMPORT}\n`);

  const linked = makeHome(t, { "dotfiles/claude/CLAUDE.md": "# Work\n" });
  fs.rmdirSync(path.join(linked, ".claude-work"));
  fs.symlinkSync(path.join(linked, "dotfiles/claude"), path.join(linked, ".claude-work"));
  const r = shareInstructions(linked, WORK, look(linked).changes);
  assert.deepEqual([r.error, r.account.problems], [null, []]);
});

test("a rules folder, a linked CLAUDE.md and changes the person didn't see are left alone", (t) => {
  const home = makeHome(t, { "shared.md": "# Shared\n", ".claude-work/rules/own.md": "# Own\n" });
  fs.symlinkSync(path.join(home, "shared.md"), at(home, "CLAUDE.md"));
  assert.deepEqual([look(home).problems, look(home).changes], [["keeps its own CLAUDE.md", "keeps its own rules"], []]);

  const other = makeHome(t);
  const { changes } = look(other);
  fs.writeFileSync(at(other, "CLAUDE.md"), "# Just written\n");
  const r = shareInstructions(other, WORK, changes);
  assert.match(r.error, /files changed/);
  assert.match(r.account.changes[0], /^Back up/);
  assert.equal(fs.readFileSync(at(other, "CLAUDE.md"), "utf8"), "# Just written\n");
});

test("a write that fails says why, without the home path", (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes anywhere");
  const home = makeHome(t);
  const { changes } = look(home);
  fs.chmodSync(path.join(home, ".claude-work"), 0o500);
  const r = shareInstructions(home, WORK, changes);
  fs.chmodSync(path.join(home, ".claude-work"), 0o700);
  assert.match(r.error, /EACCES/);
  assert.ok(!r.error.includes(home), r.error);
});

test("a dismissal is kept for the account until it is restored, and a broken file is not overwritten", async (t) => {
  const home = makeHome(t), file = path.join(home, ".local/state/relevo/claude-instructions.json");
  assert.equal((await dismissInstructions(home, WORK, true)).account.dismissed, true);
  await dismissInstructions(home, { ...WORK, claudeDir: ".claude-work/" }, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).dismissed, [".claude-work"]);
  assert.equal((await dismissInstructions(home, WORK, false)).account.dismissed, false);
  fs.writeFileSync(file, "{");
  assert.match((await dismissInstructions(home, WORK, true)).error, /Corrupt JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

// Settings against the real command, in a temporary home.
async function openSettings(t, home) {
  const calls = [];
  fake.exec = async (_cmd, args) => {
    const payload = /runtime\/cli\.mjs$/.test(args?.[0] ?? "") ? JSON.parse(args.at(-1)) : null;
    if (payload?.action !== "instructions") return { code: 0, stdout: "" };
    calls.push(payload.op ?? "check");
    const { code, output } = await main(["--home", path.join(home, "app"), "command", JSON.stringify(payload)], { userHome: home });
    return { code, stdout: JSON.stringify(output) };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: { ...example } }, cx);
  const settle = async () => { for (let i = 0; i < 20; i++) await flush(); };
  await settle();
  t.after(() => s.close());
  const part = (name) => find(s.render(), `settings-instructions-${name}`);
  return { s, cx, calls, settle, part, press: async (name) => { click(part(name), cx); await settle(); } };
}

test("Settings shows the changes first, applies them, and says where the backup is", async (t) => {
  const home = makeHome(t, { ".claude-work/CLAUDE.md": "# Work\n" });
  const { calls, part, press } = await openSettings(t, home);
  assert.match(text(part("work")), /doesn't load your CLAUDE.md, doesn't load your rules/);
  await press("work-share");
  assert.match(text(part("work-preview")), /Back up ~\/\.claude-work\/CLAUDE\.md.*Link ~\/\.claude-work\/rules/s);
  assert.deepEqual(calls, ["check"]);
  await press("work-apply");
  assert.deepEqual(look(home).problems, []);
  assert.equal(part("work-preview"), null);
  assert.equal(part("work-share"), null);
  assert.match(text(part("work-note")), /^Backup: ~\/\.claude-work\/CLAUDE\.md\.relevo-backup-/);
});

test("a dismissed account hides until Show, and an error stays beside its row", async (t) => {
  const home = makeHome(t);
  const { part, press } = await openSettings(t, home);
  await press("work-dismiss");
  assert.equal(part("work"), null);
  assert.match(text(part("dismissed")), /Show 1 dismissed/);
  await press("dismissed");
  assert.match(text(part("work-dismiss")), /Restore/);
  await press("work-dismiss");
  assert.equal(part("dismissed"), null);
  await press("work-dismiss");
  assert.equal(part("work"), null, "a later dismissal hides it again");

  await press("dismissed");
  fs.writeFileSync(path.join(home, ".local/state/relevo/claude-instructions.json"), "{");
  await press("work-dismiss");
  assert.match(text(part("work-note")), /Corrupt JSON/);
});

test("Apply starts before Settings can close, and an older check can't undo its answer", async (t) => {
  const home = makeHome(t);
  const { s, cx, calls, settle, part, press } = await openSettings(t, home);
  const real = fake.exec;
  let answer;
  const stale = JSON.stringify({ accounts: [look(home)] });
  fake.exec = () => new Promise((resolve) => { answer = () => resolve({ code: 0, stdout: stale }); });
  s.loadInstructions(cx);
  await flush();
  fake.exec = real;
  await press("work-share");
  click(part("work-apply"), cx);
  assert.equal(calls.at(-1), "share", "started in the click");
  await settle();
  answer();
  await settle();
  assert.equal(part("work-share"), null);
});
