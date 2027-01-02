// Pure JS/Node CLI for secret management: macOS Keychain (+ optional op:// 1Password resolution),
// scoped lookup (repo > machine > global), streaming output redaction, and Herdr ask labels.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  KEYCHAIN_SERVICE,
  LIKE_OP_REF,
  OP_REF,
  SECRET_ASK_PREFIX,
  buildRedactor,
  dropFolder,
  isValidSecretName,
  keychainAccount,
  normalizeScope,
  scopeChain,
  secretFolder,
} from "../lib/secrets.js";
import { gitRead, githubRepo, withoutLogin } from "../lib/git.js";
import { baseBin } from "../lib/revive.js";
import { isAgent } from "../lib/terminals.js";
import { processIdentity } from "./process.mjs";
import { alive, atomicText, ensurePrivateDir, pause, readRegularJson, updateLocked, withFileLock } from "./store.mjs";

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

function readIndex(home, { strict = false } = {}) {
  const file = path.join(stateDir(home), "index.json");
  try {
    const read = readRegularJson(file);
    if (strict && read.status !== "missing" && !Array.isArray(read.data?.entries)) throw Error(`Not a list of secrets: ${file}`);
    return read.status === "ok" ? validEntries(read.data) : [];
  } catch (err) {
    if (strict) throw err;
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
    list(opts) {
      return readIndex(home, opts);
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

function parentPidOf(pid, execSync = execFileSync) {
  try {
    const out = String(execSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }) ?? "").trim();
    return Number(out) || 0;
  } catch {
    return 0;
  }
}

// Claude's reviewers are labelled; Codex's, the only ones with a shell, carry their permission profile in their arguments.
function isReviewerTerminal(term) {
  const labels = term.labels ?? {};
  return labels["herdr.role"] === "reviewer" || labels["relevo.role"] === "reviewer" || Boolean(labels["relevo.reviewer-session"])
    || (term.foreground?.argv ?? []).some((arg) => arg.startsWith('default_permissions="relevo_reviewer'));
}

const PERSON_HINT = "A person can run it in a Herdr tab's own shell, or in a terminal app outside Herdr.";

// Herdr names the agents it has recognized. Another has its account's label, or its program in front.
function isAgentTerminal(term, tid) {
  const labels = term.labels ?? {}, { name, argv } = term.foreground ?? {};
  if (isAgent(term) || labels["herdr.role"] || labels["relevo.role"] || labels["agent.account"]) return true;
  if (!argv?.length) throw Error(`Could not read what runs in terminal ${tid}. ${PERSON_HINT}`);
  return [name, ...argv.slice(0, 2)].some((word) => baseBin(word));
}

// The runs coordinator, as runtime/cli.mjs starts it. Another command made to look like it has no record, so it is refused.
export const isCoordinator = (argv) => argv?.at(-1) === "serve" && argv.at(-3) === "--home" && Boolean(argv.at(-4)?.endsWith("/runtime/cli.mjs"));

const checksDir = (home) => path.join(path.resolve(home), STATE_ROOT_REL, "secrets", "checks");

// For runCheck's `started`. One coordinator runs every repository's checks, so each check's repository is kept by its
// pid while it runs: the one `at` its folder, told before the check can change it, and its GitHub `slug`, or `fork`. The
// slug is the one its run began with, or origin's now when the run kept none.
// Without a record the check still runs, and is refused secrets. The start time is read each time, because on Linux it
// moves when the clock is set.
export function recordCheck({ folder, slug, fork }, home = os.homedir()) {
  const repo = { fork };
  if (!fork) try { const at = identify(folder), now = originOf(at, execFileSync); Object.assign(repo, { at, now, slug: slug ?? now }); } catch (err) { repo.problem = err.message; }
  return (pid) => {
    try {
      const file = path.join(checksDir(home), `${pid}.json`);
      atomicText(file, JSON.stringify({ ...repo, coordinator: { pid: process.pid, started: processIdentity(process.pid)?.started } }), { boundary: path.join(path.resolve(home), STATE_ROOT_REL) });
      return () => { try { fs.rmSync(file, { force: true }); } catch { /* sweepDrops takes it */ } };
    } catch { return null; }
  };
}

// A record left by a coordinator that was killed names that one: its pid and its start time both have to match.
function recordedCheck(pid, coordinator, home) {
  let read = {};
  try {
    const file = path.join(checksDir(home), `${pid}.json`);
    read = readRegularJson(file);
    // It is written right after the check starts.
    for (let tries = 0; read.status === "missing" && tries < 40; tries++) { pause(100); read = readRegularJson(file); }
  } catch { /* refused below */ }
  const none = "The runs coordinator kept no record of this check. If it has been running since before Relevo was updated, it has to finish its runs or restart first";
  if (read.status === "missing") throw Error(none);
  const { coordinator: by, folder, at, slug, now, fork, problem } = read.data ?? {};
  if (by?.pid !== coordinator || !by.started || by.started !== processIdentity(coordinator)?.started) throw Error("Could not tell which run this check belongs to");
  if (fork) throw Error("This check runs a pull request from another repository, or from one Relevo can't tell, so it gets no secrets");
  if (!at?.root) throw Error(folder ? none : problem ?? "Could not tell which run this check belongs to");
  return { at, slug, renamed: slug?.toLowerCase() === now?.toLowerCase() ? null : now ?? "none" };
}

function liveTerminal(tid, execSync) {
  if (!LOCAL_TID.test(tid)) return null;
  for (let tries = 0; ; tries++) {
    let term;
    try {
      term = JSON.parse(execSync("hc", ["get", "--json", tid], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }));
    } catch { return null; }
    if (!term || term.error || (term.state && term.state !== "live")) return null;
    // Herdr names the program in front about half a second after a terminal opens.
    if (term.foreground?.argv?.length || tries === 10) return term;
    pause(200);
  }
}

// What an agent starts with `hc run` has a terminal of its own, so the agent is looked for in the ones above it too.
// One above an agent can be gone: a run's agents outlive what started them. Under the
// coordinator there are only checks and what they start, whatever it looks like: Relevo opens no agent there.
function agentOf(tid, term, execSync) {
  let agent = null;
  for (let hops = 0; hops < 32; hops++) {
    if (isCoordinator(term.argv) || isCoordinator(term.foreground?.argv)) return { tid, check: true };
    if (isReviewerTerminal(term)) throw Error("Reviewer agents cannot request or use secrets");
    if (!agent && isAgentTerminal(term, tid)) agent = { tid, folder: secretFolder(term) };
    if (!term.parent) return agent;
    tid = term.parent;
    term = liveTerminal(tid, execSync);
    if (!term) break;
  }
  if (agent) return agent;
  throw Error(`Could not read what started this terminal (${tid}). ${PERSON_HINT}`);
}

// An agent's request goes on its own terminal, where its folder is the one Reviews saves for.
function verifyCallerTerminal(env, execSync = execFileSync, { requireTerminal = true, home } = {}) {
  const tid = String(env.HC_TERMINAL_ID ?? "").trim();
  if (!tid) {
    if (requireTerminal) throw Error("relevo-secret ask/cancel requires a local Herdr terminal ($HC_TERMINAL_ID)");
    return null;
  }
  if (!LOCAL_TID.test(tid)) {
    throw Error("relevo-secret requires a valid local Herdr terminal id");
  }
  const term = liveTerminal(tid, execSync);
  if (!term) throw Error(`Terminal ${tid} is not live in herdr-core`);
  const agent = agentOf(tid, term, execSync);
  const termPids = new Set([term.pid, term.foreground?.pid].filter((p) => Number.isInteger(p) && p > 1));
  if (!termPids.size) throw Error(`Could not verify process ancestry for terminal ${tid}`);
  const seen = new Set();
  let pid = process.pid, below = null;
  let matched = termPids.has(pid);
  for (let i = 0; !matched && i < 64; i++) {
    below = pid;
    pid = parentPidOf(pid, execSync);
    if (pid <= 1 || seen.has(pid)) break;
    seen.add(pid);
    if (termPids.has(pid)) matched = true;
  }
  if (!matched) throw Error(`This process does not belong to terminal ${tid}. ${PERSON_HINT}`);
  if (agent?.check) {
    if (agent.tid !== tid) throw Error("A run's check has to call relevo-secret itself, not through hc run");
    return { ...agent, agent: true, ...recordedCheck(below, pid, home) };
  }
  return agent ? { ...agent, agent: true } : { tid, agent: false };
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

// What a save or a coordinator that was killed left behind. A save takes its value within seconds, so an older one is
// nobody's.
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
  try {
    const checks = checksDir(home);
    for (const name of fs.readdirSync(checks)) if (/^\d+\.json$/.test(name) && !alive(parseInt(name, 10))) fs.rmSync(path.join(checks, name), { force: true });
  } catch { /* no check yet */ }
}

// What git prints, by lines. No answer is never taken for "no": it throws, unless git ends with `none`.
function gitLines(dir, execSync, read, none) {
  const [bin, args] = gitRead("-C", dir, ...read);
  // The folder decides, not the variables a hook or the caller set.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  try { return String(execSync(bin, args, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], env })).replace(/\n$/, "").split("\n"); }
  catch (err) { if (none && err?.status === none) return []; throw Error(noAnswer(dir)); }
}
const noAnswer = (dir) => `git gave no answer about ${dir}. Run git status there to see why`;

const real = fs.realpathSync.native;
const CONTROL = /\p{Cc}/u;
// The git folder `dir`'s own .git is, or names.
function gitAt(dir) {
  const at = path.join(dir, ".git");
  try {
    const st = fs.statSync(at);
    return st.isDirectory() ? real(at) : st.isFile() ? real(path.resolve(dir, /^gitdir: (.+?)\n*$/s.exec(fs.readFileSync(at, "utf8"))[1])) : null;
  } catch { return null; }
}

const inside = (dir, folder) => path.relative(dir, folder).split(path.sep)[0] !== "..";
// git skips an empty .git, and looks in the folder above.
function hasGit(dir) {
  const at = path.join(dir, ".git"), st = fs.lstatSync(at, { throwIfNoEntry: false });
  return Boolean(st) && !(st.isDirectory() && !fs.readdirSync(at).length);
}
function askGit(folder, execSync, none, ...what) {
  const lines = gitLines(folder, execSync, ["rev-parse", "--path-format=absolute", ...what], none);
  if (lines.length && (lines.length !== what.length || lines.some((line) => !(path.isAbsolute(line) || line === "true") || CONTROL.test(line)))) throw Error(noAnswer(folder));
  return lines;
}

// The repository a folder is in. `root` is the folder no other one has, the same before and after `git init`: the main
// checkout, for its worktrees too, or the git folder itself when it says of none. `git` is the git folder when that
// isn't the main checkout's own .git. An agent can write its checkout's .git: what that names is only its own when the
// git folder names the checkout back.
function identify(given, execSync = execFileSync) {
  let folder;
  try { folder = real(given); if (!given || !fs.statSync(folder).isDirectory()) throw Error("not a folder"); }
  catch (err) { throw Object.assign(Error(given ? `${given.replace(/\p{Cc}/gu, "?")} is not a folder on this machine` : "This agent's folder isn't known"), { gone: !given || err.code === "ENOENT" }); }
  // A person pastes it in a shell, in the command that links it.
  if (CONTROL.test(folder)) throw Error("The folder's name has control characters");
  let above = folder;
  for (; !hasGit(above); above = path.dirname(above)) if (above === path.dirname(above)) return { folder, root: folder };
  let found = askGit(folder, execSync, 128, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
  // git ends the same way for a bare repository, which has no checkout, and for one it can't read: only the first answers here.
  const bare = !found.length;
  if (bare) found = [above, ...askGit(folder, execSync, null, "--is-bare-repository", "--absolute-git-dir", "--git-common-dir").slice(1)];
  const [top, gitDir, common] = found.map((line) => real(line)), own = path.join(top, ".git"), named = path.basename(common) === ".git", main = gitDir === common;
  const within = bare && !named && inside(common, folder);
  // `own` as it is: a link to another worktree's .git is not its own.
  const listed = () => { try { return path.dirname(gitDir) === path.join(common, "worktrees") && real(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim())) === own; } catch { return false; } };
  if (!inside(top, folder) || !(within || gitAt(top) === gitDir) || !(main ? !named || common === own : listed())) {
    throw Error(`The .git in ${top} names a repository it is not a worktree of. If the folder was moved by hand, run git worktree repair in it`);
  }
  if (named) return { folder, root: main ? top : path.dirname(common), git: null };
  if (main) return { folder, root: within ? common : top, git: common };
  // A submodule's git folder says where its checkout is.
  const [back] = askGit(common, execSync, 128, "--show-toplevel"), checkout = back && gitAt(back) === common ? real(back) : null;
  return { folder, root: checkout ?? common, git: common, tree: true };
}

const originOf = (at, execSync) => (at.git === undefined ? null : githubRepo(withoutLogin(gitLines(at.folder, execSync, ["remote", "get-url", "origin"], 2)[0])));

// Which scopes each repository reads, by its `root`: two can be in folders with the same name. Only a person's commands
// write it. The first of `scopes` takes the saves, `origin` is the GitHub name they were linked under, and `was` keeps
// the scopes of another name it had.
const linksFile = (home) => path.join(path.resolve(home), STATE_ROOT_REL, "secrets", "links.json");
function readLinks(home) {
  const file = linksFile(home), scopes = (list) => Array.isArray(list) && list.every((scope) => scope?.startsWith?.("repo:") && normalizeScope(scope) === scope);
  try {
    const { status, data } = readRegularJson(file);
    if (status === "missing") return {};
    if (data && typeof data === "object" && !Array.isArray(data) && Object.entries(data).every(([root, e]) => path.isAbsolute(root) && scopes(e?.scopes) && scopes(e.was ?? []) && e.scopes.length + (e.was ?? []).length && (e.origin === null || typeof e.origin === "string"))) return data;
  } catch { /* told below */ }
  throw Error(`${file} isn't a list of links Relevo can read. Fix it, or move it away and link each repository again`);
}
function changeLinks(home, mutate) {
  stateDir(home);
  updateLocked(linksFile(home), () => { const links = readLinks(home); mutate(links); return links; }, { waitMs: 2 * KEYCHAIN_WAIT_MS });
}

// A repository with its scopes: `own` are linked, and `held` can be its own but aren't: its GitHub name's, its folder's
// name's, what it had under another origin or folder, and one saved for it alone.
function repoAt(at, slug, { home, store }) {
  const links = readLinks(home), { folder, root, git } = at, base = path.basename;
  if (slug?.includes("..")) slug = null;
  const key = at.tree && links[git] ? git : root;
  const entry = links[key], origin = slug?.toLowerCase() ?? null, same = `repo:${origin}`;
  const moved = Boolean(entry?.origin) && entry.origin !== origin, own = entry && !moved ? entry.scopes : [], was = [...(moved ? entry.scopes : []), ...(entry?.was ?? [])];
  const others = Object.keys(links).filter((other) => other !== key), users = (scope) => others.filter((other) => links[other].scopes.includes(scope) && fs.existsSync(other));
  // Of one that only says it has the same git folder, of a folder around this one, or where this one was before it moved.
  const lost = others.flatMap((other) => {
    if (git && (other === git || gitAt(other) === git)) return links[other].scopes;
    if (inside(other, folder) && (git === undefined || inside(root, other))) return links[other].scopes;
    const maybe = base(other) === base(key) && [null, origin].includes(links[other].origin) && !fs.existsSync(other);
    return maybe ? links[other].scopes.filter((scope) => !scope.includes("/") || scope.toLowerCase() === same) : [];
  });
  const names = (git ? [base(folder), base(key)] : [base(root)]).filter((name) => /^[A-Za-z0-9_.-]+$/.test(name) && !name.includes(".."));
  const unique = `repo:${base(key === git && base(key).startsWith(".") ? path.dirname(key) : key).replace(/[^A-Za-z0-9_-]+/g, "-") || "folder"}.${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
  const github = slug ? [`repo:${slug}`, same, ...store.list().map((e) => e.scope).filter((scope) => scope.toLowerCase() === same)] : [];
  const held = [...new Set([...was, ...names.map((name) => `repo:${name}`), ...github, ...lost, unique])].filter((scope) => !own.includes(scope));
  return { folder, key, names, slug, origin, same, entry, moved, own, was, users, held, unique };
}

// The repository's links once `scope` is one of them.
const withScope = ({ origin, own, was }, scope) => ({ origin, scopes: [...new Set([...own, scope])], ...(was.some((s) => s !== scope) ? { was: was.filter((s) => s !== scope) } : {}) });

const quote = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;
const linkCommand = (repo, scope) => `node ${quote(cliPath)} link --scope ${scope} --from-cwd ${quote(repo.folder)}`;
const personLinks = (repo, scope) => `a person runs relevo-secret link once: ${linkCommand(repo, scope)}`;

// Where a caller's secrets are. An agent gets its own repository's, wherever it runs the command. A person's shell
// still reads `loose`, the scope of the folder's name.
function scopesFor(caller, flags, { env, cwd, host, home, execSync, store }) {
  const rest = scopeChain({ machine: host }), named = caller?.agent ? null : flags.repo ?? env.RELEVO_REPO;
  if (named) return { own: scopeChain({ repo: named }).slice(0, -1), rest };
  let at = caller?.at;
  // A check's repository and `slug` are the ones its run began with: its code can change both.
  try { at ??= identify(caller?.agent ? caller.folder : cwd, execSync); }
  catch (err) {
    if (!err.gone || flags.repo) throw err;
    return { own: [], rest, note: `${err.message}, so only the secrets of this machine and of every repository are read\n` };
  }
  const repo = repoAt(at, caller?.at ? caller.slug : originOf(at, execSync), { home, store }), { own, held, names, slug } = repo;
  if (!caller?.agent) {
    const loose = names.slice(0, 1).map((name) => `repo:${name}`).find((scope) => !own.includes(scope));
    return { repo, own: loose ? [...own, loose] : own, loose, rest };
  }
  repo.renamed = caller.renamed;
  if (!flags.repo) return { repo, own, held, rest };
  const mine = [...new Set([...names, slug, ...own.map((scope) => scope.slice(5))].filter(Boolean))], asked = (scope) => scope.slice(5).toLowerCase() === flags.repo.toLowerCase();
  if (!mine.some((name) => asked(`repo:${name}`))) throw Error(`This ${caller.check ? "check" : "agent"} works in ${mine.join(", ") || "no repository"} and cannot use secrets for ${flags.repo}`);
  return { repo, own: own.filter(asked), held: held.filter(asked), skipped: [...own, ...held].filter((scope) => !asked(scope)), rest };
}

// The first scope with `name`, and which list it is in. One that is `held` or `skipped` is refused: what the machine
// has under that name can be something else.
function locate(name, at, read) {
  for (const list of ["own", "held", "skipped", "rest"]) {
    for (const scope of at[list] ?? []) { const raw = read(scope, name); if (raw !== null) return { scope, raw, list: scope === at.loose ? "loose" : list }; }
  }
  return null;
}
const refused = (found) => found?.list === "held" || found?.list === "skipped";
function wordsFor({ repo }, names, { scope, list }) {
  if (list === "skipped") return `${scope} has ${names}, and isn't the scope --repo asks for. Leave --repo out`;
  // Linking can't help: the run keeps the name it began with.
  if (repo.moved && repo.renamed) return `${scope} has ${names}, but this folder is linked as ${repo.entry.origin}, and this check's run began when its origin was ${repo.slug}, which is ${repo.renamed} now. Start a new run`;
  const users = repo.users(scope);
  const why = repo.moved && repo.was.includes(scope) ? `was linked to this folder when its origin was ${repo.entry.origin}, which isn't what it is now`
    : users.length ? `is linked to ${users.join(", ")}, not to this repository` : "isn't linked to this repository";
  if (list === "loose") return `${scope} has ${names}, and ${why}: any folder named ${repo.names[0]} can read it here. If it belongs here, ${personLinks(repo, scope)}`;
  return `${scope} has ${names}, but ${why}. If that isn't this repository's, save a value for this one. If it is, ${personLinks(repo, scope)}`;
}

// Where a save for this repository goes, or the scope that is `taken`: a name its origin gives is anyone's to write, so
// one in use is never added to.
function placeFor(repo, name, store) {
  if (repo.own.length) return { scope: repo.own[0] };
  if (!repo.slug) return { scope: repo.unique };
  let entries;
  try { entries = store.list({ strict: true }); }
  catch { return { error: `Could not read the list of saved secrets, so ${repo.same} may be in use`, link: linkCommand(repo, repo.same) }; }
  const taken = repo.held.filter((s) => s.toLowerCase() === repo.same).find((s) => repo.users(s).length || store.get(s, name) !== null || entries.some((e) => e.scope === s));
  return taken ? { taken, by: repo.users(taken), link: linkCommand(repo, taken) } : { scope: repo.same };
}
function saveScope(repo, name, store) {
  const { scope, taken, by, error } = placeFor(repo, name, store);
  if (scope) return scope;
  if (error) throw Error(`${error}. If it isn't another repository's, ${personLinks(repo, repo.same)}`);
  throw Error(`${taken} is already in use${by.length ? ` by ${by.join(", ")}` : ""}. If this is another repository, link ${repo.unique} instead. If it is the same one, ${personLinks(repo, taken)}`);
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
    } else if (a.startsWith("--") && (i + 1 < args.length || a === "--from-cwd")) {
      flags[a.slice(2)] = args[++i] ?? "";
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

const SUBCOMMANDS = new Set(["set", "rm", "names", "link", "unlink", "where", "list", "ask", "cancel", "run"]);
const PERSON_ONLY = new Set(["set", "rm", "names", "link", "unlink", "where"]);
const CHECK_CAN = new Set(["list", "run"]);
const USES_FOLDER = new Set(["set", "rm", "link", "unlink", "where"]);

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
    // Before a save takes its value: an agent can't use up the folder Reviews left for one.
    const caller = SUBCOMMANDS.has(cmd) ? verifyCallerTerminal(env, execSync, { requireTerminal: cmd === "ask" || cmd === "cancel", home }) : null;
    if (caller?.check && !CHECK_CAN.has(cmd)) throw Error(`A run's check can only use relevo-secret list and run. ${PERSON_HINT}`);
    if (caller?.agent && PERSON_ONLY.has(cmd)) {
      throw Error(`Only a person can use relevo-secret ${cmd}; an agent asks with: relevo-secret ask NAME --why "...". ${PERSON_HINT}`);
    };
    // Before anything else can refuse the save, the store included: its folder goes either way.
    const dropped = cmd === "set" && flags["value-folder"] ? await takeDropped(flags["value-folder"], home, deps.dropWaitMs ?? DROP_WAIT_MS) : null;
    const from = flags["from-cwd"];
    if (from === "") throw Error("Specify a folder after --from-cwd");
    if (from !== undefined && !USES_FOLDER.has(cmd)) throw Error(`relevo-secret ${cmd} doesn't use --from-cwd`);
    if (from !== undefined && (flags.repo || flags.machine || flags.global || (flags.scope && cmd === "rm"))) throw Error("--from-cwd already says which scope: leave the other one out");
    const store = deps.store ?? defaultStore({ home, env });
    const repoIn = (folder) => { const at = identify(folder, execSync); return repoAt(at, originOf(at, execSync), { home, store }); };
    if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
      stdout.write([
        "Usage: relevo-secret <set|rm|names|list|ask|cancel|run> [options]",
        "  set NAME [--from-cwd DIR | --repo SLUG | --machine HOST | --global]  Read secret from stdin",
        "  rm NAME [--from-cwd DIR | --repo SLUG | --machine HOST | --global]  Delete secret",
        "  names [--json]                                      List all secret names and scopes",
        "  link --scope repo:NAME [--from-cwd DIR]             Let a folder's repository read a scope (unlink: stop)",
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
      const repo = from !== undefined ? repoIn(from) : null;
      const scope = repo ? saveScope(repo, name, store) : scopeFromFlags(flags);
      // What the person was shown before typing the value.
      if (repo && flags.scope && flags.scope !== scope) throw Error(`${name} would now be saved in ${scope}, not in ${flags.scope}. Check the folder's origin and try again`);
      const raw = dropped ?? (deps.readInput ? await deps.readInput() : readStdinSync());
      const value = String(raw ?? "").replace(/\r?\n$/, "");
      if (!value) throw Error("Secret value cannot be empty");
      isOpRef(name, value);
      if (!repo || repo.own.length) store.set(scope, name, value);
      // Linked only once the value is saved, and no other save can take the scope meanwhile.
      else changeLinks(home, (links) => {
        const now = links[repo.key], next = withScope(repo, scope), is = (entry) => JSON.stringify(now) === JSON.stringify(entry);
        if (!(is(repo.entry) || is(next)) || Object.keys(links).some((key) => key !== repo.key && links[key].scopes.includes(scope) && fs.existsSync(key))) throw Error("Another command linked this repository or its scope just now. Try again");
        store.set(scope, name, value);
        links[repo.key] = next;
      });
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
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      const repo = from !== undefined ? repoIn(from) : null, scope = repo ? repo.own.find((s) => store.get(s, name) !== null) : scopeFromFlags(flags);
      if (!scope) throw Error(`${name} isn't in a scope linked to ${repo.folder}`);
      const removed = store.rm(scope, name);
      stdout.write(removed ? `Removed ${name} (${scope})\n` : `Not found: ${name} (${scope})\n`);
      return removed ? 0 : 1;
    }

    if (cmd === "names") {
      const entries = store.list().sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
      if (flags.json) stdout.write(`${JSON.stringify(entries)}\n`);
      else stdout.write(entries.map((e) => `${e.name}\t${e.scope}`).join("\n") + (entries.length ? "\n" : ""));
      return 0;
    }

    if (cmd === "where") {
      const name = pos[0], repo = repoIn(from ?? cwd);
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      // For the card in Reviews, before the person types the value.
      const place = placeFor(repo, name, store), found = place.scope ? locate(name, repo, store.get) : null;
      stdout.write(`${JSON.stringify({ ...place, ...(refused(found) ? { held: found.scope, link: linkCommand(repo, found.scope) } : {}) })}\n`);
      return 0;
    }

    if (cmd === "link" || cmd === "unlink") {
      const scope = scopeFromFlags(flags), given = path.resolve(cwd, from ?? "");
      if (!scope.startsWith("repo:")) throw Error("Specify --scope repo:<name>");
      if (cmd === "link") {
        const repo = repoIn(given), users = repo.users(scope);
        changeLinks(home, (links) => { const now = repoIn(given); links[now.key] = withScope(now, scope); });
        stdout.write(`Linked ${repo.folder} to ${scope}${users.length ? `, also linked to ${users.join(", ")}` : ""}\n`);
        return 0;
      }
      // As written first: its folder can be gone.
      const has = (entry) => [...(entry?.scopes ?? []), ...(entry?.was ?? [])].includes(scope), key = has(readLinks(home)[given]) ? given : repoIn(given).key;
      changeLinks(home, (links) => {
        if (!has(links[key])) throw Error(`${key} isn't linked to ${scope}. The links are in ${linksFile(home)}`);
        const { origin, scopes, was = [] } = links[key], left = (list) => list.filter((s) => s !== scope);
        if (left([...scopes, ...was]).length) links[key] = { origin, scopes: left(scopes), was: left(was) };
        else delete links[key];
      });
      stdout.write(`Unlinked ${key} from ${scope}\n`);
      return 0;
    }

    if (cmd === "list") {
      const at = scopesFor(caller, flags, { env, cwd, host, home, execSync, store });
      const entries = store.list().filter((e) => isValidSecretName(e.name)), has = new Set(entries.map((e) => `${e.scope} ${e.name}`));
      const rows = [], notes = new Map();
      if (at.note) stderr.write(at.note);
      for (const name of [...new Set(entries.map((e) => e.name))].sort((a, b) => a.localeCompare(b))) {
        const found = locate(name, at, (scope, n) => (has.has(`${scope} ${n}`) ? n : null));
        if (found && !refused(found)) rows.push({ name, scope: found.scope });
        if (refused(found) || found?.list === "loose") notes.set(found.scope, { found, names: [...(notes.get(found.scope)?.names ?? []), name] });
      }
      for (const { found, names } of notes.values()) stderr.write(`${wordsFor(at, names.join(", "), found)}\n`);
      if (flags.json) stdout.write(`${JSON.stringify(rows)}\n`);
      else stdout.write(rows.map((r) => `${r.name}\t${r.scope}`).join("\n") + (rows.length ? "\n" : ""));
      return 0;
    }

    if (cmd === "ask") {
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      const why = String(flags.why ?? "").trim().replace(/[\r\n]+/g, " ").slice(0, 200);
      if (!why) throw Error('Specify --why "what this secret is for"');
      // Refused here if its repository can't be told: the answer would be saved where the agent can't read it.
      identify(caller.folder, execSync);
      execSync("hc", ["label", caller.tid, `${SECRET_ASK_PREFIX}${name}=${why}`], {
        encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
      });
      stdout.write(`Requested ${name} in Reviews; wait for the human to provide it.\n`);
      return 0;
    }

    if (cmd === "cancel") {
      const name = pos[0];
      if (!isValidSecretName(name)) throw Error("Invalid secret name");
      execSync("hc", ["label", caller.tid, `${SECRET_ASK_PREFIX}${name}=`], {
        encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
      });
      stdout.write(`Cancelled request for ${name}.\n`);
      return 0;
    }

    if (cmd === "run") {
      const names = String(pos[0] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!names.length || names.some((n) => !isValidSecretName(n))) throw Error("Specify NAME[,NAME...] before -- <command>");
      if (!rest.length) throw Error("Specify a command after --");
      const at = scopesFor(caller, flags, { env, cwd, host, home, execSync, store });
      if (at.note) stderr.write(at.note);
      const injected = {};
      const allSecretsToMask = [];
      const missing = [];
      for (const name of names) {
        const found = locate(name, at, store.get);
        if (refused(found)) throw Error(wordsFor(at, name, found));
        if (!found) {
          missing.push(name);
          continue;
        }
        if (found.list === "loose") stderr.write(`${wordsFor(at, name, found)}\n`);
        const resolvedList = resolveOpValue(name, found.raw, execSync);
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
