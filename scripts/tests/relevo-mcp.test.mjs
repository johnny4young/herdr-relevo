// The MCP server answers from Relevo's real files, with the fields it names and nothing else of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

// Put together here, so no scanner reads the file as holding a token.
const BODY = "AbCdEfGhIj0123456789AbCdEfGhIj012345", HOOK = "AbCdEfGhIjKlMnOpQrStUvWx";
const TOKENS = {
  github: "ghp_" + BODY, "github fine-grained": "github_pat_" + "11ABCDEFGH0123456789ab_" + BODY, gitlab: "glpat-" + BODY.slice(0, 20), "gitlab routable": "glpat-" + BODY.slice(0, 27) + ".01.120abcdef",
  google: "AIza" + "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe", npm: "npm_" + BODY, "hugging face": "hf_" + BODY.slice(0, 34), "stripe secret": "sk_live_" + HOOK, "stripe restricted": "rk_live_" + HOOK, aws: "AKIA" + "IOSFODNN7EXAMPLE",
  "slack trigger": "hooks.slack.com/" + "triggers/T00000000/1234567890123/" + HOOK, "slack workflow": "hooks.slack.com/" + "workflows/T00000000/A00000000/123456789/" + HOOK,
  "slack webhook": "hooks.slack.com/" + "services/T00000000/B00000000/" + HOOK, "discord webhook": "canary.discord.com/" + "api/v10/webhooks/123456789012345678/" + BODY,
};
// The run and the Land Train the server answers with.
function answer({ appHome, ...ctx }, { goal = "Goal", earlier = "Earlier", task = "Task", branch = "run/clean", base = "main", car = "PR", note = "Note" }) {
  writeFileSync(join(appHome, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", title: goal, titled: true, criteria: "a prompt" }, { id: "g0", title: earlier, titled: true, criteria: "a prompt" }] }));
  writeFileSync(join(appHome, "relevo-workflow/state.json"), JSON.stringify({ tasks: [{ id: "t1", goalId: "g1", title: task, criteria: "a prompt", state: "running", worktree: { branch } }] }));
  writeFileSync(join(appHome, "relevo-workflow/trains.json"), JSON.stringify({ a: { id: "a", repo: "acme/api", base, status: "running", updatedAt: 1, cars: [{ number: 1, title: car, url: "u", status: "queued", note }] } }));
  const [run] = JSON.parse(call("relevo_runs", { appHome, ...ctx }).result.content[0].text), [train] = JSON.parse(call("relevo_land_trains", { appHome, ...ctx }).result.content[0].text);
  return { goal: run.run, task: run.task, branch: run.branch, base: train.base, car: train.pull_requests[0].title, note: train.pull_requests[0].note };
}

test("a token is redacted in titles, notes, branches and Land Train bases", (t) => {
  const ctx = homes(t);
  for (const [kind, token] of Object.entries(TOKENS)) {
    const text = "Use " + token, shown = "Use [redacted]", name = "feat/fix_" + token;
    assert.deepEqual(answer(ctx, { goal: text, task: text, car: text, note: text, branch: name, base: name }),
      { goal: shown, task: shown, car: shown, note: shown, branch: "feat/fix_[redacted]", base: "feat/fix_[redacted]" }, kind);
  }
  assert.equal(answer(ctx, { task: "Use " + "sk-ant-" + "Ab_cd-Efgh_ijkl-mn" }).task, "Use [redacted]", "a key broken up by dashes");
  for (const kind of ["slack webhook", "discord webhook"]) assert.equal(answer(ctx, { task: "Use HTTPS://" + TOKENS[kind].replace(/^[^/]+/, (host) => host.toUpperCase()) }).task, "Use [redacted]", kind);
});

test("a branch named after a title with a token in it is redacted, even where the title was cut short", (t) => {
  const ctx = homes(t), named = (title, pattern) => formatRunBranch(pattern, runSlug(title));
  for (const secret of [...Object.values(TOKENS), "op:/" + "/vault/item", "Bearer " + "abc.def"]) {
    const title = "Rotate the key " + secret;
    assert.equal(answer(ctx, { task: title, branch: named(title) }).branch, "[redacted]", title);
    assert.equal(answer(ctx, { goal: title, branch: named(title, "me/{slug}") }).branch, "[redacted]", title);
    assert.equal(answer(ctx, { earlier: title, branch: named(title) }).branch, "[redacted]", "adopted from " + title);
  }
});

test("a token in lowercase and dashes is redacted in a branch no title explains, and in a note or title that names it", (t) => {
  const ctx = homes(t);
  for (const kind of ["github", "github fine-grained", "google", "npm", "hugging face", "stripe secret", "stripe restricted", "aws"]) {
    const branch = formatRunBranch("", runSlug("Fix " + TOKENS[kind])), shown = answer(ctx, { branch, base: branch, note: "Conflicts with " + branch, car: "Merge " + branch });
    assert.deepEqual([shown.branch, shown.base, shown.note, shown.car], ["[redacted]", "[redacted]", "Conflicts with [redacted]", "Merge [redacted]"], kind);
  }
});

test("placeholders, identifiers and plain branches are shown as they are", (t) => {
  const ctx = homes(t);
  for (const task of ["AIzaSySHORT", "npm_config_registry_url", "hf_hub_download_cache_dir", "glpat-short", "pk_live_" + HOOK, "https://hooks.slack.com/services/T00/B00/XXX"]) assert.equal(answer(ctx, { task }).task, task);
  for (const branch of ["run/fix-github-pat-rotation-settings-a1b2c3", "run/npm-audit-in-ci-a1b2c3", "run/sk-learn-upgrade-pipeline-a1b2c3", "feat/sk-SK-locale-translations", "feat/task-list"]) {
    const shown = answer(ctx, { branch, base: branch, note: "Conflicts with " + branch });
    assert.deepEqual([shown.branch, shown.base, shown.note], [branch, branch, "Conflicts with " + branch]);
  }
  assert.equal(answer(ctx, { branch: null }).branch, null);
});
