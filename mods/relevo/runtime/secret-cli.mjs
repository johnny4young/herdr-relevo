// Pure JS/Node CLI for secret management: macOS Keychain (+ optional op:// 1Password resolution),
// scoped lookup (repo > machine > global), streaming output redaction, and Herdr ask labels.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  KEYCHAIN_SERVICE,
  LIKE_OP_REF,
  OP_REF,
  SECRET_ASK_PREFIX,
  buildRedactor,
  dropFolder,
  hasReviewerArgs,
  isReviewerTerminal,
  isValidSecretName,
  keychainAccount,
  normalizeScope,
  scopeChain,
} from "../lib/secrets.js";
import { gitRead } from "../lib/git.js";
import { baseBin } from "../lib/revive.js";
import { isAgent } from "../lib/terminals.js";
import { atomicText, ensurePrivateDir, readRegularJson, updateLocked, withFileLock } from "./store.mjs";

const cliPath = fileURLToPath(import.meta.url);
const STATE_ROOT_REL = path.join(".local", "state", "relevo");
// `security` may take 10 s each, and runs under the index lock.
const KEYCHAIN_WAIT_MS = 15000;
// `security -i` reads this much of a line, its end included, and runs what is left as another command.
const KEYCHAIN_LINE_BYTES = 4095;
const DROP_WAIT_MS = 5000;
const DROP_KEPT_MS = 60000;
const STOPS = ["SIGTERM", "SIGINT", "SIGHUP"];
const LOCAL_TID = /^[A-Za-z0-9][-A-Za-z0-9_]{0,79}$/;
const B64_PREFIX = "relevo:b64:";

function stateDir(home = os.homedir()) {
  const root = path.join(path.resolve(home), STATE_ROOT_REL);
  return ensurePrivateDir(path.join(root, "secrets"), root);
}

function validEntries(raw) {
  return Array.isArray(raw?.entries) ? raw.entries.filter((e) => e?.name && e?.scope) : [];
}

function readIndex(home) {
  const file = path.join(stateDir(home), "index.json");
  try {
    const read = readRegularJson(file);
    return read.status === "ok" ? validEntries(read.data) : [];
  } catch {
    return [];
  }
}

// `mutate` also changes the Keychain, so the index never disagrees with it; null leaves the index as it is.
function updateIndex(home, mutate) {
  const dir = stateDir(home), boundary = path.dirname(dir);
  const file = path.join(dir, "index.json");
  withFileLock(dir, ".index.json", () => {
    let prev = [];
    try {
      const read = readRegularJson(file);
      prev = read.status === "ok" ? validEntries(read.data) : [];
    } catch (err) {
      if (err?.code !== "CORRUPT_JSON") throw err;
    }
    const next = mutate(prev);
    if (next === null) return;
    atomicText(file, JSON.stringify({ version: 1, entries: next }, null, 2), { boundary });
  }, { boundary, waitMs: KEYCHAIN_WAIT_MS });
}

// Vault fallback (Linux or RELEVO_SECRET_BACKEND=vault): owner-only 0600 JSON file, rejecting symlinks.
export function createVaultStore(vaultPath) {
  const load = () => {
    const read = readRegularJson(vaultPath);
    if (read.status !== "ok") return {};
    return read.data && typeof read.data === "object" && !Array.isArray(read.data) ? read.data : {};
  };
  return {
    get(scope, name) {
      const data = load();
      const key = keychainAccount(scope, name);
      return typeof data[key] === "string" ? data[key] : null;
    },
    set(scope, name, value) {
      const key = keychainAccount(scope, name);
      updateLocked(vaultPath, (data) => {
        const next = data && typeof data === "object" && !Array.isArray(data) ? data : {};
        next[key] = value;
        return next;
      });
    },
    rm(scope, name) {
      const key = keychainAccount(scope, name);
      let existed = false;
      updateLocked(vaultPath, (data) => {
        const next = data && typeof data === "object" && !Array.isArray(data) ? data : {};
        existed = key in next;
        delete next[key];
        return next;
      });
      return existed;
    },
    list() {
      const data = load();
      return Object.keys(data).map((k) => {
        const sep = k.indexOf("::");
        return sep > 0 ? { scope: k.slice(0, sep), name: k.slice(sep + 2) } : null;
      }).filter(Boolean);
    },
  };
}

// macOS Keychain backend: wraps values in ASCII-only `relevo:b64:<base64>` and writes via `security -i`
// over stdin so secrets never appear in argv/ps and multiline/UTF-8 values survive `security -w` losslessly.
export function createKeychainStore({ home = os.homedir(), execSync = execFileSync } = {}) {
  return {
    get(scope, name) {
      const account = keychainAccount(scope, name);
      try {
        const out = String(execSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], {
          encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
        }) ?? "").replace(/\r?\n$/, "");
        if (out.startsWith(B64_PREFIX)) return Buffer.from(out.slice(B64_PREFIX.length), "base64").toString("utf8");
        return out;
      } catch {
        return null;
      }
    },
    set(scope, name, value) {
      const account = keychainAccount(scope, name);
      const encoded = `${B64_PREFIX}${Buffer.from(value, "utf8").toString("base64")}`;
      // Both `account` and `encoded` contain only safe ASCII tokens (no quotes, spaces, or newlines).
      const cmd = `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -w "${encoded}"\n`;
      const over = Buffer.byteLength(cmd) - KEYCHAIN_LINE_BYTES;
      if (over > 0) {
        const room = Math.max(0, Math.floor((encoded.length - B64_PREFIX.length - over) / 4) * 3);
        throw Error(`${name} is too long for the macOS Keychain: ${Buffer.byteLength(value)} bytes, and at most ${room} fit with this name and scope. Keep it in 1Password and save its op:// reference instead`);
      }
      updateIndex(home, (prev) => {
        // Its output and its error can repeat the value.
        try { execSync("security", ["-i"], { input: cmd, encoding: "utf8", timeout: 10000, stdio: ["pipe", "ignore", "ignore"] }); }
        catch (err) { throw Error(`The Keychain did not save ${name} (security: ${err?.status ?? err?.signal ?? err?.code ?? "no answer"})`); }
        const entries = prev.filter((e) => !(e.scope === scope && e.name === name));
        entries.push({ scope, name });
        return entries;
      });
    },
    rm(scope, name) {
      const account = keychainAccount(scope, name);
      let existed = false;
      updateIndex(home, (prev) => {
        try {
          execSync("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], {
            encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
          });
          existed = true;
        } catch { existed = false; }
        const next = prev.filter((e) => !(e.scope === scope && e.name === name));
        return next.length !== prev.length ? next : null;
      });
      return existed;
    },
    list() {
      return readIndex(home);
    },
  };
}

export function defaultStore({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  if (env.RELEVO_SECRET_BACKEND === "vault" || platform !== "darwin") {
    return createVaultStore(env.RELEVO_SECRET_VAULT || path.join(stateDir(home), "vault.json"));
  }
  return createKeychainStore({ home });
}

// One that can't be read is refused: a command would get the reference itself as its secret.
function isOpRef(name, raw) {
  if (OP_REF.test(raw)) return true;
  if (LIKE_OP_REF.test(raw)) throw Error(`${name} looks like a 1Password reference but can't be read as one. Save it starting with op://, on one line and without quotes`);
  return false;
}

function resolveOpValue(name, raw, execSync = execFileSync) {
  if (!isOpRef(name, raw)) return [raw];
  let resolved = "";
  try {
    resolved = String(execSync("op", ["read", "--no-newline", raw], {
      encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
    }) ?? "");
  } catch {
    throw Error(`1Password CLI could not resolve secret ${name}`);
  }
  if (!resolved) throw Error(`1Password returned an empty value for ${name}`);
  return [resolved, raw];
}

const NODE_VALUE_FLAGS = new Set([
  "-r", "--require", "--import", "-C", "--conditions", "--loader", "--experimental-loader",
  "--env-file", "--env-file-if-exists", "--title", "--redirect-warnings", "--diagnostic-dir",
]);
const BUN_VALUE_FLAGS = new Set([
  ...NODE_VALUE_FLAGS, "--cwd", "-c", "--config", "--preload", "--define", "--port", "--tsconfig-override",
]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-P"]);

function agentBinFromToken(token) {
  if (!token) return null;
  const s = String(token);
  const base = s.split("/").pop().replace(/\.(?:[cm]?js)$/, "");
  const direct = baseBin(base);
  if (direct) return direct;
  if (/(?:^|\/)@anthropic-ai\/claude-code(?:\/|@|$)/.test(s)) return "claude";
  if (/(?:^|\/)@openai\/codex(?:\/|@|$)/.test(s)) return "codex";
  return null;
}

function agentBinOf(argvOrLine) {
  if (!argvOrLine) return null;
  const tokens = Array.isArray(argvOrLine)
    ? argvOrLine.map(String).filter(Boolean)
    : String(argvOrLine).trim().split(/\s+/).filter(Boolean);
  let i = 0;
  for (let depth = 0; depth < 8 && i < tokens.length; depth++) {
    const cmd = tokens[i];
    const name = cmd.split("/").pop();
    const direct = agentBinFromToken(cmd);
    if (direct) return direct;
    if (name === "env") {
      i += 1;
      let splits = 0;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t === "--") { i += 1; break; }
        if ((t === "-S" || t === "--split-string") && i + 1 < tokens.length && splits < 4 && tokens.length < 256) {
          splits += 1;
          const split = tokens[i + 1].trim().split(/\s+/).filter(Boolean);
          tokens.splice(i, 2, ...split);
          continue;
        }
        if ((t.startsWith("--split-string=") || (t.startsWith("-S") && t.length > 2)) && splits < 4 && tokens.length < 256) {
          splits += 1;
          const raw = t.startsWith("--split-string=") ? t.slice("--split-string=".length) : t.slice(2);
          const split = raw.trim().split(/\s+/).filter(Boolean);
          tokens.splice(i, 1, ...split);
          continue;
        }
        if (ENV_VALUE_FLAGS.has(t)) { i += 2; continue; }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i += 1; continue; }
        break;
      }
      continue;
    }
    if (name === "node" || name === "bun") {
      const valueFlags = name === "bun" ? BUN_VALUE_FLAGS : NODE_VALUE_FLAGS;
      i += 1;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t === "--") { i += 1; break; }
        if (t === "-e" || t === "--eval" || t === "-p" || t === "--print") return null;
        if (valueFlags.has(t)) { i += 2; continue; }
        if (t.startsWith("-")) { i += 1; continue; }
        break;
      }
      if (name === "bun" && (tokens[i] === "run" || tokens[i] === "x")) {
        i += 1;
        while (i < tokens.length && tokens[i].startsWith("-")) {
          if (tokens[i] === "--") { i += 1; break; }
          if (BUN_VALUE_FLAGS.has(tokens[i])) { i += 2; continue; }
          i += 1;
        }
      }
      continue;
    }
    if (name === "npx" || name === "bunx") {
      i += 1;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t === "--") { i += 1; break; }
        if (t === "-p" || t === "--package") { i += 2; continue; }
        if (t.startsWith("-")) { i += 1; continue; }
        break;
      }
      continue;
    }
    return null;
  }
  return null;
}

function processInfoOf(pid, execSync = execFileSync) {
  try {
    const out = String(execSync("ps", ["-ww", "-o", "ppid=,args=", "-p", String(pid)], {
      encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }) ?? "").trim();
    const m = /^(\d+)\s*([\s\S]*)$/.exec(out);
    if (!m) return { ppid: 0, args: "" };
    return { ppid: Number(m[1]) || 0, args: m[2].trim() };
  } catch {
    return { ppid: 0, args: "" };
  }
}

function verifyCallerTerminal(env, execSync = execFileSync, { requireTerminal = true } = {}) {
  const tid = String(env.HC_TERMINAL_ID ?? "").trim();
  if (!tid) {
    if (requireTerminal) throw Error("relevo-secret ask/cancel requires a local Herdr terminal ($HC_TERMINAL_ID)");
    // Even without HC_TERMINAL_ID, block reviewer ancestors whose command lines carry distinctive reviewer markers.
    const seen = new Set();
    let pid = process.ppid;
    for (let i = 0; i < 64 && pid > 1 && !seen.has(pid); i++) {
      seen.add(pid);
      const info = processInfoOf(pid, execSync);
      if (info.args && hasReviewerArgs(info.args)) {
        throw Error("Reviewer agents cannot request or use secrets");
      }
      pid = info.ppid;
    }
    return null;
  }
  if (!LOCAL_TID.test(tid)) {
    throw Error("relevo-secret requires a valid local Herdr terminal id");
  }
  const raw = String(execSync("hc", ["get", "--json", tid], {
    encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
  }) ?? "");
  let term;
  try { term = JSON.parse(raw); } catch { term = null; }
  if (!term || term.error || (term.state && term.state !== "live")) {
    throw Error(`Terminal ${tid} is not live in herdr-core`);
  }
  const termPid = Number.isInteger(term.pid) && term.pid > 1 ? term.pid : 0;
  const fgPid = Number.isInteger(term.foreground?.pid) && term.foreground.pid > 1 ? term.foreground.pid : 0;
  const termPids = new Set([termPid, fgPid].filter(Boolean));
  if (!termPids.size) throw Error(`Could not verify process ancestry for terminal ${tid}`);

  const seen = new Set();
  const ancestorArgs = [];
  let pid = process.pid;
  let matched = termPids.has(pid);
  let reachedTermPid = false;
  let allInspectedHadArgs = true;
  // Walk up through the matched terminal PID to term.pid so an agent at foreground.pid or term.pid is inspected too.
  for (let i = 0; i < 64 && pid > 1 && !seen.has(pid); i++) {
    seen.add(pid);
    const info = processInfoOf(pid, execSync);
    if (info.args) ancestorArgs.push(info.args);
    else allInspectedHadArgs = false;
    if (termPids.has(pid)) matched = true;
    if (termPid && pid === termPid) {
      reachedTermPid = true;
      break;
    }
    if (matched && !termPid) break;
    pid = info.ppid;
  }
  if (!matched) throw Error(`This process does not belong to terminal ${tid}`);
  if (termPid && !reachedTermPid) throw Error(`Could not verify process ancestry for terminal ${tid}`);

  const ancestryComplete = reachedTermPid && allInspectedHadArgs;
  if (isReviewerTerminal(term, { ancestorArgs, ancestryComplete })) {
    throw Error("Reviewer agents cannot request or use secrets");
  }
  const labels = term.labels ?? {};
  const ancestorAgent = ancestorArgs.some((line) => Boolean(agentBinOf(line)))
    || Boolean(agentBinOf(term.foreground?.argv))
    || Boolean(agentBinOf(term.foreground?.name));
  const agent = !ancestryComplete
    || isAgent(term)
    || Boolean(term.agent)
    || Boolean(labels["herdr.role"] || labels["relevo.role"] || labels["agent.account"])
    || ancestorAgent;
  return { tid, term, isAgent: agent };
}

// Null until the whole JSON string is there: the panel may still be writing it.
function readDropped(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) { if (err?.code === "ENOENT") return null; throw err; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024 * 1024) throw Error("The value must be a regular file under 1 MiB");
    fs.fchmodSync(fd, 0o600);
    const text = fs.readFileSync(fd, "utf8");
    try { return String(JSON.parse(text)); } catch { return null; }
  } finally {
    fs.closeSync(fd);
  }
}

// Takes the value from a folder in drop/ and removes that folder however it ends. It may start before the value is there.
async function takeDropped(folder, home, waitMs) {
  const dir = fs.realpathSync(folder);
  if (path.dirname(dir) !== fs.realpathSync(dropFolder(home))) throw Error("The value's folder must be inside the secrets drop folder");
  const clear = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  const stop = () => { clear(); process.exit(1); };
  for (const signal of STOPS) process.once(signal, stop);
  let late = false;
  try {
    for (const from = Date.now(); Date.now() - from < waitMs && fs.existsSync(dir);) {
      const value = readDropped(path.join(dir, "value"));
      if (value !== null) return value;
      await sleep(20);
    }
    late = fs.existsSync(dir);
    throw Error("The value did not arrive");
  } finally {
    clear();
    // Herdr would make the folder again for a write still on its way: an empty file in its place refuses it.
    if (late) fs.writeFileSync(dir, "", { mode: 0o600 });
    for (const signal of STOPS) process.off(signal, stop);
  }
}

// What a save that was killed left behind. A save takes its value within seconds, so an older one is nobody's.
export function sweepDrops(home = os.homedir()) {
  const drop = dropFolder(home);
  let names = [];
  try { if (fs.lstatSync(drop).isDirectory()) names = fs.readdirSync(drop); } catch { /* no save yet */ }
  for (const name of names) {
    const left = path.join(drop, name);
    try {
      if (/^ask[-.]/.test(name) && Date.now() - fs.lstatSync(left).mtimeMs > DROP_KEPT_MS) fs.rmSync(left, { recursive: true, force: true });
    } catch { /* gone, or it can't be removed: the others still go */ }
  }
}

function safeBasename(dir) {
  if (!dir) return null;
  const base = path.basename(String(dir).replace(/\/+$/, ""));
  return base && base !== "." && base !== ".." && /^[A-Za-z0-9_.-]+$/.test(base) ? base : null;
}

function cleanGitEnv(env) {
  const merged = { ...process.env, ...(env ?? {}) };
  const out = {};
  for (const [k, v] of Object.entries(merged)) {
    if (v !== undefined && !k.startsWith("GIT_")) out[k] = v;
  }
  return out;
}

function hasEnclosingGitRepo(realTop, home = os.homedir(), realCommon = null) {
  let realHome = null;
  try { realHome = home ? fs.realpathSync.native(home) : null; } catch { realHome = null; }
  let dir = path.dirname(realTop);
  while (dir && dir !== path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    const stat = dir !== realHome ? fs.lstatSync(dotGit, { throwIfNoEntry: false }) : null;
    if (stat) {
      // Allow legitimate in-repo worktrees (e.g. <repo>/.claude/worktrees/<name>) whose enclosing .git IS realCommon.
      let realDotGit = null;
      if (stat.isDirectory()) {
        try { realDotGit = fs.realpathSync.native(dotGit); } catch { realDotGit = null; }
      }
      if (!realCommon || realDotGit !== realCommon) return true;
    }
    dir = path.dirname(dir);
  }
  return false;
}

function verifyGitLayout(top, own, common, home = os.homedir()) {
  const fail = () => { throw Error("Repository git metadata could not be verified"); };
  let realTop, realOwn, realCommon, dotGit, stat;
  try {
    realTop = fs.realpathSync.native(top);
    realOwn = fs.realpathSync.native(own);
    realCommon = fs.realpathSync.native(common);
    dotGit = path.join(realTop, ".git");
    stat = fs.lstatSync(dotGit);
  } catch {
    fail();
  }
  if (stat.isSymbolicLink()) fail();
  if (stat.isDirectory()) {
    if (fs.lstatSync(path.join(dotGit, "commondir"), { throwIfNoEntry: false })) fail();
    let realDotGit;
    try { realDotGit = fs.realpathSync.native(dotGit); } catch { fail(); }
    if (realDotGit !== realCommon || realDotGit !== realOwn) fail();
    return { realTop, realCommon };
  }
  if (!stat.isFile()) fail();

  const worktreesDir = path.join(realCommon, "worktrees");
  const commonRoot = realCommon.endsWith("/.git") ? realCommon.slice(0, -5) : realCommon;
  const commonInsideTop = realCommon === realTop || realCommon.startsWith(`${realTop}${path.sep}`)
    || commonRoot === realTop || commonRoot.startsWith(`${realTop}${path.sep}`);
  if (!commonInsideTop && !hasEnclosingGitRepo(realTop, home, realCommon) && path.dirname(realOwn) === worktreesDir) {
    try {
      const commonPtr = fs.readFileSync(path.join(realOwn, "commondir"), "utf8").trim();
      const gitdirPtr = fs.readFileSync(path.join(realOwn, "gitdir"), "utf8").trim();
      if (!commonPtr || !gitdirPtr) fail();
      const resolvedCommon = fs.realpathSync.native(path.resolve(realOwn, commonPtr));
      const resolvedGitdir = fs.realpathSync.native(path.resolve(realOwn, gitdirPtr));
      const realDotGit = fs.realpathSync.native(dotGit);
      if (resolvedCommon === realCommon && resolvedGitdir === realDotGit) {
        return { realTop, realCommon };
      }
    } catch { /* fail closed below */ }
    fail();
  }

  const modMatch = /^(.+?)\/\.git\/modules\/(.+)$/.exec(realCommon);
  if (realOwn === realCommon && modMatch) {
    try {
      const superDir = modMatch[1];
      const superDotGit = fs.lstatSync(path.join(superDir, ".git"), { throwIfNoEntry: false });
      const hasCommondir = fs.lstatSync(path.join(realCommon, "commondir"), { throwIfNoEntry: false });
      const realSuper = fs.realpathSync.native(superDir);
      if (superDotGit?.isDirectory() && !hasCommondir && realTop !== realSuper && realTop.startsWith(`${realSuper}${path.sep}`)) {
        return { realTop, realCommon };
      }
    } catch { /* fail closed below */ }
  }

  fail();
}

function repoScopeOf(dir, execSync = execFileSync, env = process.env, { verifyLayout = false, home = os.homedir() } = {}) {
  if (!dir) return { repo: null, isGit: false };
  let out = "";
  try {
    out = String(execSync(...gitRead("-C", dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"), {
      encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], env: cleanGitEnv(env),
    }) ?? "");
  } catch {
    return { repo: safeBasename(dir), isGit: false };
  }
  const lines = out.split(/\r?\n/).map((l) => l.trim().replace(/\/+$/, "")).filter(Boolean);
  if (lines.length < 3) return { repo: safeBasename(dir), isGit: false };
  const [top, own, common] = lines;
  if (verifyLayout) {
    const { realTop, realCommon } = verifyGitLayout(top, own, common, home);
    const root = realCommon.endsWith("/.git") ? realCommon.slice(0, -5) : realTop;
    return { repo: safeBasename(root), isGit: true };
  }
  const root = common.endsWith("/.git") ? common.slice(0, -5) : top;
  return { repo: safeBasename(root), isGit: true };
}

function isInsideDir(child, parent) {
  if (!child || !parent) return false;
  try {
    const realChild = fs.realpathSync.native(child);
    const realParent = fs.realpathSync.native(parent);
    return realChild === realParent || realChild.startsWith(`${realParent}${path.sep}`);
  } catch {
    return false;
  }
}

function resolveScopedRepo({ caller, flags, env, cwd, execSync, home = os.homedir() }) {
  if (!caller) {
    return flags.repo ?? env.RELEVO_REPO ?? repoScopeOf(cwd, execSync, env, { home }).repo;
  }
  const bound = caller.term.cwd
    ? repoScopeOf(caller.term.cwd, execSync, env, { verifyLayout: true, home })
    : { repo: null, isGit: false };
  const crossRepoError = (requested) => (bound.repo
    ? Error(`Terminal bound to "${bound.repo}" cannot access secrets for "${requested}"; open a tab in that repository or use --repo ${bound.repo}`)
    : Error(`Terminal has no bound repository and cannot access secrets for "${requested}"`));
  if (flags.repo !== undefined && (!bound.repo || flags.repo !== bound.repo)) {
    throw crossRepoError(flags.repo);
  }
  if (env.RELEVO_REPO && (!bound.repo || env.RELEVO_REPO !== bound.repo)) {
    throw crossRepoError(env.RELEVO_REPO);
  }
  if (flags.repo === undefined) {
    const current = cwd ? repoScopeOf(cwd, execSync, env, { verifyLayout: true, home }) : { repo: null, isGit: false };
    if (!bound.repo) {
      if (current.repo) throw crossRepoError(current.repo);
      return null;
    }
    if (current.repo && current.repo !== bound.repo) {
      if (!bound.isGit && !current.isGit && isInsideDir(cwd, caller.term.cwd)) {
        return bound.repo;
      }
      throw crossRepoError(current.repo);
    }
  }
  return bound.repo;
}

function readStdinSync() {
  return fs.readFileSync(0, "utf8");
}

function parseFlags(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      return { pos, flags, rest: args.slice(i + 1) };
    }
    if (a === "--json" || a === "--global") {
      flags[a.slice(2)] = true;
    } else if (a.startsWith("--") && i + 1 < args.length) {
      flags[a.slice(2)] = args[++i];
    } else {
      pos.push(a);
    }
  }
  return { pos, flags, rest: [] };
}

function scopeFromFlags(flags) {
  if (flags.scope) return normalizeScope(flags.scope);
  if (flags.repo) return normalizeScope(`repo:${flags.repo}`);
  if (flags.machine) return normalizeScope(`machine:${flags.machine}`);
  return "global";
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const home = deps.home ?? os.homedir();
  const env = deps.env ?? process.env;
  const host = deps.hostname ?? os.hostname();
  const cwd = deps.cwd ?? process.cwd();
  const execSync = deps.execSync ?? execFileSync;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  const [cmd, ...tail] = argv;
  const { pos, flags, rest } = parseFlags(tail);

  try {
    // Reject unauthorized callers before takeDropped so an agent cannot consume or delete an in-flight Reviews drop folder.
    if (cmd === "set") {
      const caller = verifyCallerTerminal(env, execSync, { requireTerminal: false });
      if (caller?.isAgent) {
        throw Error('Agent terminals cannot modify secrets; use relevo-secret ask NAME --why "..."');
      }
    }
    // Before anything can refuse the save, the store included: its folder goes either way.
    const dropped = cmd === "set" && flags["value-folder"] ? await takeDropped(flags["value-folder"], home, deps.dropWaitMs ?? DROP_WAIT_MS) : null;
    const store = deps.store ?? defaultStore({ home, env });
    if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
      stdout.write([
        "Usage: relevo-secret <set|rm|names|list|ask|cancel|run> [options]",
        "  set NAME [--repo SLUG | --machine HOST | --global]  Read secret from stdin",
        "  rm NAME [--repo SLUG | --machine HOST | --global]   Delete secret",
        "  names [--json]                                      List all secret names and scopes",
        "  list [--repo SLUG] [--json]                         List secrets reachable in scope",
        "  ask NAME --why TEXT                                 Ask human via masked Reviews card",
        "  cancel NAME                                         Clear pending secret ask label",
        "  run NAME[,NAME...] [--repo SLUG] -- CMD [ARGS...]   Inject secrets in env & redact output",
        "",
      ].join("\n"));
      return 0;
    }

    if (cmd === "set") {
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name (use A-Z, a-z, 0-9, _)");
      const scope = scopeFromFlags(flags);
      const raw = dropped ?? (deps.readInput ? await deps.readInput() : readStdinSync());
      const value = String(raw ?? "").replace(/\r?\n$/, "");
      if (!value) throw Error("Secret value cannot be empty");
      isOpRef(name, value);
      store.set(scope, name, value);
      if (flags["clear-ask"] && LOCAL_TID.test(flags["clear-ask"])) {
        try {
          execSync("hc", ["label", flags["clear-ask"], `${SECRET_ASK_PREFIX}${name}=`], {
            encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
          });
        } catch { /* terminal may have closed */ }
      }
      stdout.write(`Saved ${name} (${scope})\n`);
      return 0;
    }

    if (cmd === "rm") {
      const caller = verifyCallerTerminal(env, execSync, { requireTerminal: false });
      if (caller?.isAgent) throw Error("Agent terminals cannot remove secrets");
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      const scope = scopeFromFlags(flags);
      const removed = store.rm(scope, name);
      stdout.write(removed ? `Removed ${name} (${scope})\n` : `Not found: ${name} (${scope})\n`);
      return removed ? 0 : 1;
    }

    if (cmd === "names") {
      const caller = verifyCallerTerminal(env, execSync, { requireTerminal: false });
      if (caller?.isAgent) throw Error("Agent terminals cannot list all secrets; use relevo-secret list");
      const entries = store.list().sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
      if (flags.json) stdout.write(`${JSON.stringify(entries)}\n`);
      else stdout.write(entries.map((e) => `${e.name}\t${e.scope}`).join("\n") + (entries.length ? "\n" : ""));
      return 0;
    }

    if (cmd === "list") {
      const caller = verifyCallerTerminal(env, execSync, { requireTerminal: false });
      const repo = resolveScopedRepo({ caller, flags, env, cwd, execSync, home });
      const chain = scopeChain({ repo, machine: host });
      const entries = store.list();
      const reachable = new Map();
      for (const sc of [...chain].reverse()) {
        for (const e of entries) if (e.scope === sc && isValidSecretName(e.name)) reachable.set(e.name, sc);
      }
      const rows = [...reachable.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, scope]) => ({ name, scope }));
      if (flags.json) stdout.write(`${JSON.stringify(rows)}\n`);
      else stdout.write(rows.map((r) => `${r.name}\t${r.scope}`).join("\n") + (rows.length ? "\n" : ""));
      return 0;
    }

    if (cmd === "ask") {
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      const why = String(flags.why ?? "").trim().replace(/[\r\n]+/g, " ").slice(0, 200);
      if (!why) throw Error('Specify --why "what this secret is for"');
      const caller = verifyCallerTerminal(env, execSync, { requireTerminal: true });
      if (!caller.term.cwd) throw Error("Terminal has no bound repository; cannot request secrets");
      resolveScopedRepo({ caller, flags: {}, env, cwd, execSync, home });
      execSync("hc", ["label", caller.tid, `${SECRET_ASK_PREFIX}${name}=${why}`], {
        encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
      });
      stdout.write(`Requested ${name} in Reviews; wait for the human to provide it.\n`);
      return 0;
    }

    if (cmd === "cancel") {
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      const { tid } = verifyCallerTerminal(env, execSync, { requireTerminal: true });
      execSync("hc", ["label", tid, `${SECRET_ASK_PREFIX}${name}=`], {
        encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
      });
      stdout.write(`Cancelled request for ${name}.\n`);
      return 0;
    }

    if (cmd === "run") {
      const caller = verifyCallerTerminal(env, execSync, { requireTerminal: false });
      const names = String(pos[0] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!names.length || names.some((n) => !isValidSecretName(n))) throw Error("Specify NAME[,NAME...] before -- <command>");
      if (!rest.length) throw Error("Specify a command after --");
      const repo = resolveScopedRepo({ caller, flags, env, cwd, execSync, home });
      const chain = scopeChain({ repo, machine: host });
      const injected = {};
      const allSecretsToMask = [];
      const missing = [];
      for (const name of names) {
        let raw = null;
        for (const sc of chain) {
          const got = store.get(sc, name);
          if (got !== null) { raw = got; break; }
        }
        if (raw === null) {
          missing.push(name);
          continue;
        }
        const resolvedList = resolveOpValue(name, raw, execSync);
        injected[name] = resolvedList[0];
        allSecretsToMask.push(...resolvedList);
      }
      if (missing.length) {
        throw Error(`Missing secret(s): ${missing.join(", ")}. Ask the user with: relevo-secret ask ${missing[0]} --why "..."`);
      }
      const outRedactor = buildRedactor(allSecretsToMask);
      const errRedactor = buildRedactor(allSecretsToMask);
      const code = await new Promise((resolve) => {
        const child = spawnImpl(rest[0], rest.slice(1), {
          env: { ...env, ...injected },
          stdio: ["inherit", "pipe", "pipe"],
        });
        child.stdout?.on("data", (chunk) => {
          const text = outRedactor.push(chunk);
          if (text) stdout.write(text);
        });
        child.stderr?.on("data", (chunk) => {
          const text = errRedactor.push(chunk);
          if (text) stderr.write(text);
        });
        child.on("error", (err) => {
          stderr.write(`relevo-secret run failed: ${err.message}\n`);
          resolve(127);
        });
        child.on("close", (exitCode, sig) => {
          const outTail = outRedactor.flush();
          if (outTail) stdout.write(outTail);
          const errTail = errRedactor.flush();
          if (errTail) stderr.write(errTail);
          resolve(typeof exitCode === "number" ? exitCode : sig ? 128 : 1);
        });
      });
      return code;
    }

    throw Error(`Unknown subcommand: ${cmd}`);
  } catch (err) {
    stderr.write(`${err?.message ?? err}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === cliPath) {
  process.exitCode = await main();
}
