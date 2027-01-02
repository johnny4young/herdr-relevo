import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { buildRedactor, extractSecretAsks, normalizeScope, scopeChain } from "../../mods/relevo/lib/secrets.js";
import { PROVIDERS } from "../../mods/relevo/lib/providers.js";
import { createKeychainStore, createVaultStore, main, recordCheck } from "../../mods/relevo/runtime/secret-cli.mjs";
import { processIdentity, runCheck } from "../../mods/relevo/runtime/process.mjs";

// The suite can run in an agent's own terminal, which can't save secrets.
delete process.env.HC_TERMINAL_ID;

function captureIO() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s) => { out += String(s); } },
    stderr: { write: (s) => { err += String(s); } },
    out: () => out,
    err: () => err,
  };
}

test("buildRedactor masks raw, base64, and URL-encoded secrets even split across chunks", () => {
  const secret = "sk_live_SuperSecret+Token/99";
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const enc = encodeURIComponent(secret);
  const redactor = buildRedactor([secret, "abc"]); // "abc" < MASK_MIN is ignored

  const payload = `raw=${secret} b64=${b64} url=${enc} short=abc`;
  let scrubbed = "";
  for (let i = 0; i < payload.length; i += 5) {
    scrubbed += redactor.push(payload.slice(i, i + 5));
  }
  scrubbed += redactor.flush();

  assert.ok(!scrubbed.includes(secret));
  assert.ok(!scrubbed.includes(b64));
  assert.ok(!scrubbed.includes(enc));
  assert.equal(scrubbed, "raw=[REDACTED] b64=[REDACTED] url=[REDACTED] short=abc");

  // Multi-byte UTF-8 split across Buffer chunks + secret that is a substring of [REDACTED] (no amplification)
  const utfSecret = "café-🔑-secret";
  const r2 = buildRedactor([utfSecret, "REDACTED"]);
  const buf = Buffer.from(`ok=${utfSecret} word=REDACTED`, "utf8");
  let out2 = "";
  for (let i = 0; i < buf.length; i += 2) out2 += r2.push(buf.subarray(i, i + 2));
  out2 += r2.flush();
  assert.equal(out2, "ok=[REDACTED] word=[REDACTED]");
});

test("scopeChain enforces repo > machine > global and rejects traversal", () => {
  assert.deepEqual(scopeChain({ repo: "acme/app", machine: "mac-studio" }), ["repo:acme/app", "machine:mac-studio", "global"]);
  assert.throws(() => normalizeScope("repo:../etc"), /Invalid.*scope/);
  assert.throws(() => normalizeScope("unknown:foo"), /Scope must be/);
});

test("secret-cli set, list, names, rm, and run with op:// resolution and output redaction", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-test-")));
  const home = path.join(tmp, "home");
  const vault = createVaultStore(path.join(tmp, "vault.json"));

  // Save global and repo-scoped override
  let io = captureIO();
  assert.equal(await main(["set", "API_TOKEN", "--global"], { home, store: vault, readInput: async () => "global-secret-1234", ...io }), 0);
  assert.equal(await main(["set", "API_TOKEN", "--repo", "acme/app"], { home, store: vault, readInput: async () => "repo-secret-9876", ...io }), 0);
  assert.equal(await main(["set", "OP_KEY", "--global"], { home, store: vault, readInput: async () => "op://Dev/Stripe/key", ...io }), 0);

  // List in repo scope resolves repo override
  io = captureIO();
  assert.equal(await main(["list", "--repo", "acme/app", "--json"], { home, hostname: "devbox", store: vault, ...io }), 0);
  const listed = JSON.parse(io.out());
  assert.deepEqual(listed, [
    { name: "API_TOKEN", scope: "repo:acme/app" },
    { name: "OP_KEY", scope: "global" },
  ]);

  // Run injects secrets into child env and redacts both stdout and stderr (including resolved op:// secret)
  io = captureIO();
  const code = await main(
    ["run", "API_TOKEN,OP_KEY", "--repo", "acme/app", "--", process.execPath, "-e",
      'process.stdout.write("tok=" + process.env.API_TOKEN + " op=" + process.env.OP_KEY); process.stderr.write("b64=" + Buffer.from(process.env.API_TOKEN).toString("base64"));'],
    {
      home,
      env: {},
      hostname: "devbox",
      store: vault,
      execSync: (bin, args) => {
        if (bin === "op" && args[0] === "read") return "resolved-op-secret-5555";
        throw Error(`unexpected exec ${bin}`);
      },
      ...io,
    },
  );
  assert.equal(code, 0);
  assert.equal(io.out(), "tok=[REDACTED] op=[REDACTED]");
  assert.equal(io.err(), "b64=[REDACTED]");

  // A value's folder in drop is taken and removed; one outside, or a link, is refused and left alone.
  const dropDir = path.join(home, ".local", "state", "relevo", "secrets", "drop");
  fs.mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  const give = (name, args, deps = {}) => {
    const folder = path.join(dropDir, name);
    fs.mkdirSync(folder, { mode: 0o700 });
    io = captureIO();
    return { folder, file: path.join(folder, "value"), done: main(["set", ...args, "--value-folder", folder], { home, store: vault, ...io, ...deps }) };
  };
  // A folder's owner locks the file once it looks at it.
  const seen = async (file) => { for (let i = 0; i < 1000 && (fs.statSync(file).mode & 0o777) !== 0o600; i++) await wait(10); return fs.statSync(file).mode & 0o777; };
  const late = give("ask.late", ["DROPPED_KEY"]);
  fs.writeFileSync(late.file, '"dropped-');
  assert.equal(await seen(late.file), 0o600);
  fs.appendFileSync(late.file, 'secret-42"');
  assert.equal(await late.done, 0);
  assert.equal(vault.get("global", "DROPPED_KEY"), "dropped-secret-42", "a value half written is waited for");
  const never = give("ask.never", ["DROPPED_KEY"], { dropWaitMs: 40 });
  assert.equal(await never.done, 1);
  assert.throws(() => { fs.mkdirSync(never.folder, { recursive: true }); fs.writeFileSync(never.file, "fake"); }, "a write that comes too late has nowhere to go");
  assert.equal(fs.readFileSync(never.folder, "utf8"), "");
  fs.unlinkSync(never.folder);
  const refused = give("ask.refused", ["not a name"]);
  fs.writeFileSync(refused.file, '"fake"');
  assert.equal(await refused.done, 1);
  const linked = path.join(tmp, "linked"), elsewhere = path.join(tmp, "elsewhere"), secrets = path.join(linked, ".local/state/relevo/secrets");
  fs.mkdirSync(path.join(elsewhere, "drop/ask.store"), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "drop/ask.store/value"), '"fake"');
  fs.mkdirSync(path.dirname(secrets), { recursive: true });
  fs.symlinkSync(elsewhere, secrets);
  io = captureIO();
  assert.equal(await main(["set", "STORE_KEY", "--value-folder", path.join(secrets, "drop/ask.store")], { home: linked, env: { RELEVO_SECRET_BACKEND: "vault" }, ...io }), 1);
  assert.deepEqual([fs.readdirSync(dropDir), fs.readdirSync(path.join(elsewhere, "drop"))], [[], []], "its folder goes however the save ends");

  const stopped = path.join(dropDir, "ask.stopped");
  fs.mkdirSync(stopped);
  fs.writeFileSync(path.join(stopped, "value"), '"fa');
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "../../mods/relevo/runtime/secret-cli.mjs"), "set", "STOPPED_KEY", "--value-folder", stopped],
    { env: { HOME: home, RELEVO_SECRET_BACKEND: "vault" }, stdio: "ignore" });
  await seen(path.join(stopped, "value"));
  child.kill("SIGTERM");
  assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 1);
  assert.equal(fs.existsSync(stopped), false, "a save told to stop removes it too");

  const outside = path.join(tmp, "outside"), link = path.join(dropDir, "ask.link");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "value"), '"nope"');
  fs.symlinkSync(outside, link);
  for (const folder of [outside, link, dropDir]) {
    io = captureIO();
    assert.equal(await main(["set", "BAD_KEY", "--value-folder", folder], { home, store: vault, ...io }), 1);
  }
  assert.equal(fs.existsSync(path.join(outside, "value")), true, "a refused folder is not deleted");
  fs.unlinkSync(link);

  // Keychain b64 envelope round-trips multiline + UTF-8 secrets losslessly without hex mangling.
  let storedCmd = "";
  const kc = createKeychainStore({
    home,
    execSync: (bin, args, opts) => {
      if (bin === "security" && args[0] === "-i") { storedCmd = opts.input; return ""; }
      if (bin === "security" && args[0] === "find-generic-password") {
        const m = /-w "([^"]+)"/.exec(storedCmd);
        return m ? `${m[1]}\n` : "";
      }
      return "";
    },
  });
  kc.set("global", "PEM_KEY", "-----BEGIN KEY-----\nline2-café\n-----END KEY-----");
  assert.equal(kc.get("global", "PEM_KEY"), "-----BEGIN KEY-----\nline2-café\n-----END KEY-----");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a 1Password reference with spaces is resolved, and one that can't be read is refused, never handed over", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-op-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = createVaultStore(path.join(home, "vault.json"));
  const run = async () => {
    const io = captureIO(), asked = [];
    let ran = false;
    const code = await main(["run", "TOK", "--", process.execPath, "-e", "process.exit(process.env.TOK === 'fake-resolved' ? 0 : 9)"], { home, env: { RELEVO_REPO: "app" }, hostname: "devbox", store, ...io,
      execSync: (bin, args) => { asked.push([bin, ...args]); return "fake-resolved"; }, spawnImpl: (...args) => { ran = true; return spawn(...args); } });
    return { code, asked, ran, err: io.err() };
  };
  const set = async (value) => { const io = captureIO(); return [await main(["set", "TOK", "--global"], { home, store, readInput: async () => value, ...io }), io.err()]; };
  for (const ref of ["op://Private/My Login/password", "OP://Dev/Stripe/one-time password?attribute=otp"]) {
    assert.deepEqual(await set(`${ref}\n`), [0, ""]);
    assert.deepEqual(await run(), { code: 0, asked: [["op", "read", "--no-newline", ref]], ran: true, err: "" });
  }
  const why = "TOK looks like a 1Password reference but can't be read as one. Save it starting with op://, on one line and without quotes\n";
  for (const bad of ['"op://Private/My Login/password"', " op://Dev/Stripe/key", "op://Dev/Stripe/key\nmore", "op://Dev/It's/key", "op://Dev/a\u00a0b/key", "op://"]) {
    const kept = store.get("global", "TOK");
    assert.deepEqual([await set(bad), store.get("global", "TOK")], [[1, why], kept], bad);
    store.set("global", "TOK", bad);
    assert.deepEqual(await run(), { code: 1, asked: [], ran: false, err: why }, bad);
  }
  assert.deepEqual(await set("see op://Dev/Stripe/key"), [0, ""]);
});

// `security -i` as measured: a line past 4,095 bytes, its end included, becomes two commands.
test("a secret too long for the Keychain is refused before security runs, and what is there stays", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-long-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lines = [], kc = createKeychainStore({ home, execSync: (_bin, _args, { input }) => { lines.push(input); return ""; } });
  const set = async (value, args, store = kc) => { const io = captureIO(); return [await main(["set", ...args], { home, store, readInput: async () => value, ...io }), io.err()]; };
  for (const [name, ...scope] of [["K", "--global"], ["N".repeat(100), "--repo", `${"r".repeat(90)}/${"s".repeat(90)}`]]) {
    for (const unit of ["a", "é", "😀"]) {
      const [, refused] = await set(unit.repeat(4000), [name, ...scope]);
      const room = Number(/at most (\d+) fit/.exec(refused)[1]), size = Buffer.byteLength(unit), fits = unit.repeat(Math.floor(room / size)) + "b".repeat(room % size);
      lines.length = 0;
      assert.deepEqual(await set(fits, [name, ...scope]), [0, ""]);
      assert.ok(Buffer.byteLength(lines[0]) <= 4095 && Buffer.byteLength(lines[0]) > 4091, "the limit is the real one");
      const index = fs.readFileSync(path.join(home, ".local/state/relevo/secrets/index.json"), "utf8");
      const [code, said] = await set(`${fits}c`, [name, ...scope]);
      assert.deepEqual([code, lines.length, fs.readFileSync(path.join(home, ".local/state/relevo/secrets/index.json"), "utf8")], [1, 1, index]);
      assert.equal(said, `${name} is too long for the macOS Keychain: ${room + 1} bytes, and at most ${room} fit with this name and scope. Keep it in 1Password and save its op:// reference instead\n`);
    }
  }
  const vault = createVaultStore(path.join(home, "vault.json")), long = "é".repeat(9000);
  assert.deepEqual([await set(long, ["K", "--global"], vault), vault.get("global", "K") === long], [[0, ""], true]);
});

test("a Keychain save that fails says so with its code, never with what security printed", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-fail-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [how, code] of [[{ status: 45 }, "45"], [{ status: null, signal: "SIGTERM", code: "ETIMEDOUT" }, "SIGTERM"], [{ code: "ENOENT" }, "ENOENT"]]) {
    let stdio;
    const store = createKeychainStore({ home, execSync: (_bin, _args, opts) => {
      stdio = opts.stdio;
      throw Object.assign(Error(`Command failed: ${opts.input}`), { stdout: opts.input, stderr: opts.input, output: [null, opts.input, opts.input], ...how });
    } });
    assert.throws(() => store.set("global", "K", "fake-value"), (err) => !inspect(err, { depth: 9, showHidden: true }).includes(Buffer.from("fake-value").toString("base64")));
    const io = captureIO();
    assert.equal(await main(["set", "K", "--global"], { home, store, readInput: async () => "fake-value", ...io }), 1);
    assert.deepEqual([io.out(), io.err(), stdio], ["", `The Keychain did not save K (security: ${code})\n`, ["pipe", "ignore", "ignore"]]);
    assert.deepEqual(store.list(), []);
  }
});

test("secret-cli ask/cancel/run rejects reviewers and sets/clears terminal labels", async () => {
  const calls = [];
  const execMock = (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "hc" && args[0] === "get") {
      return JSON.stringify({ state: "live", pid: process.pid, foreground: { argv: ["codex"], cwd: os.tmpdir() }, labels: { "herdr.role": args[2] === "t-rev" ? "reviewer" : "executor" } });
    }
    return "";
  };

  let io = captureIO();
  const revCode = await main(["ask", "NPM_TOKEN", "--why", "publish"], { env: { HC_TERMINAL_ID: "t-rev" }, execSync: execMock, ...io });
  assert.equal(revCode, 1);
  assert.match(io.err(), /Reviewer agents cannot/);

  // Reviewer is blocked on `run` too.
  io = captureIO();
  const revRunCode = await main(["run", "NPM_TOKEN", "--", "true"], { env: { HC_TERMINAL_ID: "t-rev" }, execSync: execMock, ...io });
  assert.equal(revRunCode, 1);
  assert.match(io.err(), /Reviewer agents cannot/);

  io = captureIO();
  const okCode = await main(["ask", "NPM_TOKEN", "--why", "publish package"], { env: { HC_TERMINAL_ID: "t-exec" }, execSync: execMock, ...io });
  assert.equal(okCode, 0);
  assert.ok(calls.some((c) => c[0] === "hc" && c[1] === "label" && c[2] === "t-exec" && c[3] === "relevo.secret.ask.NPM_TOKEN=publish package"));

  const asks = extractSecretAsks([{ address: "t-exec", state: "live", cwd: "/code/app", labels: { "relevo.secret.ask.NPM_TOKEN": "publish package" } }]);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].name, "NPM_TOKEN");
});

// A terminal of this process, as herdr-core describes it, and the ones `above` it; git and ps are the real ones.
const inTerminal = (term, { said = [], above = {} } = {}) => ({
  env: { HC_TERMINAL_ID: "t1" },
  execSync: (bin, args, opts) => {
    said.push([bin, ...args]);
    if (bin !== "hc") return execFileSync(bin, args, opts);
    if (args[0] !== "get") return "";
    const k = { t1: { pid: process.pid, ...term }, ...above }[args[2]];
    if (!k) throw Error("not_found");
    if (k.opening-- > 0) return JSON.stringify({ state: "live", ...k, foreground: undefined });
    return JSON.stringify({ state: "live", ...k });
  },
});

// What a person runs once in each repository.
const link = async (home, folder, ...scopes) => {
  for (const scope of scopes) assert.equal(await main(["link", "--scope", scope, "--from-cwd", folder], { home, env: {}, store: createVaultStore(path.join(home, "vault.json")), ...captureIO() }), 0);
};

test("an agent reads only the secrets of the repository it was started in", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-repo-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const own = path.join(tmp, "own"), other = path.join(tmp, "other"), store = createVaultStore(path.join(tmp, "vault.json"));
  for (const dir of [own, other]) execFileSync("git", ["init", "-q", dir]);
  for (const [scope, name] of [["repo:own", "OWN"], ["repo:acme/own", "SLUG"], ["repo:other", "OTHER"]]) store.set(scope, name, "fake-value");
  await link(tmp, own, "repo:own"); await link(tmp, other, "repo:other");
  // Its shell opened above both repositories, then the person moved into one and started the agent.
  const agent = { status: { app: "claude-code" }, cwd: tmp, foreground: { pid: process.pid, cwd: own, argv: ["claude"] } };
  const call = async (args, cwd, term = agent, { env = {}, ...rest } = {}) => {
    const io = captureIO(), at = inTerminal(term, rest);
    const code = await main(args, { home: tmp, store, hostname: "devbox", cwd, ...at, env: { ...at.env, ...env }, ...io });
    return { code, out: io.out(), err: io.err() };
  };
  const names = async (...args) => JSON.parse((await call(...args)).out).map((row) => row.name);
  const echo = ["--", process.execPath, "-e", ""];

  for (const cwd of [own, other]) {
    assert.deepEqual(await names(["list", "--json"], cwd), ["OWN"]);
    assert.equal((await call(["run", "OWN", ...echo], cwd)).code, 0);
    assert.match((await call(["run", "OTHER", ...echo], cwd)).err, /Missing secret/);
  }
  for (const args of [["list"], ["run", "OTHER"]]) {
    const { code, err } = await call([...args, "--repo", "other", ...echo], own);
    assert.equal(code, 1);
    assert.match(err, /works in own and cannot use secrets for other/);
  }
  assert.deepEqual(await names(["list", "--json"], own, agent, { env: { RELEVO_REPO: "other" } }), ["OWN"]);

  // `owner/repo` is the one origin has, whatever the folder's name.
  const slug = ["list", "--json", "--repo", "acme/own"], clone = path.join(tmp, "own-2");
  execFileSync("git", ["init", "-q", clone]);
  const origin = (dir, url) => execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
  assert.match((await call(slug, own)).err, /works in own and cannot use secrets for acme\/own/);
  origin(own, "https://github.com/evil/own.git");
  assert.match((await call(slug, own)).err, /works in own, evil\/own and cannot use secrets for acme\/own/);
  origin(clone, "https://gitlab.com/acme/own.git");
  assert.match((await call(slug, clone, { ...agent, foreground: { ...agent.foreground, cwd: clone } })).err, /cannot use secrets for acme\/own/);
  await link(tmp, clone, "repo:acme/own");
  for (const url of ["git@github.com:Acme/own.git", "ssh://git@github.com/acme/own.git"]) {
    execFileSync("git", ["-C", clone, "remote", "set-url", "origin", url]);
    assert.deepEqual(await names(slug, clone, { ...agent, foreground: { ...agent.foreground, cwd: clone } }), ["SLUG"], url);
  }

  // What the agent starts with `hc run`, in any folder, is still the agent's, and what it asks for shows on its own terminal.
  const command = (cwd) => ({ status: null, parent: "t2", cwd, foreground: { pid: process.pid, cwd, argv: ["node", "relevo-secret.mjs"] } });
  const above = { t2: { ...command(other), parent: "t3" }, t3: { ...agent, parent: "t4" } }, said = [];
  assert.deepEqual(await names(["list", "--json"], other, command(other), { above }), ["OWN"]);
  assert.match((await call(["run", "OTHER", "--repo", "other", ...echo], other, command(other), { above })).err, /works in own/);
  assert.equal((await call(["ask", "NEW", "--why", "x"], other, command(other), { above, said })).code, 0);
  assert.deepEqual(said.filter(([bin, verb]) => bin === "hc" && verb === "label").map((line) => line[2]), ["t3"]);

  // A person's shell, as outside Herdr.
  const shell = { status: null, cwd: tmp, foreground: { pid: process.pid, cwd: own, argv: ["zsh"] } };
  assert.deepEqual(await names(["list", "--json"], other, shell), ["OTHER"]);
  assert.deepEqual(await names(["list", "--json", "--repo", "other"], own, shell), ["OTHER"]);

  // A worktree is its repository's; a .git that only says so is refused, by `ask` too.
  const at = (cwd) => ({ ...agent, foreground: { ...agent.foreground, cwd } });
  const tree = path.join(tmp, "tree"), file = path.join(tmp, "forged-file"), dir = path.join(tmp, "forged-dir");
  const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"];
  execFileSync("git", ["-C", other, ...commit]);
  execFileSync("git", ["-C", other, "worktree", "add", "-q", tree], { stdio: "ignore" });
  assert.deepEqual(await names(["list", "--json"], tree, at(tree)), ["OTHER"]);
  const moved = `${tree}-moved`;
  fs.renameSync(tree, moved);
  assert.match((await call(["list"], moved, at(moved))).err, /run git worktree repair/);
  execFileSync("git", ["-C", moved, "worktree", "repair"], { stdio: "ignore" });
  assert.deepEqual(await names(["list", "--json"], moved, at(moved)), ["OTHER"]);
  fs.mkdirSync(file);
  execFileSync("git", ["init", "-q", dir]);
  fs.writeFileSync(path.join(dir, ".git", "commondir"), "../../other/.git\n");
  for (const [cwd, gitdir] of [[file, path.join(other, ".git")], [file, path.join(other, ".git/worktrees/tree")], [dir]]) {
    if (gitdir) fs.writeFileSync(path.join(cwd, ".git"), `gitdir: ${gitdir}\n`);
    for (const args of [["list"], ["run", "OTHER", ...echo], ["ask", "OTHER", "--why", "x"]]) {
      assert.match((await call(args, cwd, at(cwd))).err, /not a worktree of/, `${args[0]} with ${gitdir ?? "commondir"}`);
    }
  }

  process.env.GIT_DIR = path.join(other, ".git");
  t.after(() => { delete process.env.GIT_DIR; });
  assert.deepEqual(await names(["list", "--json"], own), ["OWN"], "GIT_DIR doesn't name its repository");
});

test("only a person saves, removes or lists every secret, and a reviewer uses no command", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-who-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = createVaultStore(path.join(home, "vault.json"));
  store.set("global", "KEPT", "fake-value");
  const drop = path.join(home, ".local/state/relevo/secrets/drop/ask.1");
  fs.mkdirSync(drop, { recursive: true });
  const call = async (args, term, above) => {
    const io = captureIO(), said = [];
    const code = await main(args, { home, cwd: home, store, readInput: async () => "fake-new", dropWaitMs: 50, ...inTerminal(term, { said, above }), ...io });
    return { code, err: io.err(), labelled: said.some(([bin, verb]) => bin === "hc" && verb === "label") };
  };
  const person = [["set", "KEPT", "--value-folder", drop], ["set", "KEPT"], ["rm", "KEPT"], ["names"]];
  const agents = [["list"], ["ask", "KEPT", "--why", "x"], ["cancel", "KEPT"], ["run", "KEPT", "--", process.execPath, "-e", ""]];

  const running = (...argv) => ({ status: { app: argv[0] }, foreground: { pid: process.pid, cwd: home, argv } });
  const codexReviewer = PROVIDERS.codex.runArgs({ role: "reviewer", home, root: home, sandboxed: true, config: {} });
  for (const term of [running("codex", ...codexReviewer), { ...running("claude"), labels: { "relevo.reviewer-session": "s" } }]) {
    for (const args of [...person, ...agents]) {
      const { code, err, labelled } = await call(args, term);
      assert.deepEqual([code, err, labelled], [1, "Reviewer agents cannot request or use secrets\n", false], args[0]);
    }
  }
  for (const args of person) {
    const { code, err } = await call(args, running("codex"));
    assert.equal(code, 1);
    assert.match(err, /^Only a person can use .* A person can run it in/);
  }
  assert.equal(fs.existsSync(drop), true, "the folder Reviews left is still there");
  assert.equal(store.get("global", "KEPT"), "fake-value");
  for (const args of agents) assert.equal((await call(args, running("codex"))).code, 0, args[0]);

  // One that Herdr hasn't recognized, and what an agent or a reviewer starts with `hc run`.
  const shell = { status: null, foreground: { pid: process.pid, cwd: home, argv: ["zsh"] } }, child = { ...shell, parent: "t2" };
  const unnamed = (foreground, labels) => ({ status: null, foreground: { ...shell.foreground, ...foreground }, labels });
  for (const term of [unnamed({ argv: ["claude"] }), unnamed({ argv: ["node", "/opt/bin/codex"] }), unnamed({ name: "agy" }), unnamed({}, { "agent.account": "work" })]) {
    for (const args of person) assert.match((await call(args, term)).err, /^Only a person can use .* A person can run it in/);
  }
  for (const args of person) assert.match((await call(args, child, { t2: running("claude") })).err, /^Only a person can use .* A person can run it in/);
  for (const args of agents) assert.match((await call(args, child, { t2: running("codex", ...codexReviewer) })).err, /^Reviewer agents/);

  // Who is asking can't be told: a parent that ended, parents in a circle, a process with no name, or one from elsewhere (tmux).
  for (const [term, above] of [[child], [child, { t2: { ...shell, state: "finished" } }], [child, { t2: child }], [{ status: null }], [{ ...shell, pid: 99999999, foreground: { ...shell.foreground, pid: 99999999 } }]]) {
    const { code, err } = await call(["names"], term, above);
    assert.equal(code, 1);
    assert.match(err, /A person can run it in a Herdr tab's own shell/);
  }
  assert.equal(fs.existsSync(drop), true);
  for (const args of agents) assert.equal((await call(args, { ...running("codex"), parent: "t2" })).code, 0, "a run's agent outlives what started it");
  for (const above of [undefined, { t2: shell }]) {
    for (const args of person.slice(1)) assert.equal((await call(args, above ? child : shell, above)).code, 0, args[0]);
  }
  assert.equal((await call(["names"], child, { t2: { ...shell, opening: 2 } })).code, 0, "a terminal that just opened is asked again");
});

test("a coordinator's start time that moved with the clock is the one each check is kept with", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-clock-")), bin = path.join(home, "bin"), was = process.env.PATH;
  t.after(() => { process.env.PATH = was; fs.rmSync(home, { recursive: true, force: true }); });
  fs.mkdirSync(bin); process.env.PATH = `${bin}:${was}`;
  const kept = recordCheck({ folder: home }, home), started = (time) => {
    fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\necho 'S Sat Jan  2 ${time} 2027 node'\n`, { mode: 0o755 });
    const ended = kept(process.pid), file = path.join(home, ".local/state/relevo/secrets/checks", `${process.pid}.json`);
    const { coordinator } = JSON.parse(fs.readFileSync(file, "utf8")); ended();
    return coordinator.started;
  };
  assert.deepEqual(["10:00:00", "10:00:07"].map(started), ["Sat Jan 2 10:00:00 2027", "Sat Jan 2 10:00:07 2027"]);
});

test("a check with no record, another coordinator's or one left by a crash gets no repository, nor does what it opens with hc run", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-check-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../../mods/relevo/runtime/secret-cli.mjs", import.meta.url)), checks = path.join(tmp, ".local/state/relevo/secrets/checks");
  const [api, web] = ["api", "web"].map((name) => path.join(tmp, name));
  for (const dir of [api, web]) execFileSync("git", ["init", "-q", dir]);
  fs.writeFileSync(path.join(tmp, "hc"), `#!/bin/sh\ncat '${tmp}'/"$3.json"\n`, { mode: 0o755 });
  const coordinator = ["node", "/opt/relevo/runtime/cli.mjs", "--home", "/app", "serve"];
  const terminal = (id, over, argv) => fs.writeFileSync(path.join(tmp, `${id}.json`), JSON.stringify({ state: "live", pid: process.pid, ...over, foreground: { pid: process.pid, cwd: web, argv } }));
  terminal("t1", {}, coordinator); terminal("t2", { parent: "t1" }, ["node", "secret-cli.mjs"]); terminal("t3", { parent: "t1" }, ["claude"]); terminal("t4", { parent: "t1", labels: { "agent.account": "x" } }, ["node", "secret-cli.mjs"]);
  const vault = path.join(tmp, "vault.json");
  fs.writeFileSync(vault, JSON.stringify({ "repo:api::API": "fake", "repo:web::WEB": "fake", "repo:acme/api::SLUG": "fake", "repo:acme/web::THEIRS": "fake" }), { mode: 0o600 });
  await link(tmp, api, "repo:api", "repo:acme/api"); await link(tmp, web, "repo:web");
  const check = (started, tid = "t1", args = ["list"]) => runCheck([process.execPath, cli, ...args], { cwd: api, started,
    env: { ...process.env, HOME: tmp, PATH: `${tmp}:${process.env.PATH}`, HC_TERMINAL_ID: tid, RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: vault } });
  const kept = (record) => (pid) => { fs.mkdirSync(checks, { recursive: true }); fs.writeFileSync(path.join(checks, `${pid}.json`), JSON.stringify(record)); };

  // Two repositories' checks at once.
  assert.deepEqual((await Promise.all([api, web].map((folder) => check(recordCheck({ folder }, tmp))))).map((r) => r.stdout), ["API\trepo:api\nSLUG\trepo:acme/api\n", "WEB\trepo:web\n"]);
  assert.deepEqual(fs.readdirSync(checks), []);

  const self = { pid: process.pid, started: processIdentity(process.pid).started };
  const refused = { "another coordinator's": kept({ coordinator: { ...self, pid: process.ppid }, folder: api }),
    "one from before this process had its pid": kept({ coordinator: { ...self, started: "Thu Jan  1 00:00:00 1970" }, folder: api }),
    "no start time": kept({ coordinator: { pid: process.pid }, folder: api }), "no folder": kept({ coordinator: self }), "not a record": kept("x") };
  for (const [name, started] of Object.entries(refused)) {
    const r = await check(started);
    assert.deepEqual([r.code, r.stdout, r.stderr], [1, "", "Could not tell which run this check belongs to\n"], name);
  }
  assert.match((await check()).stderr, /kept no record of this check\. If it has been running since before Relevo was updated, it has to finish its runs or restart/);
  assert.match((await check(recordCheck({ fork: true }, tmp))).stderr, /^This check runs a pull request from another repository.* so it gets no secrets\n$/);
  for (const tid of ["t2", "t3", "t4"]) {
    assert.match((await check(recordCheck({ folder: api }, tmp), tid)).stderr, /has to call relevo-secret itself, not through hc run/, "even when it looks like an agent");
  }

  // `owner/repo` is the one its run began with, not what origin says now.
  execFileSync("git", ["-C", api, "remote", "add", "origin", "https://github.com/acme/web.git"]);
  const byRepo = async (repo, slug) => { const r = await check(recordCheck({ folder: api, slug }, tmp), "t1", ["list", "--repo", repo]); return r.stdout || r.stderr; };
  assert.equal(await byRepo("acme/api", "acme/api"), "API\trepo:api\nSLUG\trepo:acme/api\n");
  assert.match(await byRepo("acme/web", "acme/api"), /This check works in api, acme\/api and cannot use secrets for acme\/web/);
  assert.match(await byRepo("acme/web"), /This check works in api, acme\/api and cannot use secrets for acme\/web/);

  // A check stopped at its limit leaves no record either.
  let pid;
  const stopped = await runCheck(["sleep", "30"], { timeout: 50, started: (p) => { pid = p; const ended = recordCheck({ folder: api }, tmp)(p); assert.ok(fs.existsSync(path.join(checks, `${p}.json`))); return ended; } });
  assert.deepEqual([stopped.code, fs.existsSync(path.join(checks, `${pid}.json`))], ["timeout", false]);
});

// Repositories in a home of their own, with a fake vault: `repo` makes one, `as` calls as an agent, a check or a person in a folder.
function scopesHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-scopes-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = createVaultStore(path.join(home, "vault.json"));
  const repo = (at, origin) => {
    const dir = path.join(home, at);
    execFileSync("git", ["init", "-q", dir]);
    if (origin) execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
    return dir;
  };
  const call = async (args, opts = {}) => {
    const io = captureIO(), code = await main(args, { home, store, hostname: "devbox", cwd: home, env: {}, readInput: async () => "fake-new", ...opts, ...io });
    return { code, out: io.out(), err: io.err() };
  };
  const person = (cwd, ...args) => call(args, { cwd });
  const agent = (cwd, ...args) => call(args, inTerminal({ status: { app: "claude-code" }, foreground: { pid: process.pid, cwd, argv: ["claude"] } }));
  const links = () => JSON.parse(fs.readFileSync(path.join(home, ".local/state/relevo/secrets/links.json"), "utf8"));
  return { home, store, repo, call, person, agent, links };
}
const lengthOf = (name) => ["run", name, "--", process.execPath, "-e", `console.log(process.env.${name}.length)`];
// The command a refusal shows, run as a person pastes it.
const pasted = (text) => /(node '.+) --scope (\S+) --from-cwd '(.+)'/.exec(text);

test("of two folders with the same name, only the linked one reads the scope, and the other is refused with the exact command", async (t) => {
  const { home, store, repo, person, agent } = scopesHome(t), [mine, theirs] = ["a/api", "b/api"].map((at) => repo(at));
  store.set("repo:api", "TOKEN", "fake-api");
  store.set("machine:devbox", "TOKEN", "fake-machine-1"); store.set("global", "TOKEN", "fake-global-12"); store.set("global", "SHARED", "fake");

  // Before any link, whose it is can't be told: an agent gets no other scope's in its place.
  for (const dir of [mine, theirs]) {
    const { code, out, err } = await agent(dir, ...lengthOf("TOKEN"));
    assert.deepEqual([code, out], [1, ""]);
    assert.match(err, /^repo:api has TOKEN but isn't linked to this repository\. /);
    assert.deepEqual(pasted(err).slice(2), ["repo:api", dir]);
    const listed = await agent(dir, "list");
    assert.equal(listed.out, "SHARED\tglobal\n");
    assert.match(listed.err, /^repo:api has TOKEN but/);
  }
  assert.equal((await agent(mine, ...lengthOf("SHARED"))).out, "4\n");

  // The command itself, with a shell's quoting.
  const command = /once: (.+)$/m.exec((await agent(mine, "run", "TOKEN", "--", "true")).err)[1];
  execFileSync("/bin/sh", ["-c", command], { env: { ...process.env, HOME: home, HC_TERMINAL_ID: "", RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: path.join(home, "vault.json") } });
  assert.equal((await agent(mine, ...lengthOf("TOKEN"))).out, "8\n");
  assert.equal((await agent(theirs, ...lengthOf("TOKEN"))).out, "14\n", "its name belongs to another repository now");
  assert.match((await agent(theirs, "list", "--json")).out, /"TOKEN","scope":"machine:devbox"/);

  // A person's own shell keeps what it had, and hears about it.
  const loose = await person(theirs, ...lengthOf("TOKEN"));
  assert.equal(loose.out, "8\n");
  assert.match(loose.err, /^repo:api has TOKEN, and isn't linked to this repository/);
  assert.deepEqual([(await person(mine, ...lengthOf("TOKEN"))).err, store.get("repo:api", "TOKEN")], ["", "fake-api"]);
  assert.equal((await person(mine, "unlink", "--scope", "repo:api")).code, 0);
  assert.equal((await agent(mine, ...lengthOf("TOKEN"))).code, 1);
});

test("an edited origin reads nothing new and never adds to another repository's scope", async (t) => {
  const { store, repo, person, agent, links } = scopesHome(t);
  const real = repo("a/api", "https://github.com/Acme/api.git"), fork = repo("b/tool", "git@github.com:acme/api.git");
  assert.equal((await person(real, "set", "TOKEN", "--from-cwd", real)).out, "Saved TOKEN (repo:acme/api)\n");
  assert.equal((await agent(real, "list")).out, "TOKEN\trepo:acme/api\n");
  const read = await agent(fork, ...lengthOf("TOKEN"), "--repo", "acme/api");
  assert.deepEqual([read.code, pasted(read.err).slice(2)], [1, ["repo:acme/api", fork]]);
  for (const name of ["TOKEN", "OTHER"]) {
    const { code, err } = await person(fork, "set", name, "--from-cwd", fork);
    assert.equal(code, 1);
    assert.match(err, /^repo:acme\/api is already in use by .+\/a\/api\. /);
    assert.equal(pasted(err)[2], "repo:acme/api");
  }
  assert.deepEqual([store.list(), Object.values(links())], [[{ scope: "repo:acme/api", name: "TOKEN" }], [["repo:acme/api"]]]);

  // Saved before links, under another case, by nobody that can be told. The Keychain's index can be missing too.
  const old = repo("c/web", "https://github.com/acme/web.git");
  store.set("repo:Acme/Web", "TOKEN", "fake-old");
  for (const args of [["set", "NEW", "--from-cwd", old], ["set", "TOKEN", "--from-cwd", old]]) assert.match((await person(old, ...args)).err, /^repo:Acme\/Web is already in use\. /);
  assert.match((await agent(old, ...lengthOf("TOKEN"))).err, /^repo:Acme\/Web has TOKEN but/);
  store.set("repo:acme/app", "TOKEN", "fake-old");
  const app = repo("d/app", "https://github.com/acme/app.git"), noIndex = { ...store, list: () => [] }, io = captureIO();
  assert.equal(await main(["set", "TOKEN", "--from-cwd", app], { home: path.dirname(path.dirname(app)), store: noIndex, env: {}, readInput: async () => "fake-new", ...io }), 1);
  assert.deepEqual([store.get("repo:acme/app", "TOKEN"), store.get("repo:Acme/Web", "TOKEN")], ["fake-old", "fake-old"]);
});

test("a repository GitHub doesn't name saves to a scope no other folder has, and a folder whose name can't be one never saves to global", async (t) => {
  const { store, repo, person, agent } = scopesHome(t), scopes = [];
  const dirs = [repo("a/api"), repo("b/api"), repo("c/api", "https://gitlab.com/acme/api.git"), repo("d/api", "git@work-alias:acme/api.git"), repo("e/mi proyecto ñ"), repo("f/..x"), repo("g/it's")];
  for (const dir of dirs) {
    const { code, out } = await person(dir, "set", "TOKEN", "--from-cwd", dir);
    assert.equal(code, 0, dir);
    scopes.push(/\((.+)\)/.exec(out)[1]);
    assert.match(scopes.at(-1), /^repo:[A-Za-z0-9_-]+\.[0-9a-f]{12}$/);
    assert.equal((await agent(dir, "list")).out, `TOKEN\t${scopes.at(-1)}\n`);
  }
  assert.equal(new Set(scopes).size, dirs.length);
  for (const args of [["--from-cwd"], ["--from-cwd", ""], ["--from-cwd", "/no/such/folder"]]) {
    assert.match((await person(dirs[0], "set", "LOST", ...args)).err, /is not a folder on this machine/);
  }
  assert.equal(store.list().some((e) => e.scope === "global" || e.name === "LOST"), false);

  // What was shown before the value was typed has to hold when it is saved.
  assert.match((await person(dirs[0], "set", "TOKEN", "--from-cwd", dirs[0], "--scope", "repo:acme/api")).err, /would now be saved in repo:api\..+, not in repo:acme\/api/);
});

test("a repository's worktrees share its link, and a moved folder works again once it is linked", async (t) => {
  const { home, store, repo, person, agent } = scopesHome(t), api = repo("a/api"), tree = path.join(home, "trees/one"), bare = path.join(home, "bare.git");
  execFileSync("git", ["-C", api, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"]);
  execFileSync("git", ["-C", api, "worktree", "add", "-q", tree], { stdio: "ignore" });
  const saved = await person(tree, "set", "TOKEN", "--from-cwd", tree), scope = /\((.+)\)/.exec(saved.out)[1];
  assert.match(scope, /^repo:api\./);
  for (const dir of [api, tree]) assert.equal((await agent(dir, "list")).out, `TOKEN\t${scope}\n`);
  execFileSync("git", ["clone", "-q", "--bare", api, bare]);
  for (const name of ["two", "three"]) execFileSync("git", ["-C", bare, "worktree", "add", "-q", "-b", name, path.join(home, "trees", name)], { stdio: "ignore" });
  await person(home, "set", "BARE", "--from-cwd", path.join(home, "trees/two"));
  assert.match((await agent(path.join(home, "trees/three"), "list")).out, /^BARE\trepo:bare-git\./);

  store.set("global", "TOKEN", "fake-global");
  const moved = path.join(home, "moved/api");
  fs.mkdirSync(path.dirname(moved)); fs.renameSync(api, moved);
  const { code, err } = await agent(moved, ...lengthOf("TOKEN")), [, , at, folder] = pasted(err);
  assert.deepEqual([code, at, folder], [1, scope, moved]);
  await link(home, folder, at);
  assert.equal((await agent(moved, ...lengthOf("TOKEN"))).out, "8\n");
});

test("only a person links, and links made at once all stay", async (t) => {
  const { home, repo, call, agent, links } = scopesHome(t), api = repo("a/api");
  const asks = [["link", "--scope", "repo:api"], ["unlink", "--scope", "repo:api"], ["where", "TOKEN"], ["set", "TOKEN", "--from-cwd", api]];
  const shell = { status: null, parent: "t2", foreground: { pid: process.pid, cwd: api, argv: ["zsh"] } };
  const reviewer = { status: { app: "claude" }, labels: { "herdr.role": "reviewer" }, foreground: { pid: process.pid, cwd: api, argv: ["claude"] } };
  for (const args of asks) {
    assert.match((await agent(api, ...args)).err, /^Only a person can use/);
    assert.match((await call(args, inTerminal(shell, { above: { t2: { status: { app: "claude-code" }, foreground: { pid: process.pid, cwd: api, argv: ["claude"] } } } }))).err, /^Only a person can use/);
    assert.match((await call(args, inTerminal(reviewer))).err, /^Reviewer agents/);
  }
  assert.throws(links, { code: "ENOENT" });
  await link(home, api, "repo:api", "repo:acme/api", "repo:api");
  assert.deepEqual(Object.values(links()), [["repo:api", "repo:acme/api"]], "linked again, a scope keeps its place: the first takes the saves");
  for (const scope of ["repo:api", "repo:acme/api"]) await call(["unlink", "--scope", scope], { cwd: api });
  assert.match((await call(["link", "--global"], { cwd: api })).err, /Specify --scope repo:<name>/);

  const cli = fileURLToPath(new URL("../relevo-secret.mjs", import.meta.url)), dirs = Array.from({ length: 12 }, (_, i) => repo(`r${i}/api`));
  const env = { ...process.env, HOME: home, RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: path.join(home, "vault.json") };
  delete env.HC_TERMINAL_ID;
  const ended = await Promise.all(dirs.map((dir, i) => runChild([cli, "link", "--scope", `repo:s${i}`, "--from-cwd", dir], { env })));
  assert.deepEqual(ended.filter((r) => r.code !== 0), []);
  assert.deepEqual(links(), Object.fromEntries(dirs.map((dir, i) => [path.join(dir, ".git"), [`repo:s${i}`]])));
  assert.equal(fs.statSync(path.join(home, ".local/state/relevo/secrets/links.json")).mode & 0o777, 0o600);
});

test("a check reads its own repository's linked scopes, and is refused one that isn't linked", async (t) => {
  const { home, store, repo, person } = scopesHome(t), cli = fileURLToPath(new URL("../../mods/relevo/runtime/secret-cli.mjs", import.meta.url));
  const [mine, theirs] = ["a/api", "b/api"].map((at) => repo(at, "https://github.com/acme/api.git"));
  store.set("repo:acme/api", "TOKEN", "fake-api"); store.set("global", "TOKEN", "fake-global");
  const argv = ["node", "/opt/relevo/runtime/cli.mjs", "--home", "/app", "serve"];
  fs.writeFileSync(path.join(home, "t1.json"), JSON.stringify({ state: "live", pid: process.pid, foreground: { pid: process.pid, cwd: home, argv } }));
  fs.writeFileSync(path.join(home, "hc"), `#!/bin/sh\ncat '${home}'/"$3.json"\n`, { mode: 0o755 });
  const check = (folder, ...args) => runCheck([process.execPath, cli, ...args], { cwd: folder, started: recordCheck({ folder, slug: "acme/api" }, home),
    env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, HC_TERMINAL_ID: "t1", RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: path.join(home, "vault.json") } });
  await person(mine, "link", "--scope", "repo:acme/api");
  assert.equal((await check(mine, ...lengthOf("TOKEN"))).stdout, "8\n");
  const { code, stderr } = await check(theirs, ...lengthOf("TOKEN"));
  assert.deepEqual([code, pasted(stderr).slice(2)], [1, ["repo:acme/api", theirs]]);
  assert.match((await check(theirs, "link", "--scope", "repo:acme/api")).stderr, /^A run's check can only use relevo-secret list and run\./);
});

function runChild(args, { env = process.env, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

test("20 concurrent relevo-secret set processes persist all vault secrets and keychain index entries without loss", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-conc-")));
  try {
    const home = path.join(tmp, "home");
    const secretBin = fileURLToPath(new URL("../relevo-secret.mjs", import.meta.url));
    const secretCliUrl = new URL("../../mods/relevo/runtime/secret-cli.mjs", import.meta.url).href;
    const count = 20;

    // 1. 20 concurrent `relevo-secret set` subprocesses against the file (vault) backend.
    const vaultResults = await Promise.all(
      Array.from({ length: count }, (_, i) => runChild(
        [secretBin, "set", `VAULT_KEY_${i}`, "--global"],
        { env: { ...process.env, HOME: home, RELEVO_SECRET_BACKEND: "vault" }, input: `vault-val-${i}\n` },
      )),
    );
    for (const r of vaultResults) assert.equal(r.code, 0, `vault set failed: ${r.stderr}`);

    const vaultFile = path.join(home, ".local", "state", "relevo", "secrets", "vault.json");
    assert.equal(fs.statSync(vaultFile).mode & 0o777, 0o600);
    const vault = createVaultStore(vaultFile);
    for (let i = 0; i < count; i++) {
      assert.equal(vault.get("global", `VAULT_KEY_${i}`), `vault-val-${i}`);
    }
    const listed = await runChild([secretBin, "names", "--json"], {
      env: { ...process.env, HOME: home, RELEVO_SECRET_BACKEND: "vault" },
    });
    assert.equal(listed.code, 0);
    assert.equal(JSON.parse(listed.stdout).length, count);

    // 2. 20 concurrent keychain index writes serialize without dropping any entry.
    const idxScript = `import { createKeychainStore } from ${JSON.stringify(secretCliUrl)};`
      + `const s = createKeychainStore({ home: process.argv[1], execSync: () => "" });`
      + `s.set("global", process.argv[2], "val");`;
    const indexResults = await Promise.all(
      Array.from({ length: count }, (_, i) => runChild(
        ["--input-type=module", "-e", idxScript, home, `IDX_KEY_${i}`],
        { env: { ...process.env, HOME: home } },
      )),
    );
    for (const r of indexResults) assert.equal(r.code, 0, `index set failed: ${r.stderr}`);

    const indexFile = path.join(home, ".local", "state", "relevo", "secrets", "index.json");
    assert.equal(fs.statSync(indexFile).mode & 0o777, 0o600);
    const indexDoc = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    const names = new Set(indexDoc.entries.map((e) => e.name));
    assert.equal(names.size, count);
    for (let i = 0; i < count; i++) assert.ok(names.has(`IDX_KEY_${i}`), `missing IDX_KEY_${i}`);

    // Lock directories are cleaned up and symlinked vault files are refused.
    const stateEntries = fs.readdirSync(path.dirname(vaultFile));
    assert.equal(stateEntries.some((n) => n.endsWith(".lock") || n.endsWith(".acquire")), false);

    const outside = path.join(tmp, "outside.json");
    fs.writeFileSync(outside, '{"keep":true}');
    const symlinkVault = path.join(tmp, "link-vault.json");
    fs.symlinkSync(outside, symlinkVault);
    assert.throws(() => createVaultStore(symlinkVault).set("global", "X", "y"), /Refusing unsafe/);
    assert.equal(fs.readFileSync(outside, "utf8"), '{"keep":true}');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
