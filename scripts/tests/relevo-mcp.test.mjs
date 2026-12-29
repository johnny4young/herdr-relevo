// The MCP server answers from Relevo's real files, with the fields it names and nothing else of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { TOOLS, handleMessage, runMcpServer } from "../relevo-mcp.mjs";
import { defaultHome, main } from "../relevo.mjs";
import { formatRunBranch } from "../../mods/relevo/lib/repo-runs.js";
import { runSlug } from "../../mods/relevo/runtime/worktree.mjs";

const RELEVO_CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../relevo.mjs");

function homes(t) {
  const root = mkdtempSync(join(tmpdir(), "relevo-mcp-")), home = join(root, "home"), appHome = join(root, "app");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
  put(join(home, ".cache/herdr-relevo/quota-personal.json"), { updated: 1700000000, access_token: "sk-ant-secret-0123456789", rate_limits: { five_hour: { used_percentage: 42, resets_at: 1700010000 } } });
  put(join(home, ".cache/herdr-relevo/quota-work.json"), { updated: 1700000001, rate_limits: null });
  put(join(appHome, "relevo-goals.json"), { goals: [{ id: "g1", title: "Rate limits", titled: true, criteria: "PRIVATE prompt" }] });
  put(join(appHome, "relevo-workflow/state.json"), { tasks: [{ id: "t1", goalId: "g1", title: "Use ghp_abcdefghij0123456789", criteria: "PRIVATE prompt", root: "/w/PRIVATE", state: "running", round: 2,
    executor: { address: "t4", label: "Work" }, worktree: { path: "/w/PRIVATE", branch: "run/limits", prUrl: "https://github.com/acme/api/pull/9" }, attempts: [{ prompt: "PRIVATE prompt" }], checksResult: [{ stdout: "PRIVATE" }] }] });
  put(join(appHome, "relevo-workflow/trains.json"), { a: { id: "a", repo: "acme/api", base: "main", status: "paused", updatedAt: 1, cars: [{ number: 9, title: "Limits", url: "u", status: "paused", note: "It did not merge", detail: "PRIVATE /w/x ghp_abcdefghij0123456789", head: "x" }] } });
  return { home, appHome };
}
const call = (name, ctx) => handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }, ctx);

test("quotas, runs and Land Trains come from the files Relevo writes, without prompts, paths, output or tokens", (t) => {
  const ctx = homes(t), read = (name) => JSON.parse(call(name, ctx).result.content[0].text);
  assert.deepEqual(read("relevo_quotas").personal, { updated: 1700000000, five_hour: { used_percentage: 42, resets_at: 1700010000 }, seven_day: null });
  assert.deepEqual(read("relevo_runs"), [{ run: "Rate limits", task: "Use [redacted]", state: "running", paused: false, attempt: 2, writer: "Work", reviewer: null, branch: "run/limits", pull_request: "https://github.com/acme/api/pull/9" }]);
  assert.deepEqual(read("relevo_land_trains")[0].pull_requests, [{ number: 9, title: "Limits", url: "u", status: "paused", note: "It did not merge" }]);
  assert.deepEqual(read("relevo_quotas").work, { updated: 1700000001, five_hour: null, seven_day: null });
  for (const { name } of TOOLS) assert.doesNotMatch(call(name, ctx).result.content[0].text, /PRIVATE|sk-ant|ghp_/, name);
  assert.equal(call("relevo_write", ctx).error.code, -32602);
});

test("a machine without Relevo's files gets empty answers", (t) => {
  const ctx = { home: homes(t).home, appHome: "/nowhere" };
  assert.deepEqual(TOOLS.slice(1).map(({ name }) => call(name, ctx).result.content[0].text), ["[]", "[]"]);
});

test("a run named by its prompt answers with ids, and so does one that doesn't say who named it", (t) => {
  const { home, appHome } = homes(t), prompt = "Fix the PRIVATE  thing\nthen more";
  const put = (goal, task = {}) => {
    writeFileSync(join(appHome, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", criteria: prompt, ...goal }] }));
    writeFileSync(join(appHome, "relevo-workflow/state.json"), JSON.stringify({ tasks: [{ id: "t1", goalId: "g1", title: goal.title, criteria: prompt, state: "running", worktree: { branch: "relevo/fix-the-private-thing" }, ...task }] }));
    const [run] = JSON.parse(call("relevo_runs", { home, appHome }).result.content[0].text);
    return [run.run, run.task, run.branch];
  };
  assert.deepEqual(put({ title: "Fix the PRIVATE  thing", titled: false }), ["g1", "t1", null]);
  assert.deepEqual(put({ title: "Fix the PRIVATE  thing" }), ["g1", "t1", null], "saved before Relevo noted it");
  assert.deepEqual(put({ title: "Older PRIVATE words", titled: false }), ["g1", "t1", null], "its prompt was edited since");
  assert.deepEqual(put({ title: "Older PRIVATE words" }), ["g1", "t1", null], "and nothing says whose words they are");
  assert.deepEqual(put({ title: "fix the private thing", titled: true }), ["g1", "t1", null], "typed, and still the prompt's start");
  assert.deepEqual(put({ title: "Limits", titled: true }, { title: "Fix the PRIVATE thing" }), ["Limits", "t1", null]);
  assert.deepEqual(put({ title: "Limits", titled: true }), ["Limits", "Limits", "relevo/fix-the-private-thing"]);
  assert.deepEqual(put({ title: "", titled: true }), ["g1", "t1", null]);
});

test("a file it can't make sense of is an error of that tool, on the protocol", (t) => {
  const { home, appHome } = homes(t);
  writeFileSync(join(appHome, "relevo-workflow/trains.json"), JSON.stringify({ a: { id: "a" } }));
  assert.deepEqual(call("relevo_land_trains", { home, appHome }).error, { code: -32603, message: "Relevo could not read what relevo_land_trains answers with" });
  writeFileSync(join(appHome, "relevo-workflow/trains.json"), "{ cut");
  assert.equal(call("relevo_land_trains", { home, appHome }).error.code, -32603);
  writeFileSync(join(home, ".cache/herdr-relevo/quota-work.json"), "");
  assert.equal(call("relevo_quotas", { home, appHome }).error.code, -32603);
});

test("a method or tool that isn't a name gets an error, and the server goes on", (t) => {
  const ctx = homes(t), bad = JSON.parse('{ "toString": 1 }');
  assert.equal(handleMessage({ jsonrpc: "2.0", id: 1, method: bad }, ctx).error.code, -32600);
  assert.equal(call(bad, ctx).error.code, -32602);
  assert.equal(handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: null }, ctx).error.code, -32602);
});

test("over stdio it says who it is, lists its tools as read-only and skips notifications", async (t) => {
  const { home, appHome } = homes(t), input = new PassThrough(), output = new PassThrough(), said = [];
  output.on("data", (d) => said.push(d.toString()));
  const done = runMcpServer({ env: { HOME: home, HERDR_APP_HOME: appHome }, input, output });
  for (const line of [{ id: 1, method: "initialize" }, { method: "notifications/initialized" }, { id: 2, method: "tools/list" }]) input.write(`${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`);
  input.end("not json\n");
  assert.equal(await done, 0);
  const [hello, list, bad, ...more] = said.join("").trim().split("\n").map((line) => JSON.parse(line));
  assert.match(hello.result.serverInfo.version, /^\d+\.\d+\.\d+$/);
  assert.ok(list.result.tools.length === TOOLS.length && list.result.tools.every((x) => x.annotations.readOnlyHint && x.inputSchema));
  assert.equal(bad.error.code, -32700);
  assert.deepEqual(more, []);
});

test("tools/call rejects non-object or unexpected arguments per additionalProperties: false", (t) => {
  const ctx = homes(t);
  const callArgs = (args) => handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "relevo_quotas", arguments: args } }, ctx);
  assert.ok(callArgs(undefined).result);
  assert.ok(callArgs(null).result);
  assert.ok(callArgs({}).result);
  for (const bad of [{ extra: 1 }, "bad", [], 42]) {
    assert.equal(callArgs(bad).error.code, -32602, `rejects ${JSON.stringify(bad)}`);
  }
});

test("SEP-2575 server/discover returns -32601 and does not disrupt initialize -> tools/list -> tools/call", async (t) => {
  const { home, appHome } = homes(t), input = new PassThrough(), output = new PassThrough(), said = [];
  output.on("data", (d) => said.push(d.toString()));
  const done = runMcpServer({ env: { PATH: process.env.PATH }, home, appHome, input, output });
  for (const line of [
    { id: 1, method: "server/discover" },
    { id: 2, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "janusly", version: "1.0.0" } } },
    { method: "notifications/initialized" },
    { id: 3, method: "tools/list" },
    { id: 4, method: "tools/call", params: { name: "relevo_quotas", arguments: {} } },
  ]) input.write(`${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`);
  input.end();
  assert.equal(await done, 0);
  const [discover, init, list, quotasRes] = said.join("").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(discover.error.code, -32601);
  assert.equal(init.result.protocolVersion, "2024-11-05");
  assert.equal(list.result.tools.length, TOOLS.length);
  assert.equal(JSON.parse(quotasRes.result.content[0].text).personal.five_hour.used_percentage, 42);
});

test("runMcpServer handles empty HOME and non-reserved RELEVO_HOME", async (t) => {
  const { home, appHome } = homes(t), input = new PassThrough(), output = new PassThrough(), said = [];
  output.on("data", (d) => said.push(d.toString()));
  const done = runMcpServer({ env: { HOME: "", RELEVO_HOME: home, HERDR_APP_HOME: appHome }, input, output });
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "relevo_quotas", arguments: {} } })}\n`);
  assert.equal(await done, 0);
  const [res] = said.join("").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(JSON.parse(res.result.content[0].text).personal.five_hour.used_percentage, 42);
});

test("relevo.mjs mcp accepts --root and --home under a stripped Janusly-style env without writing to stderr", async (t) => {
  const { home, appHome } = homes(t);
  const child = spawn(process.execPath, [RELEVO_CLI, "mcp", "--root", appHome, "--home", home], {
    cwd: tmpdir(),
    env: { PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });
  for (const [id, name] of [[1, "relevo_quotas"], [2, "relevo_runs"], [3, "relevo_land_trains"]]) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } })}\n`);
  }
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, err);
  assert.equal(err, "");
  const [q, r, tr] = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(JSON.parse(q.result.content[0].text).personal.five_hour.used_percentage, 42);
  assert.equal(JSON.parse(r.result.content[0].text)[0].run, "Rate limits");
  assert.equal(JSON.parse(tr.result.content[0].text)[0].repository, "acme/api");
});

test("relevo.mjs mcp rejects unknown or incomplete options with exit 2 on stderr and empty stdout", () => {
  for (const argv of [["mcp", "--bogus"], ["mcp", "--root"], ["mcp", "--home"]]) {
    const res = spawnSync(process.execPath, [RELEVO_CLI, ...argv], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    assert.equal(res.status, 2, argv.join(" "));
    assert.equal(res.stdout, "", "stdout stays empty so JSON-RPC is never corrupted");
    assert.ok(res.stderr.trim().length > 0, "error goes to stderr");
  }
  const out = [], err = [];
  assert.equal(main(["mcp", "--bogus"], { log: (s) => out.push(s), errorLog: (s) => err.push(s) }), 2);
  assert.deepEqual(out, []);
  assert.ok(err.length > 0);
});

test("relevo.mjs mcp with HOME='' does not read relative to cwd and resolves OS user home", async (t) => {
  const decoyCwd = mkdtempSync(join(tmpdir(), "relevo-mcp-empty-home-"));
  t.after(() => rmSync(decoyCwd, { recursive: true, force: true }));
  mkdirSync(join(decoyCwd, ".cache/herdr-relevo"), { recursive: true });
  writeFileSync(join(decoyCwd, ".cache/herdr-relevo/quota-decoy.json"), JSON.stringify({ updated: 1, rate_limits: { five_hour: { used_percentage: 99, resets_at: 2 } } }));
  mkdirSync(join(decoyCwd, ".config/herdr-app/relevo-workflow"), { recursive: true });
  writeFileSync(join(decoyCwd, ".config/herdr-app/relevo-goals.json"), JSON.stringify({ goals: [{ id: "g-decoy", title: "Decoy run", titled: true, criteria: "x" }] }));
  writeFileSync(join(decoyCwd, ".config/herdr-app/relevo-workflow/state.json"), JSON.stringify({ tasks: [{ id: "t-decoy", goalId: "g-decoy", title: "Decoy task", state: "running" }] }));

  const child = spawn(process.execPath, [RELEVO_CLI, "mcp"], {
    cwd: decoyCwd,
    env: { PATH: process.env.PATH, HOME: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });
  for (const [id, name] of [[1, "relevo_quotas"], [2, "relevo_runs"]]) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } })}\n`);
  }
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, err);
  assert.equal(err, "");
  const [q, r] = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal("decoy" in JSON.parse(q.result.content[0].text), false, "must not read quotas from cwd when HOME=''");
  assert.equal(JSON.parse(r.result.content[0].text).some((task) => task.run === "Decoy run"), false, "must not read runs from cwd when HOME=''");

  const resolved = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import os from "node:os"; import { defaultHome } from ${JSON.stringify(RELEVO_CLI)}; console.log(JSON.stringify({ home: defaultHome(), expected: os.userInfo().homedir }));`],
    { cwd: decoyCwd, env: { PATH: process.env.PATH, HOME: "" }, encoding: "utf8" },
  );
  assert.equal(resolved.status, 0, resolved.stderr);
  const { home, expected } = JSON.parse(resolved.stdout);
  assert.equal(home, expected);
  assert.ok(home.length > 0);
});

test("a home that can't be resolved is an error, never the current folder", (t) => {
  t.mock.method(os, "homedir", () => "");
  t.mock.method(os, "userInfo", () => { throw new Error("no passwd entry"); });
  assert.throws(defaultHome, /no passwd entry/);
});

const NO_HOME = `data:text/javascript,${encodeURIComponent('import os from "node:os"; os.homedir = os.userInfo = () => { throw new Error("no passwd entry"); };')}`;

test("folders given as flags work for a user whose home can't be looked up", (t) => {
  const { home, appHome } = homes(t);
  const run = (...argv) => spawnSync(process.execPath, ["--import", NO_HOME, RELEVO_CLI, ...argv], {
    env: { PATH: process.env.PATH, HOME: "" }, encoding: "utf8",
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "relevo_quotas" } })}\n`,
  });
  const served = run("mcp", "--root", appHome, "--home", home);
  assert.equal(served.status, 0, served.stderr);
  assert.match(served.stdout, /used_percentage/);
  const removed = run("uninstall", "--root", appHome);
  assert.match(removed.stdout, /No install record/, removed.stderr);
});

test("mcp refuses a folder flag that doesn't name a folder, rather than answer empty", (t) => {
  const { appHome } = homes(t);
  for (const argv of [["--root", "--home"], ["--home", "~/nowhere"], ["--root", join(appHome, "gone")], ["--home", join(appHome, "relevo-goals.json")]]) {
    const res = spawnSync(process.execPath, [RELEVO_CLI, "mcp", ...argv], { input: "", encoding: "utf8" });
    assert.equal(res.status, 2, argv.join(" "));
    assert.equal(res.stdout, "");
  }
});

test("the command runs from a checkout reached through a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-mcp-link-")), link = join(dir, "checkout");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(resolve(dirname(RELEVO_CLI), ".."), link);
  const res = spawnSync(process.execPath, [join(link, "scripts/relevo.mjs"), "help"], { encoding: "utf8" });
  assert.match(res.stdout, /^Usage: relevo\.mjs/, res.stderr);
});

function secretFixtures() {
  const s = (...parts) => parts.join("");
  const slackPath = ["services", "T00000000", "B00000000", "AbCdEfGhIjKlMnOpQrStUvWx"].join("/");
  const discordTail = ["webhooks", "123456789012345678", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("/");
  return {
    sk: ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz"].join("-"),
    ghp: ["ghp", "AbCdEfGhIj0123456789AbCdEfGhIj012345"].join("_"),
    ghpat: ["github", "pat", "11ABCDEFGH0123456789ab", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789a"].join("_"),
    xoxb: ["xoxb", "123456789012", "123456789012", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-"),
    akia: s("AK", "IA", "IOSFODNN7EXAMPLE"),
    bearer: ["Bearer", ["tok_header_01", "payload_part", "sig-part=="].join(".")].join(" "),
    op: s("op:/", "/vault-name/item-name/credential"),
    aiza: s("AI", "za", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"),
    npm36: ["npm", "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"].join("_"),
    glpat: ["glpat", "AbCdEfGhIjKlMnOpQrSt"].join("-"),
    glpatRoutable: ["glpat", "AbCdEfGhIjKlMnOpQrSt.01.123456789"].join("-"),
    hf34: ["hf", "aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567"].join("_"),
    skLive: ["sk", "live", "AbCdEfGhIjKlMnOpQrStUvWx"].join("_"),
    rkLive: ["rk", "live", "AbCdEfGhIjKlMnOpQrStUvWx"].join("_"),
    slackHttps: s("https:/", "/hooks.slack.com/", slackPath),
    slackHttp: s("http:/", "/hooks.slack-gov.com/", slackPath),
    slackBare: ["hooks.slack.com", slackPath].join("/"),
    discordHttps: s("https:/", "/discord.com/api/", discordTail),
    discordAppHttp: s("http:/", "/discordapp.com/api/", discordTail),
    discordCanaryV10: s("https:/", "/canary.discord.com/api/v10/", discordTail),
    discordBare: ["ptb.discord.com", "api", "v10", discordTail].join("/"),
  };
}

function writeRunAndTrain(appHome, opts) {
  const { goalTitle = "Goal", taskTitle = "Task", trainBase = "main", carTitle = "PR", carNote = "Note" } = opts;
  const worktree = "worktree" in opts ? opts.worktree : { branch: "run/clean" };
  writeFileSync(join(appHome, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", title: goalTitle, titled: true, criteria: "unrelated prompt" }] }));
  writeFileSync(join(appHome, "relevo-workflow/state.json"), JSON.stringify({ tasks: [{ id: "t1", goalId: "g1", title: taskTitle, criteria: "unrelated prompt", state: "running", ...(worktree === undefined ? {} : { worktree }) }] }));
  writeFileSync(join(appHome, "relevo-workflow/trains.json"), JSON.stringify({ a: { id: "a", repo: "acme/api", base: trainBase, status: "running", updatedAt: 1, cars: [{ number: 1, title: carTitle, url: "u", status: "queued", note: carNote }] } }));
}

test("redacts expanded secret formats across titles, notes, branches, and Land Train bases", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];
  const readTrain = () => JSON.parse(call("relevo_land_trains", ctx).result.content[0].text)[0];

  for (const [label, token] of Object.entries(fx)) {
    writeRunAndTrain(ctx.appHome, { goalTitle: `Use ${token}`, taskTitle: `Use ${token}`, carTitle: `Use ${token}`, carNote: `Use ${token}` });
    const run = readRuns(), train = readTrain();
    assert.equal(run.run, "Use [redacted]", `run title redacts ${label}`);
    assert.equal(run.task, "Use [redacted]", `task title redacts ${label}`);
    assert.equal(train.pull_requests[0].title, "Use [redacted]", `PR title redacts ${label}`);
    assert.equal(train.pull_requests[0].note, "Use [redacted]", `PR note redacts ${label}`);
  }

  for (const label of ["sk", "ghp", "ghpat", "xoxb", "akia", "aiza", "npm36", "glpat", "glpatRoutable", "hf34", "skLive", "rkLive", "slackBare", "discordBare"]) {
    const token = fx[label];
    writeRunAndTrain(ctx.appHome, { worktree: { branch: `feat/${token}` }, trainBase: `feat/${token}` });
    assert.equal(readRuns().branch, "feat/[redacted]", `branch redacts ${label}`);
    assert.equal(readTrain().base, "feat/[redacted]", `train base redacts ${label}`);
  }

  for (const label of ["ghp", "aiza", "npm36", "hf34", "skLive", "rkLive", "akia", "glpat"]) {
    const token = fx[label];
    writeRunAndTrain(ctx.appHome, { worktree: { branch: `feat/fix_${token}` }, trainBase: `feat/fix_${token}` });
    assert.equal(readRuns().branch, "feat/fix_[redacted]", `leading-_ branch redacts ${label}`);
    assert.equal(readTrain().base, "feat/fix_[redacted]", `leading-_ train base redacts ${label}`);
  }

  for (const label of ["akia", "skLive", "rkLive", "npm36", "hf34", "aiza"]) {
    const token = fx[label];
    writeRunAndTrain(ctx.appHome, { worktree: { branch: `feat/${token}_old` }, trainBase: `feat/${token}_old` });
    assert.equal(readRuns().branch, "feat/[redacted]_old", `trailing-_ branch redacts ${label}`);
    assert.equal(readTrain().base, "feat/[redacted]_old", `trailing-_ train base redacts ${label}`);
  }

  for (const [input, want] of [
    [`Rotate ${fx.glpat}.`, "Rotate [redacted]."],
    [`Rotate ${fx.glpatRoutable}.`, "Rotate [redacted]."],
    [`key_${fx.aiza}`, "key_[redacted]"],
    [`${fx.akia}_old`, "[redacted]_old"],
    [`use_${fx.npm36}_old`, "use_[redacted]_old"],
    [`use_${fx.hf34}_old`, "use_[redacted]_old"],
  ]) {
    writeRunAndTrain(ctx.appHome, { taskTitle: input });
    assert.equal(readRuns().task, want);
  }
});

test("redacts runSlug-derived and standalone slugified secrets in branches and train bases", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];
  const readTrain = () => JSON.parse(call("relevo_land_trains", ctx).result.content[0].text)[0];
  const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  for (const label of ["ghp", "ghpat", "aiza", "akia", "npm36", "hf34", "rkLive", "bearer", "op", "slackHttps", "discordHttps"]) {
    const taskTitle = `Fix ${fx[label]}`;
    const branch = formatRunBranch("run/{slug}", runSlug(taskTitle));
    writeRunAndTrain(ctx.appHome, { taskTitle, worktree: { branch } });
    assert.match(readRuns().branch, /^run\/\[redacted\](?:-[0-9a-f]{6})?$/, `runSlug branch redacts ${label}`);
  }

  const customTitle = `Fix ${fx.aiza}`;
  writeRunAndTrain(ctx.appHome, { taskTitle: customTitle, worktree: { branch: formatRunBranch("feat/{slug}", runSlug(customTitle)) } });
  assert.match(readRuns().branch, /^feat\/\[redacted\](?:-[0-9a-f]{6})?$/, "custom branch pattern redacts runSlug");

  for (const taskTitle of [`${fx.op} ${fx.ghp}`, `op://a/b ${fx.aiza}`, `Bearer tok123 ${fx.aiza}`]) {
    const branch = formatRunBranch("run/{slug}", runSlug(taskTitle));
    writeRunAndTrain(ctx.appHome, { taskTitle, worktree: { branch } });
    assert.match(readRuns().branch, /^run\/\[redacted\](?:-[0-9a-f]{6})?$/, `multi-secret runSlug redacts ${taskTitle.slice(0, 12)}`);
  }

  const crossGoal = "Fix auth op://a/b";
  const crossTask = `Fix auth op://a/b ${fx.ghp}`;
  writeRunAndTrain(ctx.appHome, { goalTitle: crossGoal, taskTitle: crossTask, worktree: { branch: formatRunBranch("run/{slug}", runSlug(crossTask)) } });
  assert.match(readRuns().branch, /^run\/\[redacted\]-[0-9a-f]{6}$/, "cross-source prefix truncation redacts completely");

  for (const [label, branch, want] of [
    ["ghp", `run/fix-${slugify(fx.ghp)}-a1b2c3`, "run/fix-[redacted]-a1b2c3"],
    ["ghpat truncated", formatRunBranch("run/{slug}", runSlug(fx.ghpat)), /^run\/\[redacted\]-[0-9a-f]{6}$/],
    ["ghpat full", `feat/${slugify(fx.ghpat)}`, "feat/[redacted]"],
    ["ghpat trailing _", `feat/${slugify(fx.ghpat)}_old`, "feat/[redacted]_old"],
    ["sk-live", `run/fix-${slugify(fx.skLive)}-a1b2c3`, "run/fix-[redacted]"],
    ["rk-live", `run/fix-${slugify(fx.rkLive)}-a1b2c3`, "run/fix-[redacted]-a1b2c3"],
    ["npm", `run/fix-${slugify(fx.npm36)}-a1b2c3`, "run/fix-[redacted]-a1b2c3"],
    ["hf", `run/fix-${slugify(fx.hf34)}-a1b2c3`, "run/fix-[redacted]-a1b2c3"],
    ["aiza", `run/use-${slugify(fx.aiza).slice(0, 20)}-a1b2c3`, "run/use-[redacted]"],
    ["akia", `run/fix-${slugify(fx.akia)}-a1b2c3`, "run/fix-[redacted]-a1b2c3"],
    ["akia trailing _", `feat/${slugify(fx.akia)}_old`, "feat/[redacted]_old"],
    ["slack webhook", `feat/${slugify(fx.slackBare)}`, "feat/[redacted]"],
    ["discord webhook", `feat/${slugify(fx.discordBare)}`, "feat/[redacted]"],
  ]) {
    writeRunAndTrain(ctx.appHome, { goalTitle: "Clean goal", taskTitle: "Clean task", worktree: { branch }, trainBase: branch });
    if (want instanceof RegExp) {
      assert.match(readRuns().branch, want, `standalone branch redacts ${label}`);
      assert.match(readTrain().base, want, `standalone train base redacts ${label}`);
    } else {
      assert.equal(readRuns().branch, want, `standalone branch redacts ${label}`);
      assert.equal(readTrain().base, want, `standalone train base redacts ${label}`);
    }
  }
});

test("preserves null, empty, and clean branch and train base values", (t) => {
  const ctx = homes(t);
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];
  const readTrain = () => JSON.parse(call("relevo_land_trains", ctx).result.content[0].text)[0];

  for (const worktree of [undefined, { branch: null }, { branch: "" }]) {
    writeRunAndTrain(ctx.appHome, { worktree });
    assert.equal(readRuns().branch, null);
  }
  writeRunAndTrain(ctx.appHome, { trainBase: null });
  assert.equal(readTrain().base, null);
  writeRunAndTrain(ctx.appHome, { trainBase: "main" });
  assert.equal(readTrain().base, "main");
});

test("preserves placeholders, snake_case identifiers, and clean prose branches while pinning fail-safe over-redaction", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];

  const benignTexts = [
    "AIzaSySHORT", "npm_12345", "hf_12345", "glpat-short", "sk_live_short",
    ["https:/", "/hooks.slack.com/services/T00/B00/XXX"].join(""),
    ["https:/", "/discord.com/api/webhooks/123/short"].join(""),
    "npm_config_registry_url", "npm_package_description", "npm_dependencyresolution_v2",
    "hf_hub_download_cache_dir", "hf_transformersmodel_cache",
    ["pk", "live", "AbCdEfGhIjKlMnOpQrStUvWx"].join("_"),
    ["sk", "test", "AbCdEfGhIjKlMnOpQrStUvWx"].join("_"),
  ];
  for (const text of benignTexts) {
    writeRunAndTrain(ctx.appHome, { taskTitle: text });
    assert.equal(readRuns().task, text, `keeps benign text: ${text}`);
  }

  for (const branch of ["run/fix-github-pat-rotation-settings-a1b2c3", "run/update-github-pat-validation-a1b2c3", "run/limits"]) {
    writeRunAndTrain(ctx.appHome, { worktree: { branch } });
    assert.equal(readRuns().branch, branch, `keeps clean branch: ${branch}`);
  }

  writeRunAndTrain(ctx.appHome, { taskTitle: "Use op://x", worktree: { branch: "run/stop-xml-a1b2c3" } });
  assert.equal(readRuns().branch, "run/stop-xml-a1b2c3", "short secret slug respects word boundaries");

  const lateSecretTitle = `Fix rate limiting and retry policy for worker queues ${fx.ghp}`;
  const lateSecretBranch = formatRunBranch("run/{slug}", runSlug(lateSecretTitle));
  writeRunAndTrain(ctx.appHome, { taskTitle: lateSecretTitle, worktree: { branch: lateSecretBranch } });
  assert.equal(readRuns().branch, lateSecretBranch, "keeps branch when secret sits past 32-char runSlug window");

  writeRunAndTrain(ctx.appHome, { worktree: { branch: "run/add-sk-locale-for-settings-a1b2c3" } });
  assert.equal(readRuns().branch, "run/add-[redacted]", "pins accepted fail-safe over-redaction");
});

test("span-union branch redaction does not leak secret tails at 32-char delimiter cutoffs", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];
  const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  for (const [label, taskTitle, branch] of [
    ["ghp_", `Fix auth token rotation for1 ${fx.ghp}`, `feat/fix-auth-token-rotation-for1-${fx.ghp}`],
    ["npm_", `Fix auth token rotation for1 ${fx.npm36}`, `feat/fix-auth-token-rotation-for1-${fx.npm36}`],
    ["AIza with _", `Fix ${fx.aiza}`, `feat/fix-${fx.aiza}`],
    ["routable glpat-", `Fix a ${fx.glpatRoutable}`, `feat/fix-a-${fx.glpatRoutable}`],
    ["xoxb-", `Fix token auth ${fx.xoxb}`, `feat/fix-token-auth-${fx.xoxb}`],
    ["Bearer slugified", `Fix auth token rotation f ${fx.bearer}`, `feat/fix-auth-token-rotation-f-${slugify(fx.bearer)}`],
    ["Bearer verbatim", `Fix auth token rotation f ${fx.bearer}`, `feat/fix-auth-token-rotation-f-${fx.bearer}`],
  ]) {
    writeRunAndTrain(ctx.appHome, { taskTitle, worktree: { branch } });
    assert.equal(readRuns().branch, "feat/[redacted]", `32-char delimiter cutoff leaks no tail for ${label}`);
  }
});

test("redacts slugified secret branch names in Land Train notes", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readTrain = () => JSON.parse(call("relevo_land_trains", ctx).result.content[0].text)[0];
  const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  for (const [label, note, want] of [
    ["conflicts with ghp branch", `Conflicts with run/fix-${slugify(fx.ghp)}-a1b2c3`, "Conflicts with run/fix-[redacted]-a1b2c3"],
    ["keeps moving npm branch", `run/fix-${slugify(fx.npm36)}-a1b2c3 keeps moving`, "run/fix-[redacted]-a1b2c3 keeps moving"],
    ["now targets ghpat branch", `Now targets feat/${slugify(fx.ghpat)}`, "Now targets feat/[redacted]"],
  ]) {
    writeRunAndTrain(ctx.appHome, { carNote: note });
    assert.equal(readTrain().pull_requests[0].note, want, `train note redacts ${label}`);
  }

  const opTitle = `Fix ${fx.op}`;
  const opBranch = formatRunBranch("run/{slug}", runSlug(opTitle));
  writeRunAndTrain(ctx.appHome, { carTitle: opTitle, carNote: `Conflicts with ${opBranch}` });
  assert.match(readTrain().pull_requests[0].note, /^Conflicts with run\/\[redacted\]-[0-9a-f]{6}$/, "train note redacts title-derived op:// branch");
});

test("redacts mixed-case RFC 3986 Slack and Discord webhook URLs, underscored aiza, and 7-15 char ghpat tails", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];
  const readTrain = () => JSON.parse(call("relevo_land_trains", ctx).result.content[0].text)[0];
  const s = (...parts) => parts.join("");
  const slackPath = ["services", "T00000000", "B00000000", "AbCdEfGhIjKlMnOpQrStUvWx"].join("/");
  const discordTail = ["webhooks", "123456789012345678", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("/");

  const mixedWebhooks = [
    ["Slack HTTPS mixed", s("HTTPS:/", "/Hooks.Slack.com/", slackPath), false],
    ["Slack Gov HTTP mixed", s("HtTp:/", "/Hooks.Slack-Gov.COM/", slackPath), false],
    ["Slack bare mixed", ["Hooks.Slack.com", slackPath].join("/"), true],
    ["Discord Canary mixed", s("HTTPS:/", "/Canary.Discord.com/api/v10/", discordTail), false],
    ["DiscordApp mixed", s("https:/", "/DiscordApp.COM/api/", discordTail), false],
    ["Discord PTB bare mixed", ["PTB.Discord.com", "api", "v10", discordTail].join("/"), true],
  ];
  for (const [label, url, refValid] of mixedWebhooks) {
    writeRunAndTrain(ctx.appHome, {
      goalTitle: `Use ${url}`, taskTitle: `Use ${url}`, carTitle: `Use ${url}`, carNote: `Use ${url}`,
      ...(refValid ? { worktree: { branch: `feat/${url}` }, trainBase: `feat/${url}` } : {}),
    });
    const run = readRuns(), train = readTrain();
    assert.equal(run.run, "Use [redacted]", `run title redacts ${label}`);
    assert.equal(run.task, "Use [redacted]", `task title redacts ${label}`);
    assert.equal(train.pull_requests[0].title, "Use [redacted]", `PR title redacts ${label}`);
    assert.equal(train.pull_requests[0].note, "Use [redacted]", `PR note redacts ${label}`);
    if (refValid) {
      assert.equal(run.branch, "feat/[redacted]", `branch redacts ${label}`);
      assert.equal(train.base, "feat/[redacted]", `train base redacts ${label}`);
    }
  }

  for (const [label, branch, want] of [
    ["lowercased aiza with _", `feat/${fx.aiza.toLowerCase()}`, "feat/[redacted]"],
    ["lowercased aiza with _ and _old", `feat/${fx.aiza.toLowerCase()}_old`, "feat/[redacted]_old"],
    ["truncated aiza with _", `feat/${s("AI", "za", "Sy123456_7890123456789012345678901")}`, "feat/[redacted]"],
    ["ghpat 12-char 2nd segment", `feat/${["github", "pat", "11abcdefgh0123456789ab", "0123456789ab"].join("-")}`, "feat/[redacted]"],
    ["ghpat 7-char 2nd segment", `feat/${["github", "pat", "11abcdefgh0123456789ab", "0123456"].join("-")}`, "feat/[redacted]"],
  ]) {
    writeRunAndTrain(ctx.appHome, { worktree: { branch }, trainBase: branch });
    assert.equal(readRuns().branch, want, `branch redacts ${label}`);
    assert.equal(readTrain().base, want, `train base redacts ${label}`);
  }
});

test("handles 40K-char tokens without crashing and scales linearly on 8,000 tokens", (t) => {
  const ctx = homes(t);
  const op40k = ["op:/", "/", "a".repeat(40000)].join("");

  writeRunAndTrain(ctx.appHome, { taskTitle: op40k, worktree: { branch: "run/clean" } });
  const res1 = call("relevo_runs", ctx);
  assert.ok(res1.result, "40K op:// token does not trigger -32603");
  const [run1] = JSON.parse(res1.result.content[0].text);
  assert.equal(run1.task, "[redacted]");
  assert.equal(run1.branch, "run/clean");

  writeRunAndTrain(ctx.appHome, { taskTitle: op40k, worktree: { branch: `feat/op-${"a".repeat(40000)}` } });
  const [run2] = JSON.parse(call("relevo_runs", ctx).result.content[0].text);
  assert.equal(run2.branch, "feat/[redacted]");

  const tokens8k = Array.from({ length: 8000 }, (_, i) => ["op:/", `/t${i}`].join("")).join(" ");
  const branch8k = Array.from({ length: 8000 }, (_, i) => `op-t${i}`).join("-");
  writeRunAndTrain(ctx.appHome, { taskTitle: tokens8k, worktree: { branch: branch8k } });
  const t0 = performance.now();
  const [run3] = JSON.parse(call("relevo_runs", ctx).result.content[0].text);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1000, `8,000-token redaction stayed fast (${elapsed.toFixed(1)} ms)`);
  assert.ok(run3.branch.startsWith("[redacted]-[redacted]") && !run3.branch.includes("op-t"));
});

test("preserves UTF-16 span offsets when branch or note contains U+0130 (İ)", (t) => {
  const ctx = homes(t), fx = secretFixtures();
  const readRuns = () => JSON.parse(call("relevo_runs", ctx).result.content[0].text)[0];
  const readTrain = () => JSON.parse(call("relevo_land_trains", ctx).result.content[0].text)[0];
  const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const secretTitle = `Fix ${fx.op}`;
  const slugPart = slugify(fx.op);

  writeRunAndTrain(ctx.appHome, {
    taskTitle: secretTitle,
    worktree: { branch: `feat/\u0130stanbul-${slugPart}` },
    carTitle: secretTitle,
    carNote: `Conflicts with feat/\u0130stanbul-${slugPart}`,
  });
  assert.equal(readRuns().branch, "feat/\u0130stanbul-[redacted]");
  assert.equal(readTrain().pull_requests[0].note, "Conflicts with feat/\u0130stanbul-[redacted]");
});
