// With REVIEW_RULES_SOURCE set, each review gets the rules and the note on what is missing, and Settings the error.
import "./fake/register.mjs";
import { registerHooks } from "node:module";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, flush } from "./fake/ui.mjs";

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    return url.endsWith("/relevo/config.js") ? { ...loaded, source: `${loaded.source}\nexport const REVIEW_RULES_SOURCE = "acme/memory:rules.json";\n` } : loaded;
  },
});
const { askSecondOpinion } = await import("../second-opinion.js");
const { startDeepReview } = await import("../deep-review.js");
const { Settings } = await import("../settings.js");

beforeEach(resetFake);

const RULES = [{ id: "r1", title: "Rule 1", text: "Check it." }];
const sent = [];
// The agent opens in the folder its review was prepared in, as t9.
function answer(tree) {
  sent.length = 0;
  fake.agents = [{ address: "t9", status: "idle", get tab_name() { return fake.runs.findLast(([name]) => name === "space.new")?.[1].tab ?? ""; } }];
  fake.terminals = [{ address: "t9", cwd: tree, labels: {} }];
  fake.exec = (_cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? "")) return { code: 0, stdout: "" };
    const payload = JSON.parse(args.at(-1));
    sent.push(payload);
    const result = payload.action === "load-review-rules" ? { rules: RULES, omitted: { scope: 2 }, error: "offline" }
      : payload.action === "create" ? { taskId: "task-1" } : { path: tree, base: "a".repeat(40), source: "/work/app" };
    return { code: 0, stdout: JSON.stringify({ result }) };
  };
}
const created = () => sent.filter((p) => p.action === "create").map((p) => [p.task.reviewRules, p.task.reviewRulesNote]);
const NOTE = "offline · left out 2 for another or an unknown scope";

test("a second opinion carries the rules and the note", async () => {
  answer("/work/opinion");
  await askSecondOpinion({ address: "t1", name: "t1" }, "/work/app", fakeCx());
  assert.deepEqual(created(), [[RULES, NOTE]]);
});

test("a second opinion from a subfolder reviews the repository only when the folder is part of it", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "relevo-opinion-")));
  t.after(() => { rmSync(base, { recursive: true, force: true }); delete fake.home; });
  const app = join(base, "app"), mine = join(base, "me"), link = join(base, "link");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd });
  for (const folder of [join(app, "packages/api"), join(app, "build"), join(mine, "notes")]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.js"), "");
  }
  mkdirSync(join(app, "scratch"));
  writeFileSync(join(app, ".gitignore"), "build/\n");
  for (const repo of [app, mine]) {
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    if (repo === app) git(repo, "add", "-f", "build/a.js");
    git(repo, "commit", "-qm", "i");
  }
  symlinkSync(join(app, "packages/api"), link);
  fake.home = mine;
  // The agent's folder, what gets snapshotted, and the folder the reviewer is told about.
  for (const [folder, root, told] of [
    [join(app, "packages/api"), app, "app (started in packages/api)"],
    [link, app, "app (started in packages/api)"],
    [join(app, "build"), join(app, "build"), "build"], // ignored
    [join(app, "scratch"), join(app, "scratch"), "scratch"], // nothing committed
    [join(mine, "notes"), join(mine, "notes"), "notes"], // the home folder's repository
  ]) {
    answer("/work/opinion");
    const cli = fake.exec;
    fake.exec = (cmd, args, options) => {
      if (cmd !== "git") return cli(cmd, args, options);
      const r = spawnSync(cmd, args, { cwd: options.cwd, encoding: "utf8" });
      return { code: r.status, stdout: r.stdout };
    };
    await askSecondOpinion({ address: "t1", name: "t1" }, folder, fakeCx());
    for (const action of ["prepare-snapshot-review", "load-review-rules"]) assert.equal(sent.find((p) => p.action === action).root, root, folder);
    assert.ok(sent.find((p) => p.action === "create").task.criteria.includes(`work of t1 in ${told}:`), folder);
  }
});

test("every reviewer of a deep review carries the rules and the note", async () => {
  answer("/work/review");
  await startDeepReview({ repo: "acme/app", number: 7, url: "https://github.com/acme/app/pull/7", title: "Fix", headRefOid: "b".repeat(40), headRefName: "fix", baseRefName: "main", isCrossRepository: false }, "/work/app", fakeCx());
  assert.ok(created().length > 0);
  for (const one of created()) assert.deepEqual(one, [RULES, NOTE]);
  assert.equal(sent.find((p) => p.action === "create").task.pr.isCrossRepository, false, "its checks can use the repository's secrets");
  const { repo, root } = sent.find((p) => p.action === "load-review-rules");
  assert.deepEqual([repo, root], ["acme/app", "/work/app"]);
});

test("Settings shows why the rules could not be read", async () => {
  answer("/work/app");
  const settings = new Settings();
  settings.init({}, fakeCx());
  for (let i = 0; i < 5; i++) await flush();
  assert.match(text(find(settings.render(), "settings-health-review-rules")), /offline/);
  settings.close();
});
