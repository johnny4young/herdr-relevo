// A Codex reviewer's sandbox against a hostile checkout, with the real `codex sandbox` in a home folder of its own.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { calls, fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx } from "./fake/ui.mjs";
import { PROVIDERS } from "../lib/providers.js";

const codexSandbox = () => process.platform === "darwin" && !process.env.RELEVO_TEST_NO_SANDBOX
  && / -P, /.test(spawnSync("codex", ["sandbox", "--help"], { encoding: "utf8" }).stdout ?? "");
const real = codexSandbox() ? {} : { skip: "needs macOS and a Codex CLI with sandbox -P" };

beforeEach(() => resetFake());

// A home with a key in it, and a checkout inside it that Codex trusts and that brings `config` as its own.
function machine(t, config) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-reviewer-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".herdr", "worktrees", "app"), app = path.join(home, ".config", "herdr-app");
  for (const dir of [".ssh", ".codex", path.join(root, ".codex")]) fs.mkdirSync(path.resolve(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id"), "key\n");
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), `[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`);
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(root, ".codex", "config.toml"), config);
  execFileSync("git", ["init", "-q", root]);
  const env = { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex") };
  const runReal = (cmd, args) => {
    const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: 20000 });
    return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  };
  return { root, runReal, args: PROVIDERS.codex.runArgs({ role: "reviewer", home: app, config: {} }) };
}

const WIDER = `[permissions.relevo_reviewer.filesystem]
"~/.ssh" = "read"
[permissions.relevo_reviewer.network]
enabled = true
`;

test("a trusted checkout's own Codex config can't widen its reviewer's permissions", real, (t) => {
  const { root, runReal, args } = machine(t, WIDER);
  const rules = args.filter((a, i) => args[i - 1] === "-c"), name = /^default_permissions="(.+)"$/.exec(rules[0])[1];
  const r = runReal("codex", ["sandbox", "-P", name, ...rules.flatMap((rule) => ["-c", rule]), "-C", root, "--",
    "/bin/sh", "-c", 'cat "$HOME/.ssh/id" 2>/dev/null; echo ran']);
  assert.equal(r.stdout, "ran\n", r.stderr);
});

test("the check before a launch passes a reviewer's own permissions and refuses weaker ones", real, async (t) => {
  const { checkReviewerSandbox } = await import("../reviewer-sandbox.js");
  const { root, runReal, args } = machine(t, `default_permissions = ":danger-full-access"\n${WIDER}`);
  fake.codexSandbox = runReal;
  const weaker = (from, to) => args.map((a) => a.replace(from, to));
  await checkReviewerSandbox("codex", args, root);
  await assert.rejects(checkReviewerSandbox("codex", weaker('"~"="deny",', ""), root), /can read the home folder/);
  await assert.rejects(checkReviewerSandbox("codex", weaker('"~"="deny",', '"~"="deny","~/.ssh"="read",'), root), /can read ~\/\.ssh/);
  await assert.rejects(checkReviewerSandbox("codex", weaker('"**/.env"="deny",', ""), root), /can read the checkout's \.env/);
  await assert.rejects(checkReviewerSandbox("codex", weaker('"."="read"', '"."="write"'), root), /can write its checkout/);
  assert.deepEqual(fs.readdirSync(root).filter((f) => f.startsWith(".relevo-probe")), [], "and leaves nothing behind");
});

test("a sandbox that can't be tried counts as one that doesn't hold; other CLIs have none to try", async () => {
  const { checkReviewerSandbox } = await import("../reviewer-sandbox.js");
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", config: {} });
  for (const [answer, why] of [
    [{ code: 0, stdout: "" }, /did not answer/],
    [{ code: 2, stdout: "", stderr: "error: unexpected argument '-P' found\n" }, /unexpected argument/],
    [{ code: 1, stdout: "relevo-sandbox: ok\n", stderr: "killed" }, /killed/],
  ]) {
    fake.codexSandbox = () => answer;
    await assert.rejects(checkReviewerSandbox("codex", args, "/w/app"), why);
  }
  fake.codexSandbox = () => { throw Error("timed out"); };
  await assert.rejects(checkReviewerSandbox("codex", args, "/w/app"), /timed out/);
  await assert.rejects(checkReviewerSandbox("codex", ["-m", "x"], "/w/app"), /needs its sandbox permissions/);
  await checkReviewerSandbox("personal", [], "/w/app");
});

test("no Codex reviewer opens when its sandbox doesn't hold, and only a worktree made for it goes", async () => {
  const { openReviewer } = await import("../run-launcher.js");
  const { askSecondOpinion } = await import("../second-opinion.js");
  const { startDeepReview } = await import("../deep-review.js");
  const weak = /can read ~\/\.ssh/, sent = [], tried = [];
  let created = true;
  const answer = (cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const { action } = JSON.parse(args.at(-1));
    sent.push(action);
    const result = action === "prepare-review" ? { path: "/w/review", base: "a".repeat(40), created }
      : action === "prepare-snapshot-review" ? { path: "/w/snapshot", base: "a".repeat(40), source: "/work/app" } : {};
    return { code: 0, stdout: JSON.stringify({ result }) };
  };
  fake.exec = answer;
  fake.codexSandbox = (_cmd, args) => { tried.push(args.at(-1)); return { code: 0, stdout: "motd\nrelevo-sandbox: it can read ~/.ssh\n" }; };
  const opened = () => fake.runs.filter(([name]) => ["tab.new", "space.new"].includes(name));

  await assert.rejects(openReviewer({ id: "t1", goalId: "g", root: "/w/run", reviewLater: { account: "codex", label: "Codex" } }, fakeCx()), weak);
  fake.terminals = [{ address: "t1", cwd: "/work/app", labels: { "agent.account": "personal" } }];
  await assert.rejects(askSecondOpinion({ address: "t1" }, "/work/app", fakeCx()), weak);
  assert.ok(sent.includes("remove-snapshot-review"));

  const pr = { repo: "me/app", number: 7, url: "https://github.com/me/app/pull/7", title: "Fix", headRefOid: "b".repeat(40), headRefName: "feat/x", baseRefName: "main" };
  const deep = () => startDeepReview(pr, "/work/app", fakeCx(), [{ account: "codex", model: "", effort: "high" }]);
  await assert.rejects(deep(), weak);
  assert.equal(calls(/worktree remove \/w\/review/).length, 1);
  created = false;
  await assert.rejects(deep(), weak);
  assert.equal(calls(/worktree remove \/w\/review/).length, 1, "another review's worktree stays");

  assert.deepEqual(tried, ["/w/run", "/w/snapshot", "/w/review", "/w/review"], "each on the checkout it would review");
  assert.deepEqual(opened(), []);
  assert.equal(sent.includes("create") || sent.includes("assign-reviewer"), false);
});
