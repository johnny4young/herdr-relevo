import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { URL, fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import * as example from "../config.example.js";
import { summarizeDiagnostics, claudeInstructionRow } from "../lib/diagnostics.js";
import {
  IMPORT_LINE,
  DISMISSED_FILE,
  MAX_CLAUDE_MD_BYTES,
  resolveAccountDir,
  redactHome,
  hasNonWhitespaceContent,
  extractImportTargets,
  inspectClaudeInstructions,
  applyClaudeInstructions,
  setClaudeInstructionDismissed,
} from "../runtime/claude-instructions.mjs";
import { fake, resetFake } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";

const { Settings } = await import("../settings.js");
const { startDismissClaudeInstructions, startShareClaudeInstructions } = await import("../claude-instructions.js");
const CLI = fileURLToPath(new URL("../runtime/cli.mjs", import.meta.url));
const plain = (m) => JSON.parse(JSON.stringify({ ...m }));

beforeEach(resetFake);

function withTmpHome(fn, prefix = "relevo-claude-instr-") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function withTmpHomeAsync(fn, prefix = "relevo-claude-instr-") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function makeGlobal(home, { claudeMd = "# Global rules\n", rules = ["style.md"] } = {}) {
  const dir = path.join(home, ".claude");
  fs.mkdirSync(dir, { recursive: true });
  if (claudeMd !== null) fs.writeFileSync(path.join(dir, "CLAUDE.md"), claudeMd);
  if (rules !== null) {
    const rulesDir = path.join(dir, "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    for (const name of rules) fs.writeFileSync(path.join(rulesDir, name), `# ${name}\n`);
  }
  return dir;
}

const ACCOUNTS = [
  { key: "personal", label: "Personal", claudeDir: ".claude" },
  { key: "work", label: "Work", claudeDir: ".claude-work" },
  { key: "client", label: "Client", claudeDir: ".claude-client" },
];

test("resolveAccountDir confines paths under userHome and blocks traversal and prototype keys", () => {
  withTmpHome((home) => {
    const ok = resolveAccountDir(home, "./.claude-work/");
    assert.equal(ok.rel, ".claude-work");
    assert.equal(ok.display, "~/.claude-work");
    assert.equal(ok.abs, path.join(path.resolve(home), ".claude-work"));

    const nested = resolveAccountDir(home, ".config/claude-work");
    assert.equal(nested.rel, ".config/claude-work");
    assert.equal(nested.display, "~/.config/claude-work");

    for (const bad of ["", "  ", "/etc", "~/.claude-work", "..", "../outside", ".claude/../../outside", "__proto__", "constructor", "prototype", "a/__proto__/b", "bad\0dir"]) {
      assert.equal(resolveAccountDir(home, bad), null, `should reject ${JSON.stringify(bad)}`);
    }
    assert.equal(resolveAccountDir("/", ".claude-work"), null);
    assert.equal(resolveAccountDir("relative/home", ".claude-work"), null);
  });
});

test("redactHome hides both logical and realpath home prefixes", () => {
  withTmpHome((home) => {
    const real = fs.realpathSync(home);
    assert.equal(redactHome(`error at ${home}/.claude-work/CLAUDE.md`, home), "error at ~/.claude-work/CLAUDE.md");
    assert.equal(redactHome(`error at ${real}/.claude-work/CLAUDE.md`, home), "error at ~/.claude-work/CLAUDE.md");
  });
});

test("inspectClaudeInstructions returns hasGlobal=false when global instructions are absent or empty", () => {
  withTmpHome((home) => {
    fs.mkdirSync(path.join(home, ".claude-work"), { recursive: true });
    assert.deepEqual(inspectClaudeInstructions({ userHome: home, accounts: ACCOUNTS }), {
      hasGlobal: false,
      global: { claudeMd: false, rules: false },
      accounts: [],
    });

    // Whitespace + BOM CLAUDE.md and rules/ containing only .DS_Store still count as empty.
    makeGlobal(home, { claudeMd: "\uFEFF   \n\t\r\n", rules: [".DS_Store"] });
    assert.deepEqual(inspectClaudeInstructions({ userHome: home, accounts: ACCOUNTS }), {
      hasGlobal: false,
      global: { claudeMd: false, rules: false },
      accounts: [],
    });
  });
});

test("inspectClaudeInstructions detects global CLAUDE.md larger than 1 MiB via chunked read", () => {
  withTmpHome((home) => {
    const big = `${" ".repeat(MAX_CLAUDE_MD_BYTES + 1024)}hello\n`;
    makeGlobal(home, { claudeMd: big, rules: null });
    fs.mkdirSync(path.join(home, ".claude-work"), { recursive: true });
    assert.equal(hasNonWhitespaceContent(path.join(home, ".claude", "CLAUDE.md")), true);
    const res = inspectClaudeInstructions({ userHome: home, accounts: ACCOUNTS });
    assert.equal(res.hasGlobal, true);
    assert.deepEqual(res.global, { claudeMd: true, rules: false });
    assert.equal(res.accounts.length, 1);
    assert.equal(res.accounts[0].claudeMd, "missing");
    assert.equal(res.accounts[0].rules, null);
  });
});

test("inspectClaudeInstructions handles global rules-only and multiple secondary accounts", () => {
  withTmpHome((home) => {
    makeGlobal(home, { claudeMd: null, rules: ["style.md"] });
    fs.mkdirSync(path.join(home, ".claude-work"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude-client"), { recursive: true });
    const res = inspectClaudeInstructions({ userHome: home, accounts: ACCOUNTS });
    assert.equal(res.hasGlobal, true);
    assert.deepEqual(res.global, { claudeMd: false, rules: true });
    assert.deepEqual(res.accounts.map((a) => a.key), ["work", "client"]);
    for (const acct of res.accounts) {
      assert.equal(acct.ok, false);
      assert.equal(acct.canApply, true);
      assert.equal(acct.claudeMd, null);
      assert.equal(acct.rules, "missing");
      assert.deepEqual(acct.changes.map((c) => c.kind), ["link-rules"]);
      assert.ok(!acct.changes[0].summary.includes(home));
    }
  });
});

test("inspectClaudeInstructions skips nonexistent folders, primary .claude, symlinks to .claude, and non-Claude providers", () => {
  withTmpHome((home) => {
    makeGlobal(home);
    fs.symlinkSync(path.join(home, ".claude"), path.join(home, ".claude-alias"));
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    const res = inspectClaudeInstructions({
      userHome: home,
      accounts: [
        { key: "personal", label: "Personal", claudeDir: ".claude" },
        { key: "dot-slash", label: "DotSlash", claudeDir: "./.claude/" },
        { key: "alias", label: "Alias", claudeDir: ".claude-alias" },
        { key: "missing", label: "Missing", claudeDir: ".claude-not-created" },
        { key: "codex", label: "Codex", provider: "codex", claudeDir: ".codex" },
        { key: "escape", label: "Escape", claudeDir: "../outside" },
        { key: "proto", label: "Proto", claudeDir: "__proto__" },
      ],
    });
    assert.equal(res.hasGlobal, true);
    assert.deepEqual(res.accounts, []);
  });
});

test("direct imports: tilde, absolute home, relative, and backslash-escaped spaces count as imported", () => {
  withTmpHome((home) => {
    makeGlobal(home, { claudeMd: "# Global\n", rules: null });
    const variants = [
      ["a", "@~/.claude/CLAUDE.md\n"],
      ["b", `@${path.join(home, ".claude", "CLAUDE.md")}\n`],
      ["c", "@../.claude/CLAUDE.md\n"],
    ];
    for (const [k, body] of variants) {
      const dir = path.join(home, `.claude-${k}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "CLAUDE.md"), body);
    }
    const res = inspectClaudeInstructions({
      userHome: home,
      accounts: variants.map(([k]) => ({ key: k, label: k, claudeDir: `.claude-${k}` })),
    });
    for (const acct of res.accounts) {
      assert.equal(acct.claudeMd, "imported", `${acct.key} should be imported`);
      assert.equal(acct.ok, true);
    }
  });

  withTmpHome((home) => {
    makeGlobal(home, { claudeMd: "# Global\n", rules: null });
    const dir = path.join(home, ".claude-d");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), `Intro text\n@${path.join(home, ".claude", "CLAUDE.md").replace(/ /g, "\\ ")}\n`);
    const res = inspectClaudeInstructions({
      userHome: home,
      accounts: [{ key: "d", label: "d", claudeDir: ".claude-d" }],
    });
    assert.equal(res.accounts[0].claudeMd, "imported");
    assert.equal(res.accounts[0].ok, true);
  }, "relevo claude instr ");
});

test("conservative parsing: trailing punctuation, quoted paths, code blocks, inline code, HTML comments, and emails do not count", () => {
  withTmpHome((home) => {
    makeGlobal(home, { claudeMd: "# Global\n", rules: null });
    const nonImports = [
      ["punct", "@~/.claude/CLAUDE.md.\n"],
      ["quoted", '@"~/.claude/CLAUDE.md"\n'],
      ["fenced-bt", "```md\n@~/.claude/CLAUDE.md\n```\n"],
      ["fenced-tilde", "~~~markdown\n@~/.claude/CLAUDE.md\n~~~\n"],
      ["unclosed-fence", "````\n@~/.claude/CLAUDE.md\n```\nstill inside\n"],
      ["inline-code", "Use `@~/.claude/CLAUDE.md` to share rules.\n"],
      ["html-comment", "<!-- @~/.claude/CLAUDE.md -->\n"],
      ["email", "contact user@~/.claude/CLAUDE.md\n"],
    ];
    for (const [k, body] of nonImports) {
      const dir = path.join(home, `.claude-${k}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "CLAUDE.md"), body);
    }
    const res = inspectClaudeInstructions({
      userHome: home,
      accounts: nonImports.map(([k]) => ({ key: k, label: k, claudeDir: `.claude-${k}` })),
    });
    for (const acct of res.accounts) {
      assert.equal(acct.claudeMd, "missing-import", `${acct.key} must not count as imported`);
      assert.equal(acct.ok, false);
    }

    // Backtick inline triple-backtick span on one line is NOT a fence opening.
    const targets = extractImportTargets("```inline```\n@~/.claude/CLAUDE.md\n", { userHome: home, baseDir: path.join(home, ".claude-work") });
    assert.equal(targets.length, 1);
  });
});

test("BFS recursive imports: hop 4 ok, hop 5 missing-import, shortest path wins, cycles terminate", () => {
  withTmpHome((home) => {
    makeGlobal(home, { claudeMd: "# Global\n", rules: null });
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(work, { recursive: true });

    // Hop 4: CLAUDE.md -> a -> b -> c -> global
    fs.writeFileSync(path.join(work, "c.md"), "@~/.claude/CLAUDE.md\n");
    fs.writeFileSync(path.join(work, "b.md"), "@./c.md\n");
    fs.writeFileSync(path.join(work, "a.md"), "@./b.md\n");
    fs.writeFileSync(path.join(work, "CLAUDE.md"), "@./a.md\n");
    let res = inspectClaudeInstructions({ userHome: home, accounts: [{ key: "work", label: "Work", claudeDir: ".claude-work" }] });
    assert.equal(res.accounts[0].claudeMd, "imported");
    assert.equal(res.accounts[0].ok, true);

    // Hop 5: CLAUDE.md -> a -> b -> c -> d -> global
    fs.writeFileSync(path.join(work, "d.md"), "@~/.claude/CLAUDE.md\n");
    fs.writeFileSync(path.join(work, "c.md"), "@./d.md\n");
    res = inspectClaudeInstructions({ userHome: home, accounts: [{ key: "work", label: "Work", claudeDir: ".claude-work" }] });
    assert.equal(res.accounts[0].claudeMd, "missing-import");
    assert.equal(res.accounts[0].ok, false);

    // Shortest path wins: CLAUDE.md imports both 5-hop chain (@./a.md) AND direct 2-hop (@./d.md)
    fs.writeFileSync(path.join(work, "CLAUDE.md"), "@./a.md\n@./d.md\n");
    res = inspectClaudeInstructions({ userHome: home, accounts: [{ key: "work", label: "Work", claudeDir: ".claude-work" }] });
    assert.equal(res.accounts[0].claudeMd, "imported");

    // Cycle terminates cleanly without global import
    fs.writeFileSync(path.join(work, "x.md"), "@./y.md\n");
    fs.writeFileSync(path.join(work, "y.md"), "@./x.md\n");
    fs.writeFileSync(path.join(work, "CLAUDE.md"), "@./x.md\n");
    res = inspectClaudeInstructions({ userHome: home, accounts: [{ key: "work", label: "Work", claudeDir: ".claude-work" }] });
    assert.equal(res.accounts[0].claudeMd, "missing-import");
  });
});

test("symlinks, hardlinks, reversed rules symlink, oversized files, directories, and own rules are handled safely", () => {
  withTmpHome((home) => {
    const globalDir = makeGlobal(home);
    const globalMd = path.join(globalDir, "CLAUDE.md");
    const globalRules = path.join(globalDir, "rules");

    // Direct symlink to global CLAUDE.md and rules
    const linked = path.join(home, ".claude-linked");
    fs.mkdirSync(linked, { recursive: true });
    fs.symlinkSync(globalMd, path.join(linked, "CLAUDE.md"));
    fs.symlinkSync(globalRules, path.join(linked, "rules"));

    // Hardlink to global CLAUDE.md
    const hard = path.join(home, ".claude-hard");
    fs.mkdirSync(hard, { recursive: true });
    fs.linkSync(globalMd, path.join(hard, "CLAUDE.md"));
    fs.symlinkSync(globalRules, path.join(hard, "rules"));

    // Dotfile symlink whose target imports global CLAUDE.md
    const dotfiles = path.join(home, "dotfiles");
    fs.mkdirSync(dotfiles, { recursive: true });
    fs.writeFileSync(path.join(dotfiles, "work-ok.md"), `${IMPORT_LINE}\n# Work\n`);
    fs.writeFileSync(path.join(dotfiles, "work-no.md"), "# Work only\n");
    const dotOk = path.join(home, ".claude-dot-ok");
    fs.mkdirSync(dotOk, { recursive: true });
    fs.symlinkSync(path.join(dotfiles, "work-ok.md"), path.join(dotOk, "CLAUDE.md"));
    fs.symlinkSync(globalRules, path.join(dotOk, "rules"));

    // Dotfile symlink without import + own rules dir -> never mutated, canApply=false
    const dotNo = path.join(home, ".claude-dot-no");
    fs.mkdirSync(path.join(dotNo, "rules"), { recursive: true });
    fs.symlinkSync(path.join(dotfiles, "work-no.md"), path.join(dotNo, "CLAUDE.md"));

    // Oversized CLAUDE.md (> 1 MiB) + conflict directory
    const big = path.join(home, ".claude-big");
    fs.mkdirSync(big, { recursive: true });
    fs.writeFileSync(path.join(big, "CLAUDE.md"), Buffer.alloc(MAX_CLAUDE_MD_BYTES + 16, 0x61));
    fs.symlinkSync(globalRules, path.join(big, "rules"));

    const conflict = path.join(home, ".claude-conflict");
    fs.mkdirSync(path.join(conflict, "CLAUDE.md"), { recursive: true });
    fs.symlinkSync(globalRules, path.join(conflict, "rules"));

    const res = inspectClaudeInstructions({
      userHome: home,
      accounts: [
        { key: "linked", label: "Linked", claudeDir: ".claude-linked" },
        { key: "hard", label: "Hard", claudeDir: ".claude-hard" },
        { key: "dotOk", label: "DotOk", claudeDir: ".claude-dot-ok" },
        { key: "dotNo", label: "DotNo", claudeDir: ".claude-dot-no" },
        { key: "big", label: "Big", claudeDir: ".claude-big" },
        { key: "conflict", label: "Conflict", claudeDir: ".claude-conflict" },
      ],
    });
    const byKey = Object.fromEntries(res.accounts.map((a) => [a.key, a]));
    assert.equal(byKey.linked.claudeMd, "linked");
    assert.equal(byKey.linked.rules, "linked");
    assert.equal(byKey.linked.ok, true);
    assert.equal(byKey.hard.claudeMd, "linked");
    assert.equal(byKey.hard.ok, true);
    assert.equal(byKey.dotOk.claudeMd, "imported");
    assert.equal(byKey.dotOk.ok, true);
    assert.equal(byKey.dotNo.claudeMd, "own-symlink");
    assert.equal(byKey.dotNo.rules, "own");
    assert.equal(byKey.dotNo.ok, false);
    assert.equal(byKey.dotNo.canApply, false);
    assert.equal(byKey.dotNo.kept.length, 2);
    assert.equal(byKey.big.claudeMd, "unreadable");
    assert.equal(byKey.big.canApply, false);
    assert.equal(byKey.conflict.claudeMd, "conflict");
    assert.equal(byKey.conflict.canApply, false);

    // Reversed rules symlink: ~/.claude/rules -> ~/.claude-rev/rules
    const revHome = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-rev-"));
    try {
      const revAcct = path.join(revHome, ".claude-rev");
      fs.mkdirSync(path.join(revAcct, "rules"), { recursive: true });
      fs.writeFileSync(path.join(revAcct, "rules", "r.md"), "# r\n");
      fs.mkdirSync(path.join(revHome, ".claude"), { recursive: true });
      fs.symlinkSync(path.join(revAcct, "rules"), path.join(revHome, ".claude", "rules"));
      const rev = inspectClaudeInstructions({ userHome: revHome, accounts: [{ key: "rev", label: "Rev", claudeDir: ".claude-rev" }] });
      assert.equal(rev.accounts[0].rules, "linked");
      assert.equal(rev.accounts[0].ok, true);
    } finally {
      fs.rmSync(revHome, { recursive: true, force: true });
    }
  });
});

test("applyClaudeInstructions creates missing CLAUDE.md and links rules, and is idempotent", () => {
  withTmpHome((home) => {
    makeGlobal(home);
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(work, { recursive: true });
    const account = { key: "work", label: "Work", claudeDir: ".claude-work" };

    const first = applyClaudeInstructions({ userHome: home, account, expected: ["create-claude-md", "link-rules"] });
    assert.equal(first.ok, true);
    assert.deepEqual(first.applied, ["create-claude-md", "link-rules"]);
    assert.equal(first.backup, null);
    assert.equal(first.status.ok, true);
    assert.equal(fs.readFileSync(path.join(work, "CLAUDE.md"), "utf8"), `${IMPORT_LINE}\n`);
    assert.equal(fs.lstatSync(path.join(work, "CLAUDE.md")).mode & 0o777, 0o600);
    assert.equal(fs.realpathSync(path.join(work, "rules")), fs.realpathSync(path.join(home, ".claude", "rules")));

    // Second apply is a strict no-op
    const second = applyClaudeInstructions({ userHome: home, account, expected: ["create-claude-md", "link-rules"] });
    assert.equal(second.ok, true);
    assert.deepEqual(second.applied, []);
    assert.equal(second.backup, null);
    assert.equal(fs.readFileSync(path.join(work, "CLAUDE.md"), "utf8"), `${IMPORT_LINE}\n`);
  });
});

test("applyClaudeInstructions prepends preserving BOM, CRLF, and raw bytes, makes 0600 UTC backup, and keeps own rules/", () => {
  withTmpHome((home) => {
    makeGlobal(home);
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(path.join(work, "rules"), { recursive: true });
    fs.writeFileSync(path.join(work, "rules", "local.md"), "# Local\n");

    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const body = Buffer.concat([Buffer.from("# Work\r\nRule 1\r\n", "utf8"), Buffer.from([0xff, 0xfe]), Buffer.from("\r\n", "utf8")]);
    const raw = Buffer.concat([bom, body]);
    const target = path.join(work, "CLAUDE.md");
    fs.writeFileSync(target, raw, { mode: 0o640 });

    const account = { key: "work", label: "Work", claudeDir: ".claude-work" };
    const now = new Date("2026-12-27T01:02:03Z");
    const res = applyClaudeInstructions({ userHome: home, account, expected: ["prepend-import"], now });
    assert.equal(res.ok, true);
    assert.deepEqual(res.applied, ["prepend-import"]);
    assert.equal(res.backup, "~/.claude-work/CLAUDE.md.relevo-backup-20261227-010203");
    assert.ok(!res.backup.includes(home));

    const backupAbs = path.join(work, "CLAUDE.md.relevo-backup-20261227-010203");
    assert.deepEqual(fs.readFileSync(backupAbs), raw);
    assert.equal(fs.lstatSync(backupAbs).mode & 0o777, 0o600);

    const expectedUpdated = Buffer.concat([bom, Buffer.from(`${IMPORT_LINE}\r\n\r\n`, "utf8"), body]);
    assert.deepEqual(fs.readFileSync(target), expectedUpdated);
    assert.equal(fs.lstatSync(target).mode & 0o777, 0o640);

    // Existing rules/ directory was not replaced
    assert.equal(fs.lstatSync(path.join(work, "rules")).isDirectory(), true);
    assert.equal(fs.lstatSync(path.join(work, "rules")).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(work, "rules", "local.md"), "utf8"), "# Local\n");
    assert.equal(res.status.claudeMd, "imported");
    assert.equal(res.status.rules, "own");
    assert.equal(res.status.canApply, false);

    // Running again adds no duplicate import and no second backup
    const again = applyClaudeInstructions({ userHome: home, account, expected: ["prepend-import"], now });
    assert.equal(again.ok, true);
    assert.deepEqual(again.applied, []);
    assert.equal(again.backup, null);
    assert.equal(fs.readdirSync(work).filter((n) => n.includes(".relevo-backup-")).length, 1);
  });
});

test("applyClaudeInstructions checks confirmation integrity, TOCTOU before rename, and redacts partial failure", () => {
  withTmpHome((home) => {
    makeGlobal(home);
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(work, { recursive: true });
    const account = { key: "work", label: "Work", claudeDir: ".claude-work" };

    // Confirmation mismatch: expected only link-rules, but create-claude-md is also needed
    const mismatch = applyClaudeInstructions({ userHome: home, account, expected: ["link-rules"] });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.changed, true);
    assert.deepEqual(mismatch.applied, []);
    assert.equal(fs.existsSync(path.join(work, "CLAUDE.md")), false);
    assert.equal(fs.existsSync(path.join(work, "rules")), false);

    // TOCTOU: concurrent edit between read and rename aborts without overwriting
    const target = path.join(work, "CLAUDE.md");
    fs.writeFileSync(target, "# Old\n");
    const toctou = applyClaudeInstructions({
      userHome: home,
      account,
      expected: ["prepend-import", "link-rules"],
      beforeRename: () => fs.writeFileSync(target, "# Concurrent edit!\n"),
    });
    assert.equal(toctou.ok, false);
    assert.equal(fs.readFileSync(target, "utf8"), "# Concurrent edit!\n");
    assert.equal(fs.readdirSync(work).filter((n) => n.endsWith(".tmp")).length, 0);

    // Partial failure: prepend succeeds, then symlink fails -> returns backup + redacted error
    const partial = applyClaudeInstructions({
      userHome: home,
      account,
      expected: ["prepend-import", "link-rules"],
      symlinkImpl: () => { throw Object.assign(Error(`EACCES: permission denied, symlink '${path.join(home, ".claude", "rules")}' -> '${path.join(work, "rules")}'`), { code: "EACCES" }); },
    });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.applied, ["prepend-import"]);
    assert.ok(partial.backup?.startsWith("~/.claude-work/CLAUDE.md.relevo-backup-"));
    assert.ok(partial.error.includes("~/.claude/rules"));
    assert.ok(!partial.error.includes(home));
    assert.ok(!partial.backup.includes(home));
    assert.equal(partial.status.claudeMd, "imported");
    assert.equal(partial.status.rules, "missing");
  });
});

test("setClaudeInstructionDismissed persists, restores, blocks prototype keys, and handles corrupt JSON", async () => {
  await withTmpHomeAsync(async (home) => {
    makeGlobal(home);
    fs.mkdirSync(path.join(home, ".claude-work"), { recursive: true });

    const dis = await setClaudeInstructionDismissed({ userHome: home, claudeDir: ".claude-work", dismissed: true });
    assert.deepEqual(dis, { ok: true, claudeDir: ".claude-work", dismissed: true });
    const stateFile = path.join(home, DISMISSED_FILE);
    assert.equal(fs.lstatSync(stateFile).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), { version: 1, dismissed: { ".claude-work": true } });

    let inspected = inspectClaudeInstructions({ userHome: home, accounts: ACCOUNTS });
    assert.equal(inspected.accounts[0].dismissed, true);

    const restored = await setClaudeInstructionDismissed({ userHome: home, claudeDir: ".claude-work", dismissed: false });
    assert.deepEqual(restored, { ok: true, claudeDir: ".claude-work", dismissed: false });
    inspected = inspectClaudeInstructions({ userHome: home, accounts: ACCOUNTS });
    assert.equal(inspected.accounts[0].dismissed, false);

    // Rejects prototype key
    const badKey = await setClaudeInstructionDismissed({ userHome: home, claudeDir: "__proto__", dismissed: true });
    assert.equal(badKey.ok, false);

    // Corrupt JSON returns ok:false with ~/-redacted error and leaves file intact
    fs.writeFileSync(stateFile, "{corrupt json");
    const corrupt = await setClaudeInstructionDismissed({ userHome: home, claudeDir: ".claude-work", dismissed: true });
    assert.equal(corrupt.ok, false);
    assert.ok(!corrupt.error.includes(home));
    assert.ok(corrupt.error.includes("~"));
    assert.equal(fs.readFileSync(stateFile, "utf8"), "{corrupt json");
  });
});

test("summarizeDiagnostics emits claude instruction rows only when hasGlobal is true", () => {
  const none = summarizeDiagnostics({ claudeInstructions: null });
  assert.equal(none.some((r) => r.id.startsWith("claude-instructions-")), false);
  const empty = summarizeDiagnostics({ claudeInstructions: { hasGlobal: false, accounts: [] } });
  assert.equal(empty.some((r) => r.id.startsWith("claude-instructions-")), false);

  const sample = {
    hasGlobal: true,
    global: { claudeMd: true, rules: true },
    accounts: [
      {
        key: "work",
        label: "Work",
        claudeDir: ".claude-work",
        displayDir: "~/.claude-work",
        claudeMd: "missing",
        rules: "missing",
        ok: false,
        canApply: true,
        changes: [
          { kind: "create-claude-md", summary: "Create ~/.claude-work/CLAUDE.md with @~/.claude/CLAUDE.md" },
          { kind: "link-rules", summary: "Link ~/.claude-work/rules -> ~/.claude/rules" },
        ],
        kept: [],
        dismissed: false,
      },
      {
        key: "client",
        label: "Client",
        claudeDir: ".claude-client",
        displayDir: "~/.claude-client",
        claudeMd: "imported",
        rules: "linked",
        ok: true,
        canApply: false,
        changes: [],
        kept: [],
        dismissed: false,
      },
    ],
  };
  const rows = summarizeDiagnostics({ claudeInstructions: sample });
  const workRow = rows.find((r) => r.id === "claude-instructions-work");
  const clientRow = rows.find((r) => r.id === "claude-instructions-client");
  assert.equal(workRow.status, "warn");
  assert.equal(workRow.label, "Work instructions");
  assert.match(workRow.detail, /CLAUDE\.md.*rules/);
  assert.equal(workRow.claudeInstruction.canApply, true);
  assert.equal(clientRow.status, "ok");
  assert.match(clientRow.detail, /shares ~\/\.claude\/CLAUDE\.md and rules/);
  assert.deepEqual(claudeInstructionRow(sample.accounts[0]), workRow);
});

test("Settings UI: preview, apply, dismiss, show dismissed, restore, and error handling", async () => {
  const workWarn = {
    key: "work",
    label: "Work",
    claudeDir: ".claude-work",
    displayDir: "~/.claude-work",
    claudeMd: "missing-import",
    rules: "missing",
    ok: false,
    canApply: true,
    changes: [
      { kind: "prepend-import", summary: "Back up ~/.claude-work/CLAUDE.md and prepend @~/.claude/CLAUDE.md" },
      { kind: "link-rules", summary: "Link ~/.claude-work/rules -> ~/.claude/rules" },
    ],
    kept: [],
    dismissed: false,
  };
  let currentAccount = { ...workWarn };
  const cliCalls = [];
  let failDismiss = false;
  let failShare = false;

  fake.exec = (_cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const payload = JSON.parse(args.at(-1));
    cliCalls.push(payload);
    if (payload.action === "check-claude-instructions") {
      return { code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: true }, accounts: [currentAccount] } }) };
    }
    if (payload.action === "share-claude-instructions") {
      if (failShare) return { code: 1, stderr: "permission denied" };
      currentAccount = { ...currentAccount, claudeMd: "imported", rules: "linked", ok: true, canApply: false, changes: [] };
      return {
        code: 0,
        stdout: JSON.stringify({
          result: {
            ok: true,
            applied: ["prepend-import", "link-rules"],
            backup: "~/.claude-work/CLAUDE.md.relevo-backup-20261227-010203",
            kept: [],
            status: currentAccount,
          },
        }),
      };
    }
    if (payload.action === "dismiss-claude-instructions") {
      if (failDismiss) return { code: 0, stdout: JSON.stringify({ result: { ok: false, claudeDir: payload.claudeDir, dismissed: payload.dismissed, error: "Corrupt JSON state file: ~/.local/state/relevo/claude-instructions.json" } }) };
      currentAccount = { ...currentAccount, dismissed: payload.dismissed };
      return { code: 0, stdout: JSON.stringify({ result: { ok: true, claudeDir: payload.claudeDir, dismissed: payload.dismissed } }) };
    }
    return { code: 0, stdout: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: plain(example) }, cx);
  for (let i = 0; i < 6; i++) await flush();

  let tree = s.render();
  assert.ok(find(tree, "settings-health-claude-instructions-work"));
  assert.ok(find(tree, "settings-health-claude-instructions-work-share"));
  assert.equal(find(tree, "settings-health-claude-instructions-work-preview"), null);

  // Clicking Share opens preview without writing
  click(find(tree, "settings-health-claude-instructions-work-share"), cx);
  tree = s.render();
  assert.ok(find(tree, "settings-health-claude-instructions-work-preview"));
  assert.equal(cliCalls.some((c) => c.action === "share-claude-instructions"), false);
  assert.match(text(find(tree, "settings-health-claude-instructions-work-preview")), /Back up ~\/\.claude-work\/CLAUDE\.md/);

  // Dismiss failure surfaces error under row even when preview is closed and reverts optimistic dismiss
  click(find(tree, "settings-health-claude-instructions-work-cancel"), cx);
  failDismiss = true;
  click(find(s.render(), "settings-health-claude-instructions-work-dismiss"), cx);
  for (let i = 0; i < 6; i++) await flush();
  tree = s.render();
  assert.ok(find(tree, "settings-health-claude-instructions-work"));
  assert.match(text(find(tree, "settings-health-claude-instructions-work")), /Corrupt JSON/);

  // Dismiss succeeds -> row hides, Show 1 dismissed appears -> Show -> Restore brings it back
  failDismiss = false;
  click(find(s.render(), "settings-health-claude-instructions-work-dismiss"), cx);
  for (let i = 0; i < 6; i++) await flush();
  tree = s.render();
  assert.equal(find(tree, "settings-health-claude-instructions-work"), null);
  assert.match(text(find(tree, "settings-health-show-dismissed")), /Show 1 dismissed/);

  click(find(tree, "settings-health-show-dismissed"), cx);
  tree = s.render();
  assert.ok(find(tree, "settings-health-claude-instructions-work-restore"));
  click(find(tree, "settings-health-claude-instructions-work-restore"), cx);
  for (let i = 0; i < 6; i++) await flush();
  tree = s.render();
  assert.equal(find(tree, "settings-health-show-dismissed"), null);
  assert.ok(find(tree, "settings-health-claude-instructions-work-share"));

  // Share failure shows error in preview
  click(find(tree, "settings-health-claude-instructions-work-share"), cx);
  failShare = true;
  click(find(s.render(), "settings-health-claude-instructions-work-apply"), cx);
  for (let i = 0; i < 6; i++) await flush();
  assert.match(text(find(s.render(), "settings-health-claude-instructions-work-preview")), /permission denied/);

  // Apply succeeds -> passes expected, updates row to ok, shows backup notice
  failShare = false;
  click(find(s.render(), "settings-health-claude-instructions-work-apply"), cx);
  for (let i = 0; i < 6; i++) await flush();
  const shareCall = cliCalls.findLast((c) => c.action === "share-claude-instructions");
  assert.deepEqual(shareCall.expected, ["prepend-import", "link-rules"]);
  tree = s.render();
  assert.equal(find(tree, "settings-health-claude-instructions-work-preview"), null);
  assert.equal(find(tree, "settings-health-claude-instructions-work-share"), null);
  assert.match(text(find(tree, "settings-health-claude-instructions-work")), /shares ~\/\.claude\/CLAUDE\.md and rules/);
  assert.match(text(find(tree, "settings-health-claude-instructions-work")), /relevo-backup-20261227-010203/);
  s.close();
});

test("Settings UI: stale in-flight health refresh does not clobber Apply, and closing immediately still spawns node synchronously", async () => {
  let resolveSlowCheck;
  let slowCheckCount = 0;
  let shareStartedSync = false;
  const workWarn = {
    key: "work",
    label: "Work",
    claudeDir: ".claude-work",
    displayDir: "~/.claude-work",
    claudeMd: "missing",
    rules: null,
    ok: false,
    canApply: true,
    changes: [{ kind: "create-claude-md", summary: "Create ~/.claude-work/CLAUDE.md with @~/.claude/CLAUDE.md" }],
    kept: [],
    dismissed: false,
  };
  const workOk = { ...workWarn, claudeMd: "imported", ok: true, canApply: false, changes: [] };
  let applied = false;

  fake.exec = (_cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const payload = JSON.parse(args.at(-1));
    if (payload.action === "check-claude-instructions") {
      slowCheckCount += 1;
      if (slowCheckCount === 2) {
        return new Promise((resolve) => {
          resolveSlowCheck = () => resolve({ code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: false }, accounts: [workWarn] } }) });
        });
      }
      return { code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: false }, accounts: [applied ? workOk : workWarn] } }) };
    }
    if (payload.action === "share-claude-instructions") {
      shareStartedSync = true;
      applied = true;
      return { code: 0, stdout: JSON.stringify({ result: { ok: true, applied: ["create-claude-md"], backup: null, kept: [], status: workOk } }) };
    }
    return { code: 0, stdout: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: plain(example) }, cx);
  for (let i = 0; i < 6; i++) await flush();

  // Start a slow refresh, then open preview and apply while it is still pending.
  s.loadHealth(cx, { force: true });
  await flush();
  click(find(s.render(), "settings-health-claude-instructions-work-share"), cx);
  click(find(s.render(), "settings-health-claude-instructions-work-apply"), cx);
  assert.equal(shareStartedSync, true, "share-claude-instructions must start synchronously in click handler");
  for (let i = 0; i < 6; i++) await flush();

  // Now the older slow check resolves with stale warn state; it must NOT overwrite workOk.
  resolveSlowCheck?.();
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(find(s.render(), "settings-health-claude-instructions-work-share"), null);
  s.close();

  // Closing immediately after clicking Apply still spawns node synchronously with zero unhandled rejections.
  resetFake();
  let closeShareSpawned = false;
  let resolveShare;
  fake.exec = (_cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const payload = JSON.parse(args.at(-1));
    if (payload.action === "check-claude-instructions") {
      return { code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: false }, accounts: [workWarn] } }) };
    }
    if (payload.action === "share-claude-instructions") {
      closeShareSpawned = true;
      return new Promise((resolve) => { resolveShare = resolve; });
    }
    return { code: 0, stdout: "" };
  };
  const s2 = new Settings(), cx2 = fakeCx();
  s2.init({ config: plain(example) }, cx2);
  for (let i = 0; i < 6; i++) await flush();
  click(find(s2.render(), "settings-health-claude-instructions-work-share"), cx2);
  click(find(s2.render(), "settings-health-claude-instructions-work-apply"), cx2);
  assert.equal(closeShareSpawned, true);
  s2.close();
  cx2.dispose();
  resolveShare({ code: 1, stderr: "late failure after close" });
  await flush();
});

test("runtime/cli.mjs end-to-end subprocess handles check, share, and dismiss under isolated HOME", () => {
  withTmpHome((home) => {
    const appHome = path.join(home, ".config", "herdr-app");
    fs.mkdirSync(appHome, { recursive: true });
    makeGlobal(home);
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, "CLAUDE.md"), "# Work\n");

    const runCli = (payload) => JSON.parse(execFileSync(process.execPath, [CLI, "--home", appHome, "command", JSON.stringify(payload)], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    }));

    const checked = runCli({ action: "check-claude-instructions", accounts: ACCOUNTS });
    assert.equal(checked.result.hasGlobal, true);
    assert.equal(checked.result.accounts.length, 1);
    assert.equal(checked.result.accounts[0].key, "work");
    assert.equal(checked.result.accounts[0].ok, false);
    assert.ok(!JSON.stringify(checked).includes(home));

    const dismissed = runCli({ action: "dismiss-claude-instructions", claudeDir: ".claude-work", dismissed: true });
    assert.equal(dismissed.result.ok, true);
    assert.equal(runCli({ action: "check-claude-instructions", accounts: ACCOUNTS }).result.accounts[0].dismissed, true);

    const shared = runCli({
      action: "share-claude-instructions",
      account: { key: "work", label: "Work", claudeDir: ".claude-work" },
      expected: ["prepend-import", "link-rules"],
    });
    assert.equal(shared.result.ok, true);
    assert.equal(shared.result.status.ok, true);
    assert.ok(shared.result.backup.startsWith("~/.claude-work/CLAUDE.md.relevo-backup-"));
    assert.ok(!JSON.stringify(shared).includes(home));
    assert.equal(fs.realpathSync(path.join(work, "rules")), fs.realpathSync(path.join(home, ".claude", "rules")));
    assert.match(fs.readFileSync(path.join(work, "CLAUDE.md"), "utf8"), /^@~\/\.claude\/CLAUDE\.md\n\n# Work\n$/);
  });
});

test("Settings UI: restoring the last dismissed account resets showDismissedInstructions so later dismiss hides again", async () => {
  const workWarn = {
    key: "work",
    label: "Work",
    claudeDir: ".claude-work",
    displayDir: "~/.claude-work",
    claudeMd: "missing",
    rules: null,
    ok: false,
    canApply: true,
    changes: [{ kind: "create-claude-md", summary: "Create ~/.claude-work/CLAUDE.md with @~/.claude/CLAUDE.md" }],
    kept: [],
    dismissed: false,
  };
  let current = { ...workWarn };
  fake.exec = (_cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const payload = JSON.parse(args.at(-1));
    if (payload.action === "check-claude-instructions") {
      return { code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: false }, accounts: [{ ...current }] } }) };
    }
    if (payload.action === "dismiss-claude-instructions") {
      current = { ...current, dismissed: payload.dismissed };
      return { code: 0, stdout: JSON.stringify({ result: { ok: true, claudeDir: payload.claudeDir, dismissed: payload.dismissed } }) };
    }
    return { code: 0, stdout: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: plain(example) }, cx);
  for (let i = 0; i < 6; i++) await flush();

  // Dismiss -> Show 1 dismissed -> Restore -> Dismiss again must hide the row!
  click(find(s.render(), "settings-health-claude-instructions-work-dismiss"), cx);
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(find(s.render(), "settings-health-claude-instructions-work"), null);

  click(find(s.render(), "settings-health-show-dismissed"), cx);
  assert.equal(s.showDismissedInstructions, true);
  click(find(s.render(), "settings-health-claude-instructions-work-restore"), cx);
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(s.showDismissedInstructions, false);

  click(find(s.render(), "settings-health-claude-instructions-work-dismiss"), cx);
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(find(s.render(), "settings-health-claude-instructions-work"), null, "row should hide on subsequent dismiss");
  s.close();
});

test("extractImportTargets runs in linear time on adversarial unclosed comments and backtick runs", () => {
  withTmpHome((home) => {
    const baseDir = path.join(home, ".claude-work");
    const comments = `${"<!-- ".repeat(4000)}${"a".repeat(4000)}\n@~/.claude/CLAUDE.md\n`;
    const backticks = `x ${"`".repeat(4000)}${"a".repeat(12000)}\n@~/.claude/CLAUDE.md\n`;
    const t0 = performance.now();
    const r1 = extractImportTargets(comments, { userHome: home, baseDir });
    const r2 = extractImportTargets(backticks, { userHome: home, baseDir });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 100, `expected <100ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
  });
});

test("Settings UI: Apply and Dismiss cancel any in-flight loadHealth so stale results cannot clobber preview or rollback", async () => {
  let resolveSlowCheck;
  let resolveDismiss;
  let checkCount = 0;
  const workWarn = {
    key: "work",
    label: "Work",
    claudeDir: ".claude-work",
    displayDir: "~/.claude-work",
    claudeMd: "missing",
    rules: null,
    ok: false,
    canApply: true,
    changes: [{ kind: "create-claude-md", summary: "Create ~/.claude-work/CLAUDE.md with @~/.claude/CLAUDE.md" }],
    kept: [],
    dismissed: false,
  };
  fake.exec = (_cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const payload = JSON.parse(args.at(-1));
    if (payload.action === "check-claude-instructions") {
      checkCount += 1;
      if (checkCount === 2) {
        return new Promise((resolve) => {
          resolveSlowCheck = () => resolve({ code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: false }, accounts: [{ ...workWarn }] } }) });
        });
      }
      return { code: 0, stdout: JSON.stringify({ result: { hasGlobal: true, global: { claudeMd: true, rules: false }, accounts: [{ ...workWarn }] } }) };
    }
    if (payload.action === "dismiss-claude-instructions") {
      return new Promise((resolve) => {
        resolveDismiss = () => resolve({ code: 0, stdout: JSON.stringify({ result: { ok: true, claudeDir: ".claude-work", dismissed: true } }) });
      });
    }
    return { code: 0, stdout: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: plain(example) }, cx);
  for (let i = 0; i < 6; i++) await flush();

  // Start slow loadHealth (checkCount === 2), then start Dismiss before it resolves.
  s.loadHealth(cx, { force: true });
  await flush();
  click(find(s.render(), "settings-health-claude-instructions-work-dismiss"), cx);
  assert.equal(find(s.render(), "settings-health-claude-instructions-work"), null, "optimistic dismiss hides row");

  // Slow loadHealth resolves BEFORE dismiss finishes: must NOT overwrite optimistic dismissed state!
  resolveSlowCheck?.();
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(find(s.render(), "settings-health-claude-instructions-work"), null, "stale loadHealth must not restore dismissed row while dismiss is in flight");

  resolveDismiss?.();
  for (let i = 0; i < 6; i++) await flush();
  s.close();
});

test("startShareClaudeInstructions and startDismissClaudeInstructions redact home path from stderr and thrown errors", async () => {
  fake.home = "/Users/alice";
  fake.exec = () => ({ code: 1, stderr: "Error: ENOENT: no such file '/Users/alice/.claude-work/CLAUDE.md'\nstack..." });
  const shareRes = await startShareClaudeInstructions("node", { key: "work", label: "Work", claudeDir: ".claude-work" }, ["create-claude-md"]);
  assert.equal(shareRes.ok, false);
  assert.ok(!shareRes.error.includes("/Users/alice"), `leaked home path: ${shareRes.error}`);
  assert.ok(shareRes.error.includes("~/.claude-work/CLAUDE.md"));

  fake.exec = () => { throw Error("spawn EACCES /Users/alice/.local/state/relevo/claude-instructions.json"); };
  const dismissRes = await startDismissClaudeInstructions("node", ".claude-work", true);
  assert.equal(dismissRes.ok, false);
  assert.ok(!dismissRes.error.includes("/Users/alice"), `leaked home path: ${dismissRes.error}`);
  assert.ok(dismissRes.error.includes("~/.local/state/relevo/claude-instructions.json"));
});

test("1 MiB cap overflow on prepend is refused cleanly without writing an unreadable file or backup", () => {
  withTmpHome((home) => {
    makeGlobal(home, { claudeMd: "# Global\n", rules: null });
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(work, { recursive: true });
    const target = path.join(work, "CLAUDE.md");
    const nearCap = Buffer.alloc(MAX_CLAUDE_MD_BYTES - 5, 0x61);
    fs.writeFileSync(target, nearCap);

    const inspected = inspectClaudeInstructions({ userHome: home, accounts: [{ key: "work", label: "Work", claudeDir: ".claude-work" }] });
    assert.equal(inspected.accounts[0].canApply, false, "must not offer Apply when prepend would exceed 1 MiB");
    assert.equal(inspected.accounts[0].claudeMd, "unreadable");

    // Even if a file grows right before apply (race), applyClaudeInstructions refuses without backup or >1 MiB write.
    const small = Buffer.from("# Small\n", "utf8");
    fs.writeFileSync(target, small);
    const race = applyClaudeInstructions({
      userHome: home,
      account: { key: "work", label: "Work", claudeDir: ".claude-work" },
      expected: ["prepend-import"],
      beforeRead: () => fs.writeFileSync(target, nearCap),
    });
    assert.equal(race.ok, false);
    assert.match(race.error, /1 MiB/);
    assert.equal(race.backup, null);
    assert.deepEqual(fs.readFileSync(target), nearCap);
    assert.equal(fs.readdirSync(work).filter((n) => n.includes(".relevo-backup-")).length, 0);
  });
});
