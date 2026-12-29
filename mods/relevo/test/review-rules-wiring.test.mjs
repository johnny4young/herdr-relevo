// With REVIEW_RULES_SOURCE set, each review gets the rules and the note on what is missing, and Settings the error.
import "./fake/register.mjs";
import { registerHooks } from "node:module";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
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

test("a second opinion from a subfolder snapshots the repository and says where the agent works", async () => {
  // What git says of the folder, then the top Reviews already had, for when git says nothing.
  for (const [said, known] of [["/work/app\npackages/api/\n", null], ["", "/work/app"]]) {
    answer("/work/opinion");
    const cli = fake.exec;
    fake.exec = (cmd, args, options) => (args.includes("--show-prefix") ? { code: 0, stdout: said } : cli(cmd, args, options));
    await askSecondOpinion({ address: "t1", name: "t1" }, "/work/app/packages/api", fakeCx(), known);
    for (const action of ["prepare-snapshot-review", "load-review-rules"]) assert.equal(sent.find((p) => p.action === action).root, "/work/app");
    assert.match(sent.find((p) => p.action === "create").task.criteria, /in app \(started in packages\/api\)/);
  }
});

test("every reviewer of a deep review carries the rules and the note", async () => {
  answer("/work/review");
  await startDeepReview({ repo: "acme/app", number: 7, url: "https://github.com/acme/app/pull/7", title: "Fix", headRefOid: "b".repeat(40), headRefName: "fix", baseRefName: "main" }, "/work/app", fakeCx());
  assert.ok(created().length > 0);
  for (const one of created()) assert.deepEqual(one, [RULES, NOTE]);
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
