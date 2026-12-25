// A PR's row: its title, whether an agent is already on it, and the action its reason asks for.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";

const { Inbox } = await import("../inbox.js");
const { agentOnPR } = await import("../lib/github.js");

const URL = "https://github.com/me/app/pull/12", ROW = `pr-${URL}`;
const node = (more = {}, state = "SUCCESS") => {
  const now = new Date().toISOString();
  return {
    url: URL, number: 12, title: "Round invoices per line", isDraft: false, createdAt: "2026-11-01T00:00:00Z", updatedAt: now, reviewDecision: null, headRefOid: "abc",
    headRefName: "fix/round", baseRefName: "main", isCrossRepository: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    repository: { nameWithOwner: "me/app", squashMergeAllowed: true, autoMergeAllowed: true }, commits: { nodes: [{ commit: { committedDate: now, statusCheckRollup: { state } } }] },
    reviews: { nodes: [] }, reviewThreads: { nodes: [] }, ...more,
  };
};

// `agents`: [status, branch] of each agent, in the PR's repo.
async function open(pr, agents = []) {
  fake.agents = agents.map(([status], i) => ({ address: `t${i}`, status, pane: `p${i}`, tab: `tb${i}`, tab_name: "", space: "s", space_name: "app", program: { agent: true }, seq: 1 }));
  fake.panes = agents.map(([, branch], i) => ({ pane: `p${i}`, terminal: `t${i}`, cwd: `/w/${branch}`, branch, status: "idle", program: { agent: true } }));
  fake.terminals = agents.map((_a, i) => ({ address: `t${i}`, turn: 1, labels: {}, state: "live", parent: null, cwd: "/w" }));
  fake.exec = (cmd, args, options = {}) => {
    const line = args.join(" ");
    if (cmd === "gh") return { stdout: JSON.stringify({ data: { viewer: { login: "me", merged: { nodes: [] }, pullRequests: { nodes: [pr] } }, search: { nodes: [] } } }) };
    if (line.includes("--show-toplevel")) return { stdout: `${options.cwd}\n` };
    if (line.includes("get-url")) return { stdout: "git@github.com:me/app.git\n" };
    if (line.includes("rev-parse HEAD")) return { stdout: "other\n" };
    return null;
  };
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  const ui = () => inbox.render(cx), entry = () => inbox.nowEntries({}, inbox.shown()).find((e) => e.id === ROW);
  return { inbox, cx, ui, entry, main: () => inbox.prActions({}, inbox.ready[0] ?? inbox.mine[0], false).main.id.replace(`-${URL}`, "") };
}

beforeEach(resetFake);

test("agentOnPR: at the PR's branch or commit, or at work on its base; another repo, branch or a resting agent says nothing", () => {
  const pr = { repo: "me/app", number: 12, headRefName: "fix/round", headRefOid: "abc", baseRefName: "main" };
  const on = (place, status = "working") => agentOnPR(pr, [{ address: "t1", repo: "Me/App", ...place }], () => status);
  assert.deepEqual(on({ branch: "fix/round" }), { address: "t1", on: true });
  assert.deepEqual(on({ branch: "review", head: "abc" }, "blocked"), { address: "t1", on: true });
  assert.deepEqual(on({ branch: "main" }), { address: "t1", on: false });
  assert.equal(on({ branch: "main" }, "blocked"), null, "it isn't merging while it asks");
  assert.equal(on({ branch: "feat/other" }), null);
  assert.equal(on({ branch: "fix/round" }, "idle"), null);
  assert.equal(on({ branch: "fix/round", repo: "me/web" }), null);
  assert.equal(agentOnPR({ ...pr, isCrossRepository: true }, [{ address: "t1", repo: "me/app", branch: "fix/round" }], () => "working"), null, "a fork's branch is pr-12 here");
});

test("a PR red only because its base is red never counts as yours, even while the base is read", async () => {
  const red = { name: "lint", status: "COMPLETED", conclusion: "FAILURE" };
  const pr = node({ commits: { nodes: [{ commit: { committedDate: new Date().toISOString(), statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", ...red }] } } } }] } });
  const { inbox, entry } = await open(pr);
  const answer = fake.exec, turns = [];
  inbox.baseChecks = {}; inbox.systemic = null; inbox.systemicHolds = {};
  fake.exec = (cmd, args, options) => (args.join(" ").includes("/check-runs") ? { stdout: JSON.stringify({ check_runs: [{ ...red, conclusion: "failure", started_at: "2026-01-01T00:00:00Z" }] }) } : answer(cmd, args, options));
  const publish = inbox.publish.bind(inbox);
  inbox.publish = (...args) => { publish(...args); turns.push(entry()?.turn); };
  await inbox.loadPRs();
  assert.equal(inbox.systemic.byUrl.size, 1);
  assert.deepEqual(turns, ["flight", "flight"], "said before the clones are read, and again after");
});

test("a row names the PR and shows its title; open, the title is only in its lines", async () => {
  const { inbox, ui } = await open(node());
  assert.equal(text(find(ui(), `${ROW}-detail`)), "Round invoices per line");
  assert.equal(text(find(ui(), `${ROW}-reason`)), "CI passed, ready to merge");
  inbox.sel = ROW;
  assert.equal(find(ui(), `${ROW}-detail`), null);
  assert.match(text(find(ui(), ROW)), /Round invoices per line/);
});

test("Land leads when nobody else is on the PR", async () => {
  const { entry, main } = await open(node(), [["working", "feat/other"], ["idle", "main"]]);
  assert.deepEqual([entry().turn, main()], ["ready", "land-btn"]);
});

test("an agent on the PR's branch puts it in flight, with the agent first and l still landing", async () => {
  const { inbox, ui, entry, main } = await open(node(), [["working", "fix/round"]]);
  assert.deepEqual([entry().turn, main()], ["flight", "agent"]);
  assert.equal(text(find(ui(), `${ROW}-reason`)), "an agent is on it");
  inbox.sel = ROW;
  assert.ok(find(ui(), `land-btn-${URL}`));
  assert.ok(entry().keys().l);
});

test("an agent at work on the base branch may be merging: the row says so and goes to it first", async () => {
  const { inbox, cx, ui, entry, main } = await open(node(), [["working", "main"]]);
  assert.deepEqual([entry().turn, main()], ["ready", "agent"]);
  assert.equal(text(find(ui(), `${ROW}-reason`)), "ready to merge · agent on main");
  entry().go(cx);
  assert.deepEqual(fake.runs.at(-1), ["agent.focus", { terminal: "t0" }]);
  inbox.sel = ROW;
  entry().keys().l(cx);
  assert.match(text(find(ui(), `land-btn-${URL}`)), /Confirm land/, "the second press is in sight");
});

test("behind its base leads with Update branch, cancelled CI with Retry CI, and a skill still comes before either", async () => {
  assert.equal((await open(node({ mergeStateStatus: "BEHIND" }))).main(), "update");
  assert.equal((await open(node({ mergeStateStatus: "BLOCKED" }, "CANCELLED"))).main(), "retry-ci");
  assert.equal((await open(node({ mergeStateStatus: "BEHIND" }, "FAILURE"))).main(), "skill-fix");
});
