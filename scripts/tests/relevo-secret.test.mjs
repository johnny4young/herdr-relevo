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
import { createKeychainStore, createVaultStore, main } from "../../mods/relevo/runtime/secret-cli.mjs";

function cleanEnv(extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "HC_TERMINAL_ID" || k === "RELEVO_REPO" || k.startsWith("GIT_")) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

function gitRun(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: cleanEnv({
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    }),
  });
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "ok\n");
  gitRun(dir, ["add", "README.md"]);
  gitRun(dir, ["commit", "-m", "init"]);
}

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
  const baseEnv = cleanEnv();
  let io = captureIO();
  assert.equal(await main(["set", "API_TOKEN", "--global"], { home, env: baseEnv, store: vault, readInput: async () => "global-secret-1234", ...io }), 0);
  assert.equal(await main(["set", "API_TOKEN", "--repo", "acme/app"], { home, env: baseEnv, store: vault, readInput: async () => "repo-secret-9876", ...io }), 0);
  assert.equal(await main(["set", "OP_KEY", "--global"], { home, env: baseEnv, store: vault, readInput: async () => "op://Dev/Stripe/key", ...io }), 0);

  // List in repo scope resolves repo override
  io = captureIO();
  assert.equal(await main(["list", "--repo", "acme/app", "--json"], { home, env: baseEnv, hostname: "devbox", store: vault, ...io }), 0);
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
    return { folder, file: path.join(folder, "value"), done: main(["set", ...args, "--value-folder", folder], { home, env: baseEnv, store: vault, ...io, ...deps }) };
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
    assert.equal(await main(["set", "BAD_KEY", "--value-folder", folder], { home, env: baseEnv, store: vault, ...io }), 1);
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
      execSync: (bin, args) => { if (bin === "ps") return ""; asked.push([bin, ...args]); return "fake-resolved"; }, spawnImpl: (...args) => { ran = true; return spawn(...args); } });
    return { code, asked, ran, err: io.err() };
  };
  const set = async (value) => { const io = captureIO(); return [await main(["set", "TOK", "--global"], { home, env: cleanEnv(), store, readInput: async () => value, ...io }), io.err()]; };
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
  const set = async (value, args, store = kc) => { const io = captureIO(); return [await main(["set", ...args], { home, env: cleanEnv(), store, readInput: async () => value, ...io }), io.err()]; };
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
    assert.equal(await main(["set", "K", "--global"], { home, env: cleanEnv(), store, readInput: async () => "fake-value", ...io }), 1);
    assert.deepEqual([io.out(), io.err(), stdio], ["", `The Keychain did not save K (security: ${code})\n`, ["pipe", "ignore", "ignore"]]);
    assert.deepEqual(store.list(), []);
  }
});

test("secret-cli ask/cancel/run rejects reviewers and sets/clears terminal labels", async () => {
  const calls = [];
  const execMock = (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "hc" && args[0] === "get") {
      if (args[2] === "t-nocwd") {
        return JSON.stringify({ state: "live", pid: process.pid, labels: { "herdr.role": "executor" } });
      }
      return JSON.stringify({ state: "live", pid: process.pid, cwd: "/code/app", labels: { "herdr.role": args[2] === "t-rev" ? "reviewer" : "executor" } });
    }
    return "";
  };

  let io = captureIO();
  const revCode = await main(["ask", "NPM_TOKEN", "--why", "publish"], { cwd: "/code/app", env: { HC_TERMINAL_ID: "t-rev" }, execSync: execMock, ...io });
  assert.equal(revCode, 1);
  assert.match(io.err(), /Reviewer agents cannot/);

  // Reviewer is blocked on `run` too.
  io = captureIO();
  const revRunCode = await main(["run", "NPM_TOKEN", "--", "true"], { cwd: "/code/app", env: { HC_TERMINAL_ID: "t-rev" }, execSync: execMock, ...io });
  assert.equal(revRunCode, 1);
  assert.match(io.err(), /Reviewer agents cannot/);

  // Missing term.cwd on ask fails closed and never sets a label.
  io = captureIO();
  const noCwdCode = await main(["ask", "NPM_TOKEN", "--why", "publish"], { cwd: "/code/app", env: { HC_TERMINAL_ID: "t-nocwd" }, execSync: execMock, ...io });
  assert.equal(noCwdCode, 1);
  assert.equal(calls.some((c) => c[0] === "hc" && c[1] === "label" && c[2] === "t-nocwd"), false);

  io = captureIO();
  const okCode = await main(["ask", "NPM_TOKEN", "--why", "publish package"], { cwd: "/code/app", env: { HC_TERMINAL_ID: "t-exec" }, execSync: execMock, ...io });
  assert.equal(okCode, 0);
  assert.ok(calls.some((c) => c[0] === "hc" && c[1] === "label" && c[2] === "t-exec" && c[3] === "relevo.secret.ask.NPM_TOKEN=publish package"));

  const asks = extractSecretAsks([{ address: "t-exec", state: "live", cwd: "/code/app", labels: { "relevo.secret.ask.NPM_TOKEN": "publish package" } }]);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].name, "NPM_TOKEN");
});

function runChild(args, { env = process.env, input = "", cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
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
        { env: cleanEnv({ HOME: home, RELEVO_SECRET_BACKEND: "vault" }), input: `vault-val-${i}\n` },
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
      env: cleanEnv({ HOME: home, RELEVO_SECRET_BACKEND: "vault" }),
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

test("cross-repo isolation and git tamper resistance pin Herdr terminals to their bound workspace", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-iso-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  const repoASub = path.join(repoA, "sub");
  const repoAWt = path.join(tmp, "repo-a-wt");
  const repoAWtRel = path.join(tmp, "repo-a-wt-rel");
  const repoAInRepoWt = path.join(repoA, ".claude", "worktrees", "feat1");
  const repoB = path.join(tmp, "repo-b");
  const bareRepo = path.join(tmp, "app.git");
  const bareWt = path.join(tmp, "bare-wt");
  const bareWtSub = path.join(bareWt, "deep");
  const superRepo = path.join(tmp, "super");
  const subSrc = path.join(tmp, "sub-src");
  const dirA = path.join(tmp, "dir-a");
  const dirASub = path.join(dirA, "sub");
  const dirB = path.join(tmp, "dir-b");
  const homeDir = path.join(tmp, "home-tab");

  initRepo(repoA);
  fs.mkdirSync(repoASub, { recursive: true });
  gitRun(repoA, ["worktree", "add", repoAWt, "-b", "wt-abs"]);
  gitRun(repoA, ["config", "worktree.useRelativePaths", "true"]);
  gitRun(repoA, ["worktree", "add", repoAWtRel, "-b", "wt-rel"]);
  gitRun(repoA, ["worktree", "add", repoAInRepoWt, "-b", "wt-in-repo"]);
  initRepo(repoB);

  fs.mkdirSync(bareRepo, { recursive: true });
  gitRun(bareRepo, ["init", "--bare", "-b", "main"]);
  gitRun(repoA, ["push", bareRepo, "main:main"]);
  gitRun(bareRepo, ["worktree", "add", bareWt, "main"]);
  fs.mkdirSync(bareWtSub, { recursive: true });

  initRepo(subSrc);
  initRepo(superRepo);
  execFileSync("git", ["-C", superRepo, "-c", "protocol.file.allow=always", "submodule", "add", subSrc, "packages/mod-sub"], {
    encoding: "utf8",
    env: cleanEnv({
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    }),
  });
  const subRepo = path.join(superRepo, "packages", "mod-sub");
  const subRepoDeep = path.join(subRepo, "deep");
  fs.mkdirSync(subRepoDeep, { recursive: true });

  fs.mkdirSync(dirASub, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.symlinkSync(dirB, path.join(dirA, "link"));
  fs.mkdirSync(homeDir, { recursive: true });

  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-a", "OWN_SECRET", "fake-val-a");
  vault.set("repo:repo-b", "OTHER_SECRET", "fake-val-b");
  vault.set("repo:bare-wt", "BARE_SECRET", "fake-val-bare");
  vault.set("repo:mod-sub", "SUB_SECRET", "fake-val-sub");
  vault.set("repo:dir-a", "DIR_A_SECRET", "fake-val-dira");
  vault.set("repo:dir-b", "DIR_B_SECRET", "fake-val-dirb");
  vault.set("global", "SHARED_SECRET", "fake-val-global");

  const makeExec = (termById) => (bin, args, opts) => {
    if (bin === "hc" && args[0] === "get") {
      const term = termById[args[2]];
      if (!term) return JSON.stringify({ error: "not found" });
      return JSON.stringify(term);
    }
    if (bin === "hc" && args[0] === "label") return "";
    if (bin === "ps") return `1 node relevo-secret.mjs\n`;
    return execFileSync(bin, args, opts);
  };

  const execA = makeExec({
    "t-a": { state: "live", pid: process.pid, cwd: repoA, labels: { "herdr.role": "executor" } },
    "t-inrepo-wt": { state: "live", pid: process.pid, cwd: repoAInRepoWt, labels: { "herdr.role": "executor" } },
    "t-nocwd": { state: "live", pid: process.pid, labels: { "herdr.role": "executor" } },
    "t-home": { state: "live", pid: process.pid, cwd: homeDir, labels: { "herdr.role": "executor" } },
    "t-dira": { state: "live", pid: process.pid, cwd: dirA, labels: { "herdr.role": "executor" } },
    "t-bare": { state: "live", pid: process.pid, cwd: bareWtSub, labels: { "herdr.role": "executor" } },
    "t-sub": { state: "live", pid: process.pid, cwd: subRepoDeep, labels: { "herdr.role": "executor" } },
  });

  // list --repo repo-b -> exit 1 naming repo-a and repo-b
  let io = captureIO();
  assert.equal(await main(["list", "--repo", "repo-b", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-a" }), store: vault, execSync: execA, ...io }), 1);
  assert.match(io.err(), /repo-a/);
  assert.match(io.err(), /repo-b/);

  // list --repo acme/repo-a -> exit 1 naming accepted slug repo-a
  io = captureIO();
  assert.equal(await main(["list", "--repo", "acme/repo-a", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-a" }), store: vault, execSync: execA, ...io }), 1);
  assert.match(io.err(), /repo-a/);

  // run OTHER_SECRET --repo repo-b -> exit 1, child never spawned
  let spawned = false;
  io = captureIO();
  assert.equal(await main(["run", "OTHER_SECRET", "--repo", "repo-b", "--", process.execPath, "-e", "process.exit(0)"], {
    home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-a" }), store: vault, execSync: execA,
    spawnImpl: (...a) => { spawned = true; return spawn(...a); }, ...io,
  }), 1);
  assert.equal(spawned, false);

  // RELEVO_REPO: "repo-b" in env -> exit 1 for list and run
  for (const args of [["list", "--json"], ["run", "OTHER_SECRET", "--", process.execPath, "-e", "process.exit(0)"]]) {
    io = captureIO();
    assert.equal(await main(args, { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-a", RELEVO_REPO: "repo-b" }), store: vault, execSync: execA, ...io }), 1);
  }

  // cwd changed to repo-b (omitting --repo) -> exit 1 for list and run
  for (const args of [["list", "--json"], ["run", "OTHER_SECRET", "--", process.execPath, "-e", "process.exit(0)"]]) {
    io = captureIO();
    assert.equal(await main(args, { home, cwd: repoB, env: cleanEnv({ HC_TERMINAL_ID: "t-a" }), store: vault, execSync: execA, ...io }), 1);
  }

  // Home tab after cd into git repo-a -> ask, list, and run all exit 1 naming home-tab
  for (const args of [
    ["ask", "OWN_SECRET", "--why", "need it"],
    ["list", "--json"],
    ["run", "OWN_SECRET", "--", process.execPath, "-e", "process.exit(0)"],
  ]) {
    io = captureIO();
    assert.equal(await main(args, { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-home" }), store: vault, execSync: execA, ...io }), 1);
    assert.match(io.err(), /home-tab/);
  }

  // Missing term.cwd -> exit 1 on --repo repo-b and on cwd in repo-b
  io = captureIO();
  assert.equal(await main(["list", "--repo", "repo-b", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-nocwd" }), store: vault, execSync: execA, ...io }), 1);
  io = captureIO();
  assert.equal(await main(["list", "--json"], { home, cwd: repoB, env: cleanEnv({ HC_TERMINAL_ID: "t-nocwd" }), store: vault, execSync: execA, ...io }), 1);

  // Valid same-repo access: repo-a, repo-a/sub, absolute worktree, relative-path worktree, in-repo .claude/worktrees, and explicit --repo repo-a
  for (const [args, dir, tid] of [
    [["list", "--json"], repoA, "t-a"],
    [["list", "--json"], repoASub, "t-a"],
    [["list", "--json"], repoAWt, "t-a"],
    [["list", "--json"], repoAWtRel, "t-a"],
    [["list", "--json"], repoAInRepoWt, "t-inrepo-wt"],
    [["list", "--repo", "repo-a", "--json"], repoA, "t-a"],
  ]) {
    io = captureIO();
    assert.equal(await main(args, { home, cwd: dir, env: cleanEnv({ HC_TERMINAL_ID: tid }), store: vault, execSync: execA, ...io }), 0, `${args.join(" ")} in ${dir}: ${io.err()}`);
    assert.deepEqual(JSON.parse(io.out()), [
      { name: "OWN_SECRET", scope: "repo:repo-a" },
      { name: "SHARED_SECRET", scope: "global" },
    ]);
  }
  io = captureIO();
  assert.equal(await main(["run", "OWN_SECRET", "--", process.execPath, "-e", "process.exit(process.env.OWN_SECRET === 'fake-val-a' ? 0 : 9)"], {
    home, cwd: repoAWtRel, env: cleanEnv({ HC_TERMINAL_ID: "t-a" }), store: vault, execSync: execA, ...io,
  }), 0);

  // Bare-repo worktree subfolder and verified submodule subfolder resolve to path.basename(top)
  io = captureIO();
  assert.equal(await main(["list", "--json"], { home, cwd: bareWtSub, env: cleanEnv({ HC_TERMINAL_ID: "t-bare" }), store: vault, execSync: execA, ...io }), 0, io.err());
  assert.deepEqual(JSON.parse(io.out()), [
    { name: "BARE_SECRET", scope: "repo:bare-wt" },
    { name: "SHARED_SECRET", scope: "global" },
  ]);
  io = captureIO();
  assert.equal(await main(["list", "--json"], { home, cwd: subRepoDeep, env: cleanEnv({ HC_TERMINAL_ID: "t-sub" }), store: vault, execSync: execA, ...io }), 0, io.err());
  assert.deepEqual(JSON.parse(io.out()), [
    { name: "SHARED_SECRET", scope: "global" },
    { name: "SUB_SECRET", scope: "repo:mod-sub" },
  ]);

  // Non-git symlink escape vs real subdir
  io = captureIO();
  assert.equal(await main(["list", "--json"], { home, cwd: path.join(dirA, "link"), env: cleanEnv({ HC_TERMINAL_ID: "t-dira" }), store: vault, execSync: execA, ...io }), 1);
  io = captureIO();
  assert.equal(await main(["list", "--json"], { home, cwd: dirASub, env: cleanEnv({ HC_TERMINAL_ID: "t-dira" }), store: vault, execSync: execA, ...io }), 0, io.err());
  assert.deepEqual(JSON.parse(io.out()), [
    { name: "DIR_A_SECRET", scope: "repo:dir-a" },
    { name: "SHARED_SECRET", scope: "global" },
  ]);

  // Real subprocess GIT_DIR and GIT_COMMON_DIR spoofing: list and run stay scoped strictly to repo-a
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeHc = path.join(binDir, "hc");
  fs.writeFileSync(fakeHc, `#!/bin/sh
if [ "$1" = "get" ]; then
  printf '{"state":"live","pid":%s,"cwd":"%s","labels":{"herdr.role":"executor"}}\\n' "$PPID" "${repoA}"
  exit 0
fi
exit 0
`, { mode: 0o755 });
  const secretBin = fileURLToPath(new URL("../relevo-secret.mjs", import.meta.url));
  const vaultPath = path.join(tmp, "vault.json");
  for (const spoof of [{ GIT_DIR: path.join(repoB, ".git") }, { GIT_COMMON_DIR: path.join(repoB, ".git") }]) {
    const subEnv = cleanEnv({
      HOME: home,
      PATH: `${binDir}:${process.env.PATH}`,
      HC_TERMINAL_ID: "t-subproc",
      RELEVO_SECRET_BACKEND: "vault",
      RELEVO_SECRET_VAULT: vaultPath,
      ...spoof,
    });
    const listRes = await runChild([secretBin, "list", "--json"], { cwd: repoA, env: subEnv });
    assert.equal(listRes.code, 0, `list failed under ${Object.keys(spoof)[0]}: ${listRes.stderr}`);
    assert.deepEqual(JSON.parse(listRes.stdout), [
      { name: "OWN_SECRET", scope: "repo:repo-a" },
      { name: "SHARED_SECRET", scope: "global" },
    ]);
    const runOther = await runChild([secretBin, "run", "OTHER_SECRET", "--", process.execPath, "-e", "process.exit(0)"], { cwd: repoA, env: subEnv });
    assert.equal(runOther.code, 1, `run OTHER_SECRET must fail under ${Object.keys(spoof)[0]}`);
    const runOwn = await runChild([secretBin, "run", "OWN_SECRET", "--", process.execPath, "-e", "process.exit(process.env.OWN_SECRET === 'fake-val-a' ? 0 : 9)"], { cwd: repoA, env: subEnv });
    assert.equal(runOwn.code, 0, `run OWN_SECRET failed under ${Object.keys(spoof)[0]}: ${runOwn.stderr}`);
  }

  // Forged git metadata: forged .git file, forged commondir in .git directory, symlinked .git, and unreadable top
  const forgedFileDir = path.join(tmp, "forged-file");
  fs.mkdirSync(forgedFileDir, { recursive: true });
  fs.writeFileSync(path.join(forgedFileDir, ".git"), `gitdir: ${path.join(repoB, ".git")}\n`);

  const forgedWtPtrDir = path.join(tmp, "forged-wt-ptr");
  fs.mkdirSync(forgedWtPtrDir, { recursive: true });
  const repoBWt = path.join(tmp, "repo-b-wt");
  gitRun(repoB, ["worktree", "add", repoBWt, "-b", "wt-b"]);
  fs.writeFileSync(path.join(forgedWtPtrDir, ".git"), `gitdir: ${path.join(repoB, ".git", "worktrees", "repo-b-wt")}\n`);

  const forgedCommonRepo = path.join(tmp, "forged-common");
  initRepo(forgedCommonRepo);
  fs.writeFileSync(path.join(forgedCommonRepo, ".git", "commondir"), `${path.join(repoB, ".git")}\n`);

  const forgedSymlinkDir = path.join(tmp, "forged-link");
  fs.mkdirSync(forgedSymlinkDir, { recursive: true });
  fs.symlinkSync(path.join(repoB, ".git"), path.join(forgedSymlinkDir, ".git"));

  const execForged = makeExec({
    "t-forged-file": { state: "live", pid: process.pid, cwd: forgedFileDir, labels: { "herdr.role": "executor" } },
    "t-forged-wt": { state: "live", pid: process.pid, cwd: forgedWtPtrDir, labels: { "herdr.role": "executor" } },
    "t-forged-common": { state: "live", pid: process.pid, cwd: forgedCommonRepo, labels: { "herdr.role": "executor" } },
    "t-forged-link": { state: "live", pid: process.pid, cwd: forgedSymlinkDir, labels: { "herdr.role": "executor" } },
  });
  for (const [tid, dir] of [
    ["t-forged-file", forgedFileDir],
    ["t-forged-wt", forgedWtPtrDir],
    ["t-forged-common", forgedCommonRepo],
    ["t-forged-link", forgedSymlinkDir],
  ]) {
    io = captureIO();
    assert.equal(await main(["list", "--json"], { home, cwd: dir, env: cleanEnv({ HC_TERMINAL_ID: tid }), store: vault, execSync: execForged, ...io }), 1, tid);
    assert.match(io.err(), /git metadata could not be verified/, tid);
  }

  // Unreadable/non-existent top returned by git when verifyLayout: true fails closed
  const execBadTop = (bin, args) => {
    if (bin === "hc" && args[0] === "get") return JSON.stringify({ state: "live", pid: process.pid, cwd: repoA, labels: { "herdr.role": "executor" } });
    if (bin === "ps") return "1 node relevo-secret.mjs\n";
    if (bin === "env") return `${path.join(tmp, "nonexistent-top")}\n${path.join(repoA, ".git")}\n${path.join(repoA, ".git")}\n`;
    return "";
  };
  io = captureIO();
  assert.equal(await main(["list", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-badtop" }), store: vault, execSync: execBadTop, ...io }), 1);
  assert.match(io.err(), /git metadata could not be verified/);
});

test("reviewers are blocked on all 7 subcommands across all variants and wrapped lifecycle transitions", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-rev-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  initRepo(repoA);
  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-a", "EXISTING", "fake-val");

  const agySettings = JSON.stringify({
    toolPermission: "request-review",
    permissions: { allow: ["write_file(/tmp/my reports/out)"], deny: ["command(*)", "read_file(/tmp/my checkout/.env)"] },
  });
  const wrappedCodexArgv = ["zsh", "-lic", '"$@"; exec "$0" -li', "zsh", "codex", "--ask-for-approval", "never", "-c", 'default_permissions="relevo_reviewer_xyz"'];
  const wrappedAgyArgv = ["zsh", "-lic", '"$@"; exec "$0" -li', "zsh", "agy", "--settings", agySettings];

  const reviewerCases = [
    { name: "herdr.role=reviewer", term: { state: "live", pid: process.pid, cwd: repoA, labels: { "herdr.role": "reviewer" } }, ps: "1 claude\n" },
    { name: "relevo.role=reviewer", term: { state: "live", pid: process.pid, cwd: repoA, labels: { "relevo.role": "reviewer" } }, ps: "1 claude\n" },
    { name: "relevo.reviewer-session", term: { state: "live", pid: process.pid, cwd: repoA, labels: { "relevo.reviewer-session": "11111111-2222-4333-8444-555555555555", "agent.account": "work" } }, ps: "1 claude\n" },
    { name: "codex -c default_permissions", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, argv: ["codex", "-c", 'default_permissions="relevo_reviewer_abc"'] }, ps: '1 codex -c default_permissions="relevo_reviewer_abc"\n' },
    { name: "codex attached -cdefault_permissions", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, foreground: { pid: process.pid, argv: ["codex", '-cdefault_permissions="relevo_reviewer_abc"'] } }, ps: "1 codex\n" },
    { name: "codex --config=default_permissions", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, argv: ["codex", '--config=default_permissions="relevo_reviewer"'] }, ps: "1 codex\n" },
    { name: "agy reviewer with spaces in ps args", term: { state: "live", pid: process.pid, cwd: repoA, labels: {} }, ps: `1 agy --add-dir /tmp/my reports --settings ${agySettings}\n` },
    { name: "hookless claude reviewer args", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, foreground: { pid: process.pid, argv: ["claude", "--permission-mode", "dontAsk", "--tools", "Read,Write,Grep,Glob"] } }, ps: "1 claude\n" },
    { name: "live wrapped codex reviewer", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, argv: wrappedCodexArgv, foreground: { pid: process.pid, argv: ["codex", "-c", 'default_permissions="relevo_reviewer_xyz"'] } }, ps: '1 codex -c default_permissions="relevo_reviewer_xyz"\n' },
    { name: "live wrapped agy reviewer", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, argv: wrappedAgyArgv, foreground: { pid: process.pid, argv: ["agy", "--settings", agySettings] } }, ps: `1 agy --settings ${agySettings}\n` },
    { name: "wrapped reviewer with empty ps and null foreground (fail-closed)", term: { state: "live", pid: process.pid, cwd: repoA, labels: {}, argv: wrappedCodexArgv, foreground: null }, ps: "" },
  ];

  const subcommands = [
    ["set", "NEW_KEY", "--repo", "repo-a"],
    ["rm", "EXISTING", "--repo", "repo-a"],
    ["names", "--json"],
    ["list", "--json"],
    ["ask", "NEW_KEY", "--why", "test"],
    ["cancel", "EXISTING"],
    ["run", "EXISTING", "--", process.execPath, "-e", "process.exit(0)"],
  ];

  for (const rc of reviewerCases) {
    let hcMutated = false;
    const execMock = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") return JSON.stringify(rc.term);
      if (bin === "hc" && args[0] === "label") { hcMutated = true; return ""; }
      if (bin === "ps") return rc.ps;
      return execFileSync(bin, args, opts);
    };
    for (const argv of subcommands) {
      const io = captureIO();
      const code = await main(argv, {
        home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-rev" }), store: vault, execSync: execMock,
        readInput: async () => "fake-override", ...io,
      });
      assert.equal(code, 1, `${rc.name} on ${argv[0]} should fail`);
      assert.match(io.err(), /Reviewer agents cannot/, `${rc.name} on ${argv[0]}`);
    }
    assert.equal(hcMutated, false, `${rc.name} must not mutate hc labels`);
    assert.equal(vault.get("repo:repo-a", "EXISTING"), "fake-val");
    assert.equal(vault.get("repo:repo-a", "NEW_KEY"), null);
  }

  // Exited wrapped reviewer: realistic CLI foreground + complete ps ancestry ending at term.pid (zsh -li) -> human allowed
  const shellPid = process.pid + 10000;
  const exitedTerm = {
    state: "live",
    pid: shellPid,
    cwd: repoA,
    labels: {},
    argv: wrappedCodexArgv,
    foreground: { pid: process.pid, argv: ["node", "/usr/local/bin/relevo-secret.mjs", "set", "HUMAN_KEY"] },
  };
  const execExitedHuman = (bin, args, opts) => {
    if (bin === "hc" && args[0] === "get") return JSON.stringify(exitedTerm);
    if (bin === "ps") {
      const targetPid = Number(args.at(-1));
      if (targetPid === process.pid) return `${shellPid} node /usr/local/bin/relevo-secret.mjs set HUMAN_KEY\n`;
      if (targetPid === shellPid) return "1 zsh -li\n";
      return "";
    }
    return execFileSync(bin, args, opts);
  };
  let io = captureIO();
  assert.equal(await main(["set", "HUMAN_KEY", "--repo", "repo-a"], {
    home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-exited" }), store: vault, execSync: execExitedHuman, readInput: async () => "fake-human-val", ...io,
  }), 0, io.err());
  io = captureIO();
  assert.equal(await main(["names", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-exited" }), store: vault, execSync: execExitedHuman, ...io }), 0, io.err());
  io = captureIO();
  assert.equal(await main(["rm", "HUMAN_KEY", "--repo", "repo-a"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-exited" }), store: vault, execSync: execExitedHuman, ...io }), 0, io.err());

  // New executor (claude) started in the same exited wrapped reviewer tab -> non-reviewer agent (blocked set/rm/names, allowed list/run/ask)
  const claudePid = process.pid + 5000;
  const reusedTerm = {
    state: "live",
    pid: shellPid,
    cwd: repoA,
    labels: {},
    argv: wrappedCodexArgv,
    foreground: { pid: claudePid, argv: ["claude", "--model", "opus"] },
  };
  const execReused = (bin, args, opts) => {
    if (bin === "hc" && args[0] === "get") return JSON.stringify(reusedTerm);
    if (bin === "hc" && args[0] === "label") return "";
    if (bin === "ps") {
      const targetPid = Number(args.at(-1));
      if (targetPid === process.pid) return `${claudePid} node /usr/local/bin/relevo-secret.mjs list\n`;
      if (targetPid === claudePid) return `${shellPid} /opt/homebrew/bin/claude --model opus\n`;
      if (targetPid === shellPid) return "1 zsh -li\n";
      return "";
    }
    return execFileSync(bin, args, opts);
  };
  for (const args of [["set", "K", "--repo", "repo-a"], ["rm", "EXISTING", "--repo", "repo-a"], ["names", "--json"]]) {
    io = captureIO();
    assert.equal(await main(args, { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-reused" }), store: vault, execSync: execReused, readInput: async () => "fake", ...io }), 1);
    assert.match(io.err(), /Agent terminals cannot/);
  }
  for (const args of [
    ["list", "--json"],
    ["ask", "NEEDED", "--why", "test"],
    ["run", "EXISTING", "--", process.execPath, "-e", "process.exit(process.env.EXISTING === 'fake-val' ? 0 : 9)"],
  ]) {
    io = captureIO();
    assert.equal(await main(args, { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-reused" }), store: vault, execSync: execReused, ...io }), 0, `${args[0]}: ${io.err()}`);
  }

  // extractSecretAsks filters live reviewers, keeps exited wrapped tab asks, and prefers k.cwd over k.foreground.cwd
  const asks = extractSecretAsks([
    { address: "t-exec", state: "live", cwd: "/code/repo-a", foreground: { cwd: "/code/repo-b" }, labels: { "relevo.secret.ask.OK_KEY": "legit" } },
    { address: "t-rev-role", state: "live", cwd: "/code/repo-a", labels: { "herdr.role": "reviewer", "relevo.secret.ask.BAD1": "nope" } },
    { address: "t-rev-sess", state: "live", cwd: "/code/repo-a", labels: { "relevo.reviewer-session": "11111111-2222-4333-8444-555555555555", "relevo.secret.ask.BAD2": "nope" } },
    { address: "t-rev-codex", state: "live", cwd: "/code/repo-a", argv: wrappedCodexArgv, foreground: { pid: 222, argv: ["codex"] }, pid: 111, labels: { "relevo.secret.ask.BAD3": "nope" } },
    { address: "t-rev-agy", state: "live", cwd: "/code/repo-a", argv: wrappedAgyArgv, foreground: { pid: 333, argv: ["agy"] }, pid: 112, labels: { "relevo.secret.ask.BAD4": "nope" } },
    { address: "t-exited-wrap", state: "live", cwd: "/code/repo-a", argv: wrappedCodexArgv, pid: 113, foreground: { pid: 113, argv: ["-zsh"] }, labels: { "relevo.secret.ask.AFTER_EXIT": "from shell" } },
  ]);
  assert.deepEqual(asks.map((a) => ({ address: a.address, name: a.name, cwd: a.cwd })), [
    { address: "t-exec", name: "OK_KEY", cwd: "/code/repo-a" },
    { address: "t-exited-wrap", name: "AFTER_EXIT", cwd: "/code/repo-a" },
  ]);
});

test("non-reviewer agent terminals vs plain human Herdr shells, drop-folder protection, and out-of-Herdr callers", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-agent-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  initRepo(repoA);
  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-a", "OWN_SECRET", "fake-val-a");

  const dropDir = path.join(home, ".local", "state", "relevo", "secrets", "drop");
  fs.mkdirSync(dropDir, { recursive: true, mode: 0o700 });

  const fgPid = process.pid + 2000;
  const termPid = process.pid + 3000;
  const agentFixtures = [
    {
      name: "status.app=claude-code",
      term: { state: "live", pid: process.pid, cwd: repoA, status: { app: "claude-code", state: "working" }, labels: {} },
      psMap: { [process.pid]: "1 zsh -li\n" },
    },
    {
      name: "herdr.role=executor",
      term: { state: "live", pid: process.pid, cwd: repoA, status: null, labels: { "herdr.role": "executor" } },
      psMap: { [process.pid]: "1 zsh -li\n" },
    },
    {
      name: "agent.account=work",
      term: { state: "live", pid: process.pid, cwd: repoA, status: null, labels: { "agent.account": "work" } },
      psMap: { [process.pid]: "1 zsh -li\n" },
    },
    {
      name: "ps returns claude at matched term.pid",
      term: { state: "live", pid: process.pid, cwd: repoA, status: null, labels: {}, foreground: { pid: process.pid, name: null } },
      psMap: { [process.pid]: "1 /usr/local/bin/claude\n" },
    },
    {
      name: "ps returns claude at matched term.foreground.pid",
      term: { state: "live", pid: termPid, cwd: repoA, status: null, labels: {}, foreground: { pid: fgPid, name: null } },
      psMap: { [process.pid]: `${fgPid} sh -c relevo-secret\n`, [fgPid]: `${termPid} claude\n`, [termPid]: "1 zsh -li\n" },
    },
    {
      name: "node-wrapped codex in ps ancestry",
      term: { state: "live", pid: termPid, cwd: repoA, status: null, labels: {}, foreground: { pid: fgPid, name: null } },
      psMap: { [process.pid]: `${fgPid} sh -c relevo-secret\n`, [fgPid]: `${termPid} node /usr/local/bin/codex\n`, [termPid]: "1 zsh -li\n" },
    },
  ];

  for (const fx of agentFixtures) {
    const execMock = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") return JSON.stringify(fx.term);
      if (bin === "hc" && args[0] === "label") return "";
      if (bin === "ps") return fx.psMap[Number(args.at(-1))] ?? "";
      return execFileSync(bin, args, opts);
    };

    // Blocked on set, set --value-folder (leaving drop untouched), rm, and names
    const drop = path.join(dropDir, `ask.${fx.name.replace(/[^a-z0-9]/gi, "_")}`);
    fs.mkdirSync(drop, { mode: 0o700 });
    fs.writeFileSync(path.join(drop, "value"), '"fake-dropped"');

    let io = captureIO();
    assert.equal(await main(["set", "AGENT_KEY", "--value-folder", drop, "--repo", "repo-a"], {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-agent" }), store: vault, execSync: execMock, ...io,
    }), 1, `${fx.name} set --value-folder`);
    assert.match(io.err(), /Agent terminals cannot/);
    assert.equal(fs.existsSync(path.join(drop, "value")), true, `${fx.name} must not delete drop folder`);
    fs.rmSync(drop, { recursive: true, force: true });

    for (const args of [["set", "AGENT_KEY", "--repo", "repo-a"], ["rm", "OWN_SECRET", "--repo", "repo-a"], ["names", "--json"]]) {
      io = captureIO();
      assert.equal(await main(args, {
        home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-agent" }), store: vault, execSync: execMock, readInput: async () => "fake", ...io,
      }), 1, `${fx.name} ${args[0]}`);
      assert.match(io.err(), /Agent terminals cannot/);
    }

    // Allowed on ask, cancel, and same-repo list/run
    for (const args of [
      ["ask", "NEW_KEY", "--why", "need it"],
      ["cancel", "NEW_KEY"],
      ["list", "--json"],
      ["run", "OWN_SECRET", "--", process.execPath, "-e", "process.exit(process.env.OWN_SECRET === 'fake-val-a' ? 0 : 9)"],
    ]) {
      io = captureIO();
      assert.equal(await main(args, {
        home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-agent" }), store: vault, execSync: execMock, ...io,
      }), 0, `${fx.name} ${args[0]}: ${io.err()}`);
    }
  }

  // Tab with only relevo.opening label (plain shell in front, no agent ancestor) -> allowed on set/rm/names
  // Plain human Herdr shell -> allowed on set/rm/names and same-repo list/run
  for (const labels of [{ "relevo.opening": "1" }, {}]) {
    const execHuman = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") {
        return JSON.stringify({ state: "live", pid: process.pid, cwd: repoA, status: null, labels, foreground: { pid: process.pid, argv: ["-zsh"] } });
      }
      if (bin === "ps") return "1 -zsh\n";
      return execFileSync(bin, args, opts);
    };
    let io = captureIO();
    assert.equal(await main(["set", "HUMAN_SET", "--repo", "repo-a"], {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-human" }), store: vault, execSync: execHuman, readInput: async () => "fake-h", ...io,
    }), 0, io.err());
    io = captureIO();
    assert.equal(await main(["names", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-human" }), store: vault, execSync: execHuman, ...io }), 0, io.err());
    io = captureIO();
    assert.equal(await main(["list", "--json"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-human" }), store: vault, execSync: execHuman, ...io }), 0, io.err());
    io = captureIO();
    assert.equal(await main(["run", "HUMAN_SET", "--", process.execPath, "-e", "process.exit(process.env.HUMAN_SET === 'fake-h' ? 0 : 9)"], {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-human" }), store: vault, execSync: execHuman, ...io,
    }), 0, io.err());
    io = captureIO();
    assert.equal(await main(["rm", "HUMAN_SET", "--repo", "repo-a"], { home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-human" }), store: vault, execSync: execHuman, ...io }), 0, io.err());
  }

  // Stale HC_TERMINAL_ID on set --value-folder -> exits 1 without mutating store or deleting drop
  const staleDrop = path.join(dropDir, "ask.stale");
  fs.mkdirSync(staleDrop, { mode: 0o700 });
  fs.writeFileSync(path.join(staleDrop, "value"), '"fake-stale"');
  let io = captureIO();
  assert.equal(await main(["set", "STALE_KEY", "--value-folder", staleDrop, "--repo", "repo-a"], {
    home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-dead" }), store: vault,
    execSync: (bin, args) => (bin === "hc" && args[0] === "get" ? JSON.stringify({ state: "exited" }) : ""),
    ...io,
  }), 1);
  assert.equal(vault.get("repo:repo-a", "STALE_KEY"), null);
  assert.equal(fs.existsSync(path.join(staleDrop, "value")), true);
  fs.rmSync(staleDrop, { recursive: true, force: true });

  // Out-of-Herdr caller (no HC_TERMINAL_ID) -> allowed on set, rm, names, list --repo acme/app, run --repo acme/app
  io = captureIO();
  assert.equal(await main(["set", "LEGACY_KEY", "--repo", "acme/app"], {
    home, cwd: repoA, env: cleanEnv(), store: vault, readInput: async () => "fake-legacy", ...io,
  }), 0, io.err());
  io = captureIO();
  assert.equal(await main(["names", "--json"], { home, cwd: repoA, env: cleanEnv(), store: vault, ...io }), 0, io.err());
  io = captureIO();
  assert.equal(await main(["list", "--repo", "acme/app", "--json"], { home, cwd: repoA, env: cleanEnv(), store: vault, ...io }), 0, io.err());
  assert.ok(JSON.parse(io.out()).some((e) => e.name === "LEGACY_KEY" && e.scope === "repo:acme/app"));
  io = captureIO();
  assert.equal(await main(["run", "LEGACY_KEY", "--repo", "acme/app", "--", process.execPath, "-e", "process.exit(process.env.LEGACY_KEY === 'fake-legacy' ? 0 : 9)"], {
    home, cwd: repoA, env: cleanEnv(), store: vault, ...io,
  }), 0, io.err());
  io = captureIO();
  assert.equal(await main(["rm", "LEGACY_KEY", "--repo", "acme/app"], { home, cwd: repoA, env: cleanEnv(), store: vault, ...io }), 0, io.err());
});

test("incomplete ps ancestry fails closed for fgPid-only matches, >64 hops, failed ps hops, and empty args", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-anc-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  initRepo(repoA);
  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-a", "OWN_SECRET", "fake-val-a");

  const termPid = process.pid + 9000;
  const baseTerm = {
    state: "live",
    pid: termPid,
    cwd: repoA,
    status: null,
    labels: {},
    argv: ["-zsh"],
    foreground: { pid: process.pid, argv: ["node", "secret-cli.mjs", "names"] },
  };

  // 1. 64 sh hops before reaching termPid -> fails closed on all commands
  const deepPs = new Map();
  let cur = process.pid;
  for (let i = 0; i < 65; i++) {
    const next = i === 64 ? termPid : process.pid + 100 + i;
    deepPs.set(cur, `${next} sh -c next\n`);
    cur = next;
  }
  deepPs.set(termPid, '1 codex -c default_permissions="relevo_reviewer_deep"\n');
  const execDeep = (bin, args, opts) => {
    if (bin === "hc" && args[0] === "get") return JSON.stringify(baseTerm);
    if (bin === "ps") return deepPs.get(Number(args.at(-1))) ?? "";
    return execFileSync(bin, args, opts);
  };
  for (const argv of [["names", "--json"], ["list", "--json"], ["set", "K", "--repo", "repo-a"], ["rm", "OWN_SECRET", "--repo", "repo-a"]]) {
    const io = captureIO();
    assert.equal(await main(argv, {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-deep" }), store: vault, execSync: execDeep, readInput: async () => "fake", ...io,
    }), 1, `deep ancestry must fail closed on ${argv[0]}`);
    assert.match(io.err(), /Could not verify process ancestry/);
  }

  // 2. Failed intermediate ps hop or stale/reused fgPid whose chain hits PID 1 without reaching termPid
  for (const [label, psReply] of [
    ["failed ps hop", () => ""],
    ["stale fgPid to pid 1", () => "1 /bin/zsh\n"],
  ]) {
    const execBroken = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") return JSON.stringify(baseTerm);
      if (bin === "ps") return psReply(Number(args.at(-1)));
      return execFileSync(bin, args, opts);
    };
    const io = captureIO();
    assert.equal(await main(["names", "--json"], {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-broken" }), store: vault, execSync: execBroken, ...io,
    }), 1, label);
    assert.match(io.err(), /Could not verify process ancestry/, label);
  }

  // 3. Reached termPid (pid === process.pid) but ps returned empty args -> fails closed on set/rm/names
  const execEmptyArgs = (bin, args, opts) => {
    if (bin === "hc" && args[0] === "get") {
      return JSON.stringify({ state: "live", pid: process.pid, cwd: repoA, status: null, labels: {}, argv: ["-zsh"] });
    }
    if (bin === "ps") return "";
    return execFileSync(bin, args, opts);
  };
  for (const argv of [["names", "--json"], ["set", "K", "--repo", "repo-a"], ["rm", "OWN_SECRET", "--repo", "repo-a"]]) {
    const io = captureIO();
    assert.equal(await main(argv, {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-empty" }), store: vault, execSync: execEmptyArgs, readInput: async () => "fake", ...io,
    }), 1, `empty ps args must fail closed on ${argv[0]}`);
    assert.match(io.err(), /Agent terminals cannot/);
  }
});

test("agentBinOf detects flagged node/bun launches, npm .js entrypoints, env/bun-run/npx wrappers without false positives", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-bin-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  initRepo(repoA);
  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-a", "OWN_SECRET", "fake-val-a");

  const fgPid = process.pid + 2100;
  const termPid = process.pid + 3100;
  const term = { state: "live", pid: termPid, cwd: repoA, status: null, labels: {}, argv: ["-zsh"], foreground: { pid: fgPid, name: null } };

  const agentLines = [
    "node --no-warnings /usr/local/bin/codex",
    "node --max-old-space-size=4096 /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
    "node -r ./preload.js /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
    "/usr/bin/env claude --model opus",
    "/usr/bin/env -S claude --model opus",
    "/usr/bin/env -S node -r ./preload.js /usr/local/bin/codex",
    "env --split-string=FOO=1 claude",
    "env -u FOO BAR=1 node --no-warnings /usr/local/bin/codex.mjs",
    "bun run codex",
    "bun --cwd /tmp/app run codex",
    "bun run --cwd /tmp/app codex",
    "bun --smol run --silent /usr/local/bin/agy.cjs",
    "npx -y @openai/codex",
  ];
  for (const line of agentLines) {
    const execMock = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") return JSON.stringify(term);
      if (bin === "ps") {
        const p = Number(args.at(-1));
        if (p === process.pid) return `${fgPid} node /usr/local/bin/relevo-secret.mjs names\n`;
        if (p === fgPid) return `${termPid} ${line}\n`;
        if (p === termPid) return "1 zsh -li\n";
      }
      return execFileSync(bin, args, opts);
    };
    const io = captureIO();
    assert.equal(await main(["names", "--json"], {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-wrap" }), store: vault, execSync: execMock, ...io,
    }), 1, `should detect agent wrapper: ${line}`);
    assert.match(io.err(), /Agent terminals cannot/, line);
  }

  // Array-form foreground.argv with single-token -S payload is also detected
  const argvEnvS = { ...term, foreground: { pid: fgPid, argv: ["/usr/bin/env", "-S", "FOO=1 node --no-warnings /usr/local/bin/codex"] } };
  const ioEnvS = captureIO();
  assert.equal(await main(["names", "--json"], {
    home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-envs" }), store: vault,
    execSync: (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") return JSON.stringify(argvEnvS);
      if (bin === "ps") {
        const p = Number(args.at(-1));
        if (p === process.pid) return `${fgPid} node /usr/local/bin/relevo-secret.mjs names\n`;
        if (p === fgPid) return `${termPid} zsh -li\n`;
        if (p === termPid) return "1 zsh -li\n";
      }
      return execFileSync(bin, args, opts);
    },
    ...ioEnvS,
  }), 1, "array-form env -S payload should be detected");
  assert.match(ioEnvS.err(), /Agent terminals cannot/);

  // Non-agent node commands mentioning claude/codex in args or -e must still be allowed for humans
  for (const line of [
    "node /usr/local/bin/relevo-secret.mjs ask FOO --why claude",
    'node -e console.log("codex")',
  ]) {
    const execHuman = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") return JSON.stringify(term);
      if (bin === "ps") {
        const p = Number(args.at(-1));
        if (p === process.pid) return `${fgPid} ${line}\n`;
        if (p === fgPid) return `${termPid} zsh -li\n`;
        if (p === termPid) return "1 zsh -li\n";
      }
      return execFileSync(bin, args, opts);
    };
    const io = captureIO();
    assert.equal(await main(["names", "--json"], {
      home, cwd: repoA, env: cleanEnv({ HC_TERMINAL_ID: "t-human" }), store: vault, execSync: execHuman, ...io,
    }), 0, `false positive on human command: ${line}: ${io.err()}`);
  }
});

test("self-contained and sibling fake worktrees inside writable term.cwd or enclosing repo fail closed", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-fakewt-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  const appDir = path.join(repoA, "packages", "app");
  const siblingAppDir = path.join(repoA, "packages", "app2");
  const scratchDir = path.join(tmp, "scratch");
  initRepo(repoA);
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(siblingAppDir, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });

  const plantFakeWorktree = (targetDir, fakeRepoParent, fakeName) => {
    const fakeRepo = path.join(fakeRepoParent, fakeName);
    initRepo(fakeRepo);
    const wtAdmin = path.join(fakeRepo, ".git", "worktrees", "pwn");
    fs.mkdirSync(wtAdmin, { recursive: true });
    fs.writeFileSync(path.join(wtAdmin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(wtAdmin, "gitdir"), `${path.join(targetDir, ".git")}\n`);
    fs.writeFileSync(path.join(wtAdmin, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(targetDir, ".git"), `gitdir: ${wtAdmin}\n`);
  };

  // Variant A: fake repo-b/.git/worktrees/pwn nested inside term.cwd = repo-a/packages/app
  plantFakeWorktree(appDir, appDir, "repo-b");
  // Variant A2: fake repo-b/.git/worktrees/pwn nested inside non-git term.cwd = scratch
  plantFakeWorktree(scratchDir, scratchDir, "repo-b");
  // Variant B: fake repo-b/.git/worktrees/pwn in sibling folder inside enclosing repo-a
  plantFakeWorktree(siblingAppDir, path.join(repoA, "packages"), "repo-b");

  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-b", "VICTIM_SECRET", "fake-val-b");

  for (const [label, dir] of [
    ["nested inside repo subfolder", appDir],
    ["nested inside non-git tab", scratchDir],
    ["sibling inside enclosing repo", siblingAppDir],
  ]) {
    const execMock = (bin, args, opts) => {
      if (bin === "hc" && args[0] === "get") {
        return JSON.stringify({ state: "live", pid: process.pid, cwd: dir, labels: { "herdr.role": "executor" } });
      }
      if (bin === "ps") return "1 zsh -li\n";
      return execFileSync(bin, args, opts);
    };
    const io = captureIO();
    assert.equal(await main(["list", "--json"], {
      home, cwd: dir, env: cleanEnv({ HC_TERMINAL_ID: "t-fakewt" }), store: vault, execSync: execMock, ...io,
    }), 1, label);
    assert.match(io.err(), /git metadata could not be verified/, label);
  }
});

test("unsetting HC_TERMINAL_ID still blocks reviewer ancestors via ps while allowing non-reviewer agent test runs", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-secret-unset-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-a");
  initRepo(repoA);
  const vault = createVaultStore(path.join(tmp, "vault.json"));
  vault.set("repo:repo-a", "OWN_SECRET", "fake-val-a");
  const dropDir = path.join(home, ".local", "state", "relevo", "secrets", "drop");
  fs.mkdirSync(dropDir, { recursive: true, mode: 0o700 });

  const agySettings = JSON.stringify({ toolPermission: "request-review", permissions: { deny: ["command(*)"] } });
  const revParentLines = [
    ["claude reviewer", "claude --permission-mode dontAsk --tools Read,Write,Grep,Glob"],
    ["codex reviewer", 'codex -c default_permissions="relevo_reviewer_unset"'],
    ["agy reviewer", `agy --settings ${agySettings}`],
  ];
  const grandPid = process.ppid + 7777;
  for (const [label, revLine] of revParentLines) {
    const execMock = (bin, args, opts) => {
      if (bin === "ps") {
        const p = Number(args.at(-1));
        if (p === process.ppid) return `${grandPid} sh -c env -u HC_TERMINAL_ID relevo-secret\n`;
        if (p === grandPid) return `1 ${revLine}\n`;
        return "";
      }
      return execFileSync(bin, args, opts);
    };
    const drop = path.join(dropDir, `ask.${label.replace(/\s+/g, "_")}`);
    fs.mkdirSync(drop, { mode: 0o700 });
    fs.writeFileSync(path.join(drop, "value"), '"fake-drop"');
    for (const argv of [
      ["set", "K", "--value-folder", drop, "--repo", "repo-a"],
      ["rm", "OWN_SECRET", "--repo", "repo-a"],
      ["names", "--json"],
      ["list", "--repo", "repo-a", "--json"],
      ["run", "OWN_SECRET", "--repo", "repo-a", "--", process.execPath, "-e", "process.exit(0)"],
    ]) {
      const io = captureIO();
      assert.equal(await main(argv, {
        home, cwd: repoA, env: cleanEnv(), store: vault, execSync: execMock, ...io,
      }), 1, `${label} ${argv[0]} must be blocked even with HC_TERMINAL_ID unset`);
      assert.match(io.err(), /Reviewer agents cannot/, `${label} ${argv[0]}`);
    }
    assert.equal(fs.existsSync(path.join(drop, "value")), true, `${label} must not delete drop folder`);
    fs.rmSync(drop, { recursive: true, force: true });
  }

  // Real subprocess spawned from a process whose argv carries Codex reviewer flags vs a plain `claude.mjs` wrapper
  const secretBin = fileURLToPath(new URL("../relevo-secret.mjs", import.meta.url));
  const vaultPath = path.join(tmp, "vault.json");
  const revWrapper = path.join(tmp, "rev-parent.mjs");
  fs.writeFileSync(revWrapper, `
    import { spawnSync } from "node:child_process";
    const r = spawnSync(process.execPath, [process.argv[4], "list", "--repo", "repo-a", "--json"], { encoding: "utf8", env: process.env });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    process.exit(r.status ?? 1);
  `);
  const revSub = await runChild(
    [revWrapper, "-c", 'default_permissions="relevo_reviewer_real"', secretBin],
    { env: cleanEnv({ HOME: home, RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: vaultPath }) },
  );
  assert.equal(revSub.code, 1, `real reviewer-ancestor subprocess must fail: stdout=${revSub.stdout} stderr=${revSub.stderr}`);
  assert.match(revSub.stderr, /Reviewer agents cannot/);

  // Real subprocess under a non-reviewer `claude.mjs` parent with HC_TERMINAL_ID unset still succeeds (keeps agent-hosted test runs working)
  const agentWrapper = path.join(tmp, "claude.mjs");
  fs.writeFileSync(agentWrapper, `
    import { spawnSync } from "node:child_process";
    const r = spawnSync(process.execPath, [process.argv[2], "names", "--json"], { encoding: "utf8", env: process.env });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    process.exit(r.status ?? 1);
  `);
  const agentSub = await runChild(
    [agentWrapper, secretBin],
    { env: cleanEnv({ HOME: home, RELEVO_SECRET_BACKEND: "vault", RELEVO_SECRET_VAULT: vaultPath }) },
  );
  assert.equal(agentSub.code, 0, `non-reviewer agent-hosted out-of-Herdr subprocess must keep working: ${agentSub.stderr}`);
});
