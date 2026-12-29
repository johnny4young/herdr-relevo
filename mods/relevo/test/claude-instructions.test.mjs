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
  for (const body of ["", "# Work", `# Work\n\n    ${IMPORT}\n`, `\`${IMPORT}\``, `\`\`\`\n${IMPORT}\n\`\`\``, `~~~\n${IMPORT}`, `<!-- a\n${IMPORT} -->`, `me${IMPORT}`]) assert.ok(!loads(body), body);
  assert.ok(loads(`\`\`\`\ncode\n\`\`\`\n<!-- note --> ${IMPORT}`), "after code and a comment");
  for (const before of ["Use `<!--` to open.", "A stray ` here."]) assert.ok(loads(`${before}\n\n${IMPORT}\n\nAnother \` here.`), before);
  assert.ok(loads(`\`\`\`\ncode\n\`\`\`\`\n${IMPORT}\nand \`x\``), "a closing fence longer than its opening one");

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
  assert.deepEqual([r.error, r.backup, look(home).problems], [null, "~/.claude-work/CLAUDE.md.relevo-backup-20261227010203", []]);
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
  assert.equal(shareInstructions(home, WORK, look(home).changes).error, null);
  assert.deepEqual(look(home).problems, []);
  assert.equal(fs.readFileSync(at(home, "CLAUDE.md"), "utf8"), `${IMPORT}\n`);

  const linked = makeHome(t, { "dotfiles/claude/CLAUDE.md": "# Work\n" });
  fs.rmdirSync(path.join(linked, ".claude-work"));
  fs.symlinkSync(path.join(linked, "dotfiles/claude"), path.join(linked, ".claude-work"));
  const r = shareInstructions(linked, WORK, look(linked).changes);
  assert.deepEqual([r.error, look(linked).problems], [null, []]);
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
  assert.equal(fs.readFileSync(at(other, "CLAUDE.md"), "utf8"), "# Just written\n");
});

test("rules inside the account's folder count when they are the global ones, and the rest says what is there", (t) => {
  const rules = (fill) => { const home = makeHome(t, { ".claude-work/CLAUDE.md": IMPORT }); fill(at(home, "rules"), path.join(home, ".claude/rules")); return look(home).problems; };
  assert.deepEqual(rules((dir, global) => { fs.mkdirSync(dir); fs.symlinkSync(global, path.join(dir, "shared")); }), []);
  assert.deepEqual(rules((dir, global) => { fs.mkdirSync(dir); fs.symlinkSync(path.join(global, "style.md"), path.join(dir, "style.md")); }), []);
  assert.deepEqual(rules((dir) => fs.mkdirSync(dir)), ["its rules folder is empty"]);
  assert.deepEqual(rules((dir) => fs.symlinkSync("gone", dir)), ["its rules can't be read"]);
  const home = makeHome(t, {}, { rules: false });
  fs.symlinkSync("gone.md", at(home, "CLAUDE.md"));
  assert.deepEqual([look(home).problems, look(home).changes], [["its CLAUDE.md can't be read"], []]);
});

test("a folder that can't be searched is one account's problem", (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads anything");
  const home = makeHome(t), closed = path.join(home, ".claude-b");
  fs.mkdirSync(closed, { mode: 0o600 });
  assert.deepEqual(inspectInstructions(home, [{ key: "b", label: "B", claudeDir: ".claude-b" }, WORK]).map((a) => a.problems),
    [["its CLAUDE.md can't be read", "its rules can't be read"], ["doesn't load your CLAUDE.md", "doesn't load your rules"]]);
});

test("an edit saved while the import is added is kept", (t) => {
  const home = makeHome(t, { ".claude-work/CLAUDE.md": "# Work\n" }), { changes } = look(home), sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd) => { fs.writeFileSync(at(home, "CLAUDE.md"), "# Edited\n"); sync(fd); });
  assert.match(shareInstructions(home, WORK, changes).error, /files changed/);
  assert.equal(fs.readFileSync(at(home, "CLAUDE.md"), "utf8"), "# Edited\n");
  assert.deepEqual(fs.readdirSync(at(home, "")).filter((name) => name.endsWith(".new")), []);
});

test("a write that fails says why, without the home path", (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes anywhere");
  const home = makeHome(t);
  const { changes } = look(home);
  fs.chmodSync(path.join(home, ".claude-work"), 0o500);
  fs.symlinkSync(home, `${home}-link`);
  t.after(() => fs.rmSync(`${home}-link`));
  const errors = [home, `${home}-link`].map((h) => shareInstructions(h, WORK, changes).error);
  fs.chmodSync(path.join(home, ".claude-work"), 0o700);
  for (const error of errors) assert.match(error, /EACCES.*'~\/\.claude-work\//);
});

test("a dismissal is kept for the account until it is restored, and a broken file is not overwritten", async (t) => {
  const home = makeHome(t), file = path.join(home, ".local/state/relevo/claude-instructions.json");
  await dismissInstructions(home, WORK, true);
  assert.equal(look(home).dismissed, true);
  await dismissInstructions(home, { ...WORK, claudeDir: ".claude-work/" }, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).dismissed, [".claude-work"]);
  await dismissInstructions(home, WORK, false);
  assert.equal(look(home).dismissed, false);
  fs.writeFileSync(file, "{");
  assert.match((await dismissInstructions(home, WORK, true)).error, /Corrupt JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

// Settings against the real command, in a temporary home.
async function openSettings(t, home, config = { ...example }) {
  const calls = [];
  fake.exec = async (_cmd, args) => {
    const payload = /runtime\/cli\.mjs$/.test(args?.[0] ?? "") ? JSON.parse(args.at(-1)) : null;
    if (payload?.action !== "instructions") return { code: 0, stdout: "" };
    calls.push(payload.op ?? "check");
    const { code, output } = await main(["--home", path.join(home, "app"), "command", JSON.stringify(payload)], { userHome: home });
    return { code, stdout: JSON.stringify(output) };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config }, cx);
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

test("a check that fails keeps the rows and says so", async (t) => {
  const { s, cx, settle, part } = await openSettings(t, makeHome(t));
  const real = fake.exec, failed = () => find(s.render(), "settings-health-instructions");
  for (const [answer, says] of [[{ code: 1, stdout: '{"error":"EACCES"}' }, /not checked: EACCES/], [{ code: null, stdout: "" }, /not checked: No answer from Node/]]) {
    fake.exec = async () => answer;
    s.loadInstructions(cx);
    await settle();
    assert.match(text(failed()), says);
    assert.ok(part("work-share"));
  }
  fake.exec = real;
  s.loadInstructions(cx);
  await settle();
  assert.equal(failed(), null);
});

test("a change also updates the row of an account with the same folder", async (t) => {
  const home = makeHome(t);
  fs.symlinkSync(path.join(home, ".claude-work"), path.join(home, ".claude-same"));
  const { part, press } = await openSettings(t, home, { ...example, ACCOUNTS: [...example.ACCOUNTS, { ...example.ACCOUNTS[0], key: "same", label: "Same", claudeDir: ".claude-same" }] });
  assert.ok(part("same-share"));
  await press("work-share");
  await press("work-apply");
  assert.match(text(part("same")), /loads yours/);
});
