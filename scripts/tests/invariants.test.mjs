// Repository invariants: shared mod library symlinks stay valid and every mod manifest is sound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_READ } from "../../mods/relevo/lib/git.js";
import { QUIET } from "../../mods/relevo/runtime/worktree.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const modsDir = join(root, "mods");
const relevoLibDir = realpathSync(join(modsDir, "relevo", "lib"));

function collectFiles(dir, exts, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "test" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) collectFiles(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

// Replace JS comments with spaces while keeping line breaks and string literals intact.
function stripJsComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < source.length) {
          out += source[i];
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") { out += " "; i += 1; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < source.length) { out += "  "; i += 2; }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source[i] === "\n") line += 1;
  return line;
}

function extractBalanced(source, startIndex, openCh, closeCh) {
  let depth = 0;
  let i = startIndex;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === quote) { i += 1; break; }
        else i += 1;
      }
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return { text: source.slice(startIndex, i + 1), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

const REQUIRED_SHELL_FLAGS = [
  "--no-optional-locks",
  "-c core.fsmonitor=false",
  "-c diff.autoRefreshIndex=false",
  "-c core.hooksPath=/dev/null",
];

function hasReadGuard(argvText) {
  return /\.\.\.(?:GIT_READ|QUIET)\b/.test(argvText);
}

function auditGitSource(relPath, content) {
  const issues = [];
  if (relPath.endsWith(".sh")) {
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (/(?:^|[$(|;&\s])git\s+/.test(trimmed)) {
        for (const flag of REQUIRED_SHELL_FLAGS) {
          if (!trimmed.includes(flag)) {
            issues.push(`${relPath}:${i + 1}: shell git invocation missing "${flag}"`);
          }
        }
      }
    }
    return issues;
  }

  if (relPath === "mods/relevo/lib/trusted-git.js") return issues;

  const clean = stripJsComments(content);
  const sandboxAliases = new Set(["inSandbox", "sandboxGit", "outsideGit"]);
  for (const m of clean.matchAll(/(?:\b(?:const|let|var)\s+|,\s*|\(\s*)([A-Za-z_$][\w$]*)\s*=\s*sandbox\s*\(/g)) {
    sandboxAliases.add(m[1]);
  }

  // 1. Direct exec*/spawn* calls targeting "git".
  for (const m of clean.matchAll(/\b(exec|execFile|execSync|execFileSync|spawn|spawnSync)\s*\(\s*(['"])git\2\s*,\s*/g)) {
    const line = lineAt(clean, m.index);
    const argStart = m.index + m[0].length;
    const lineText = clean.split("\n")[line - 1] ?? "";
    // Narrow exemptions for runtime/run-git.mjs: bare test-only fallbacks and outsideGit's main execution call.
    if (relPath === "mods/relevo/runtime/run-git.mjs") {
      if (/\bbare\b/.test(lineText)) continue;
      if (clean[argStart] === "[") {
        const balanced = extractBalanced(clean, argStart, "[", "]");
        if (balanced && balanced.text.includes("core.hooksPath=/dev/null") && balanced.text.includes("core.fsmonitor=false")
          && balanced.text.includes("core.alternateRefsCommand=") && /\.\.\.PROTOCOLS\b/.test(balanced.text)) {
          continue;
        }
      }
    }
    if (clean[argStart] === "[") {
      const balanced = extractBalanced(clean, argStart, "[", "]");
      const argvText = balanced?.text ?? "";
      if (relPath === "mods/relevo/settings.js" && /^\[\s*(['"])--version\1\s*\]$/.test(argvText)) continue;
      if (/['"]fetch['"]/.test(argvText) && relPath !== "mods/relevo/runtime/run-git.mjs") {
        issues.push(`${relPath}:${line}: raw git fetch must run through outsideGit via env with PROTOCOLS and --no-tags`);
      } else if (!hasReadGuard(argvText)) {
        issues.push(`${relPath}:${line}: ${m[1]}("git", ...) missing ...GIT_READ or ...QUIET`);
      }
    } else {
      issues.push(`${relPath}:${line}: ${m[1]}("git", ...) passes non-literal args without sandbox or GIT_READ`);
    }
  }

  // 2. exec("env", [..., "git", ...]) calls.
  for (const m of clean.matchAll(/\b(exec|execFile|execSync|execFileSync|spawn|spawnSync)\s*\(\s*(['"])env\2\s*,\s*/g)) {
    const argStart = m.index + m[0].length;
    if (clean[argStart] !== "[") continue;
    const balanced = extractBalanced(clean, argStart, "[", "]");
    const argvText = balanced?.text ?? "";
    if (!/['"]git['"]/.test(argvText)) continue;
    const line = lineAt(clean, m.index);
    if (!hasReadGuard(argvText)) {
      issues.push(`${relPath}:${line}: ${m[1]}("env", [..., "git", ...]) missing ...GIT_READ or ...QUIET`);
    }
    if (/['"]fetch['"]/.test(argvText) && relPath !== "mods/relevo/runtime/run-git.mjs") {
      if (!/\.\.\.outside\.env\b/.test(argvText) || !/\boutsideGit\s*\(/.test(clean)) {
        issues.push(`${relPath}:${line}: git fetch via env must use outsideGit(...)`);
      }
      if (!/\.\.\.PROTOCOLS\b/.test(argvText)) {
        issues.push(`${relPath}:${line}: git fetch via env missing ...PROTOCOLS`);
      }
      if (!/['"]--no-tags['"]/.test(argvText)) {
        issues.push(`${relPath}:${line}: git fetch via env missing --no-tags`);
      }
      if (!/core\.alternateRefsCommand=/.test(argvText)) {
        issues.push(`${relPath}:${line}: git fetch via env missing core.alternateRefsCommand=`);
      }
    }
  }

  // 3. Array-form wrapper invocations like run(["git", ...]), runCommand(['git', ...]), runImpl(['git', ...]).
  for (const m of clean.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(\s*(?=\[\s*['"]git['"]\s*,)/g)) {
    const callee = m[1];
    if (sandboxAliases.has(callee)) continue;
    const argStart = m.index + m[0].length;
    const balanced = extractBalanced(clean, argStart, "[", "]");
    const argvText = balanced?.text ?? "";
    const line = lineAt(clean, m.index);
    if (/['"]fetch['"]/.test(argvText) && relPath !== "mods/relevo/runtime/run-git.mjs") {
      issues.push(`${relPath}:${line}: ${callee}(["git", "fetch", ...]) must use outsideGit with PROTOCOLS and --no-tags`);
    } else if (!hasReadGuard(argvText)) {
      issues.push(`${relPath}:${line}: ${callee}(["git", ...]) missing ...GIT_READ or ...QUIET`);
    }
  }

  // 4. Unsandboxed shell snippets invoking `git -C` via exec("sh", ["-c", ...]).
  const unsandboxedShellVars = new Set();
  for (const m of clean.matchAll(/\bexec(?:File|Sync|FileSync)?\s*\(\s*(['"])sh\1\s*,\s*\[\s*(['"])-c\2\s*,\s*/g)) {
    const exprStart = m.index + m[0].length;
    const rest = clean.slice(exprStart);
    const idMatch = /^([A-Za-z_$][\w$]*)\b/.exec(rest);
    if (idMatch) {
      unsandboxedShellVars.add(idMatch[1]);
    } else {
      const balanced = extractBalanced(clean, m.index + m[0].indexOf("["), "[", "]");
      const snippet = balanced?.text ?? "";
      if (/\bgit\b[^;\n]*-C\b/.test(snippet) && !snippet.includes("GIT_READ.join(")
        && !REQUIRED_SHELL_FLAGS.every((flag) => snippet.includes(flag))) {
        issues.push(`${relPath}:${lineAt(clean, m.index)}: unsandboxed sh -c git -C snippet missing GIT_READ`);
      }
    }
  }
  for (const name of unsandboxedShellVars) {
    const declRe = new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*([^;]+);`, "g");
    for (const dm of clean.matchAll(declRe)) {
      const rhs = dm[1];
      if (/\bgit\b[^;\n]*-C\b/.test(rhs) && !rhs.includes("GIT_READ.join(")
        && !REQUIRED_SHELL_FLAGS.every((flag) => rhs.includes(flag))) {
        issues.push(`${relPath}:${lineAt(clean, dm.index)}: unsandboxed shell variable ${name} invokes git -C without GIT_READ`);
      }
    }
  }

  return issues;
}

function collectSymlinks(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "test" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) out.push(full);
    else if (stat.isDirectory()) collectSymlinks(full, out);
  }
  return out;
}

test("every shared library symlink across companion mods resolves to mods/relevo/lib", () => {
  const links = collectSymlinks(modsDir);
  assert.ok(links.length > 0, "expected shared library symlinks across mods");
  for (const link of links) {
    const rawTarget = readlinkSync(link);
    assert.ok(!rawTarget.startsWith("/"), `symlink must stay relative: ${link} -> ${rawTarget}`);
    assert.ok(existsSync(link), `broken symlink: ${link} -> ${rawTarget}`);
    const real = realpathSync(link);
    assert.ok(real.startsWith(`${relevoLibDir}/`), `symlink must target mods/relevo/lib: ${link} -> ${real}`);
  }
});

test("every mod has a valid mod.json pointing to an existing entry file", () => {
  const mods = readdirSync(modsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(mods, ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs"]);
  for (const mod of mods) {
    const manifestPath = join(modsDir, mod, "mod.json");
    assert.ok(existsSync(manifestPath), `${mod}/mod.json missing`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(typeof manifest.place, "string", `${mod}/mod.json must declare place`);
    assert.ok(existsSync(join(modsDir, mod, "main.js")), `${mod}/main.js missing`);
  }
});

test("every unsandboxed git invocation across mods uses GIT_READ, and git fetch uses outsideGit with --no-tags", () => {
  const violations = [];
  // QUIET in runtime/worktree.mjs must contain every flag in GIT_READ so its callers inherit full read hardening.
  for (let i = 0; i < GIT_READ.length; i += 1) {
    if (GIT_READ[i] === "-c") {
      const kv = GIT_READ[i + 1];
      if (!QUIET.some((flag, idx) => flag === "-c" && QUIET[idx + 1] === kv)) {
        violations.push(`mods/relevo/runtime/worktree.mjs: QUIET missing -c ${kv}`);
      }
      i += 1;
    } else if (!QUIET.includes(GIT_READ[i])) {
      violations.push(`mods/relevo/runtime/worktree.mjs: QUIET missing ${GIT_READ[i]}`);
    }
  }

  // Self-test positive and negative samples so the scanner cannot pass vacuously.
  assert.deepEqual(auditGitSource("sample.js", 'const run = sandbox(exec);\nrun(["git", "status"]);'), []);
  assert.deepEqual(auditGitSource("sample.js", 'exec("git", [...GIT_READ, "-C", dir, "status"]);'), []);
  assert.ok(auditGitSource("sample.js", 'exec("git", ["-C", dir, "status"]);').length > 0, "must flag unguarded exec('git', ...)");
  assert.ok(auditGitSource("sample.js", 'run(["git", "-C", dir, "status"]);').length > 0, "must flag unguarded non-sandbox run(['git', ...])");
  assert.ok(
    auditGitSource("sample.js", "runCommand([\n  'git',\n  '-C', dir,\n  'rev-parse',\n]);").length > 0,
    "must flag multi-line unguarded runCommand(['git', ...])",
  );
  assert.ok(
    auditGitSource("sample.js", 'exec("git", [...GIT_READ, "-C", clone, "fetch", "--quiet", "origin", ref]);').length > 0,
    "must flag raw git fetch outside outsideGit",
  );

  const files = collectFiles(modsDir, [".js", ".mjs", ".sh"]).sort();
  for (const full of files) {
    const rel = relative(root, full);
    violations.push(...auditGitSource(rel, readFileSync(full, "utf8")));
  }
  assert.deepEqual(violations, [], `Unhardened git invocations found:\n${violations.join("\n")}`);
});
