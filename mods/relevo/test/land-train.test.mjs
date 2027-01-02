// Land Trains: only what was confirmed merges, at the heads confirmed or GitHub's own update of them, and a stop stops.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { STALLED_AFTER, checkNames, isBranchUpdate, moveCar, nextStep, sameChange, trainGroups, trainLine } from "../lib/land-train.js";
import { CHECK_EVENTS, waitForPrEvent } from "../lib/gh-events.js";
import { readTrains, removeTrain, runTrain, startTrain } from "../runtime/land-train.mjs";
import { main } from "../runtime/cli.mjs";

const { Inbox } = await import("../inbox.js");
const { LANDING } = await import("../inbox-land.js");

const oid = (n) => String(n).padStart(40, "0");
const checks = (state = "SUCCESS", names = ["test"]) => ({ nodes: [{ commit: { statusCheckRollup: state && { state, contexts: { pageInfo: { hasNextPage: false },
  nodes: names.map((name) => ({ name, status: state === "PENDING" ? "IN_PROGRESS" : "COMPLETED", conclusion: state === "PENDING" ? null : state })) } } } }] });
const pr = (number, over = {}) => ({
  id: `PR_${number}`, number, title: `Change ${number}`, repo: "acme/api", url: `https://github.com/acme/api/pull/${number}`, state: "OPEN", isDraft: false,
  updatedAt: new Date().toISOString(), baseRefName: "main", headRefName: `feat-${number}`, headRefOid: oid(number), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
  reviewDecision: null, isMergeQueueEnabled: false, repository: { nameWithOwner: "acme/api", viewerDefaultMergeMethod: "REBASE", rebaseMergeAllowed: true },
  commits: checks(), reviews: { nodes: [] }, reviewThreads: { nodes: [] }, comments: { nodes: [] }, said: { nodes: [] }, ...over,
});

// GitHub as the runner sees it. `on` changes it at a step: afterUpdate(pr), afterMerge(pr),
// onRead(pr, reads), sleep(), and fails(line) for a call that fails: what gh prints.
function github(prs, on = {}) {
  const commits = {}, merged = [], ran = [];
  let reads = 0;
  const out = (value) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const byNumber = (n) => prs.find((p) => p.number === Number(n));
  const exec = async (_cmd, args) => {
    ran.push(args.join(" "));
    const broken = on.fails?.(args.join(" "));
    if (broken) return { code: 1, stdout: "", stderr: broken };
    if (args[0] === "event") return { code: 1, stdout: "", stderr: 'unknown command "event" for "gh"' };
    if (args[1] === "graphql") {
      const p = prs.find((x) => x.id === JSON.parse(/ids: (\[.*?\])/.exec(args[3])[1])[0]);
      on.onRead?.(p, ++reads);
      const said = on.answer?.(p) ?? { nodes: [p] };
      return { ...out(JSON.stringify(said.errors ? { data: { nodes: said.nodes }, errors: said.errors } : { data: said })), code: said.errors ? 1 : 0 };
    }
    if (args.at(-3)?.endsWith("/update-branch")) {
      const p = byNumber(/pulls\/(\d+)/.exec(args.at(-3))[1]), head = oid(p.number + 1000);
      if (args.at(-1) !== `expected_head_sha=${p.headRefOid}`) return { code: 1, stdout: "", stderr: "gh: expected head sha didn't match current head ref. (HTTP 422)" };
      commits[head] = { parents: [p.headRefOid, oid(9999)], committer: "web-flow", verified: true };
      Object.assign(p, { headRefOid: head, commits: checks() });
      on.afterUpdate?.(p, commits);
      return out("");
    }
    if (args[1].includes("/commits/")) return out(commits[args[1].split("/").at(-1)] ?? {});
    if (args[1] === "-H") return out(on.diff?.(args[3].split("...")[1]) ?? "diff --git a/x b/x\nindex 1..2 100644\n@@ -1 +1 @@\n-a\n+b\n");
    if (args[1].includes("/compare/")) return out(args[3] === "{behind_by}" ? { behind_by: on.upToDate ? 0 : 1 } : { status: args[1].endsWith(oid(9999)) ? "behind" : "ahead" });
    if (args[1] === "merge") {
      const p = byNumber(args[2]), head = args[args.indexOf("--match-head-commit") + 1];
      if (head !== p.headRefOid) return { code: 1, stdout: "", stderr: "Head branch was modified. Review and try the merge again." };
      merged.push([p.number, head, args[5]]);
      if (!on.queues) p.state = "MERGED";
      on.afterMerge?.(p);
      return on.cutMerge ? { code: 124, stdout: "", stderr: "gh did not answer in 30 s" } : out("");
    }
    throw Error(`unexpected gh ${args.join(" ")}`);
  };
  return { merged, ran, host: { exec, sleep: async () => on.sleep?.() } };
}

const appHome = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-train-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const payload = (prs, id = "train-1") => ({ id, repo: "acme/api", base: "main", prs: prs.map((p) => ({ id: p.id, number: p.number, title: p.title, head: p.headRefOid, checks: checkNames(p), seen: p.updatedAt })) });
async function ride(t, prs, on) {
  const home = appHome(t), gh = github(prs, typeof on === "function" ? on(home) : on);
  await startTrain({ home, payload: payload(prs), launch: async () => {} });
  await runTrain({ home, id: "train-1", host: gh.host });
  return { ...gh, home, train: readTrains(home)["train-1"] };
}

beforeEach(() => resetFake());

test("a train is offered for two or more ready PRs of one base without a merge queue", () => {
  const groups = trainGroups([pr(12), pr(10), pr(3, { repo: "acme/web" }), pr(20, { baseRefName: "feat-12" }), pr(21, { mergeStateStatus: "BLOCKED" }),
    pr(1, { repo: "acme/queue", isMergeQueueEnabled: true }), pr(2, { repo: "acme/queue", isMergeQueueEnabled: true })]);
  assert.deepEqual(groups.map((g) => [g.repo, g.base, g.prs.map((p) => p.number)]), [["acme/api", "main", [10, 12]]]);
  assert.deepEqual(moveCar([1, 2, 3], 2, -1), [1, 3, 2]);
  assert.deepEqual(moveCar([1, 2], 0, -1), [1, 2]);
});

test("each PR merges in order: the first at its confirmed head, the next at GitHub's update of it, by the repo's method", async (t) => {
  const { merged, train } = await ride(t, [pr(1), pr(2)]);
  assert.deepEqual(merged, [[1, oid(1), "--rebase"], [2, oid(1002), "--rebase"]]);
  assert.equal(train.status, "landed");
  assert.equal(trainLine(train), "Landed all 2");
});

test("a PR with commits pushed since it was confirmed doesn't merge", async (t) => {
  const { merged, train } = await ride(t, [pr(1), pr(2)], { onRead: (p, n) => { if (n === 1) p.headRefOid = oid(77); } });
  assert.deepEqual(merged, []);
  assert.match(trainLine(train), /^Stopped at #1: Has new commits/);
});

test("only GitHub's own merge of the base is accepted as a new head", async (t) => {
  const good = { parents: [oid(2), oid(9)], committer: "web-flow", verified: true };
  assert.equal(isBranchUpdate(good, oid(2)), true);
  assert.equal(isBranchUpdate({ ...good, parents: [oid(2)] }, oid(2)), false, "a commit pushed on top of the confirmed head");
  assert.equal(isBranchUpdate({ ...good, committer: "someone" }, oid(2)), false, "a merge someone made");
  assert.equal(isBranchUpdate({ ...good, parents: [oid(3), oid(9)] }, oid(2)), false, "an update of a head pushed meanwhile");
  assert.equal(isBranchUpdate(null, oid(2)), false);
  const pushed = await ride(t, [pr(1), pr(2)], { afterUpdate: (p, commits) => { commits[oid(66)] = { parents: [p.headRefOid], committer: "someone", verified: true }; p.headRefOid = oid(66); } });
  assert.deepEqual(pushed.merged.map(([n]) => n), [1]);
  const other = await ride(t, [pr(1), pr(2)], { afterUpdate: (p, commits) => { commits[p.headRefOid].parents[1] = oid(5); } });
  assert.deepEqual(other.merged.map(([n]) => n), [1], "a merge of something that isn't on the base");
});

test("an updated head waits for the checks that passed before, though GitHub calls it clean without any", async (t) => {
  let seen = 0;
  const { merged, train } = await ride(t, [pr(1), pr(2, { commits: checks("SUCCESS", ["test", "lint"]) })], {
    afterUpdate: (p) => { p.commits = checks(null); },
    onRead: (p) => {
      if (p.headRefOid !== oid(1002)) return;
      seen++;
      if (seen === 2) p.commits = checks("SUCCESS", ["lint"]);
      if (seen === 3) p.commits = checks("PENDING", ["test", "lint"]);
      if (seen === 4) p.commits = checks("SUCCESS", ["test", "lint"]);
    },
  });
  assert.equal(train.status, "landed");
  assert.deepEqual(merged.map(([n]) => n), [1, 2]);
  assert.ok(seen >= 4);
});

test("a merge of the base with other content, or a second one this train didn't ask for, isn't the PR that was confirmed", async (t) => {
  const file = (name, body, index = "1..2") => `diff --git a/${name} b/${name}\nindex ${index} 100644\n--- a/${name}\n+++ b/${name}\n${body}`;
  assert.equal(sameChange(file("x", "@@ -1,2 +1,2 @@ one\n a\n-b\n+c\n"), file("x", "@@ -9,2 +9,2 @@ two\n a\n-b\n+c\n", "3..4")), true);
  assert.equal(sameChange(file("x", "@@ -1 +1 @@\n-b\n+c\n"), file("x", "@@ -1 +1 @@\n-b\n+d\n")), false);
  assert.equal(sameChange(file("p.png", "Binary files a/p.png and b/p.png differ\n"), file("p.png", "Binary files a/p.png and b/p.png differ\n", "1..9")), false);
  assert.equal(sameChange(null, null), false, "a diff GitHub didn't give");
  const resolved = await ride(t, [pr(1), pr(2)], { diff: (head) => (head === oid(1002) ? "diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+resolved by hand\n" : null) });
  assert.deepEqual(resolved.merged.map(([n]) => n), [1]);
  assert.match(trainLine(resolved.train), /^Stopped at #2: The update changed its diff/);
  let again = false;
  const twice = await ride(t, [pr(1), pr(2)], (home) => ({
    afterUpdate: (p, commits) => { p.commits = checks("PENDING"); commits[oid(3002)] = { parents: [p.headRefOid, oid(9999)], committer: "web-flow", verified: true }; },
    onRead: (p) => { if (readTrains(home)["train-1"].cars[1].status === "ci" && !again) { again = true; Object.assign(p, { headRefOid: oid(3002), commits: checks() }); } },
  }));
  assert.equal(again, true);
  assert.deepEqual(twice.merged.map(([n]) => n), [1]);
  assert.match(trainLine(twice.train), /Has new commits/);
});

test("nothing merges while a review is required or GitHub hasn't said the merge is clean", () => {
  const step = (over) => nextStep(pr(1, over), { base: "main", expected: ["test"], seen: pr(1).updatedAt });
  assert.deepEqual(step({}), { do: "merge" });
  assert.deepEqual(step({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "UNKNOWN" }), { stop: "Needs a review" });
  assert.deepEqual(step({ reviewDecision: "REVIEW_REQUIRED" }), { stop: "Needs a review" });
  for (const mergeStateStatus of ["UNKNOWN", "BLOCKED", "UNSTABLE", "BEHIND", null]) assert.deepEqual(step({ mergeStateStatus }), { do: "wait" }, mergeStateStatus);
  assert.deepEqual(step({ commits: checks(null) }), { do: "wait" });
});

test("the checks to wait for are the ones confirmed, though the runner first reads the PR without them", async (t) => {
  const asked = pr(1, { commits: checks("SUCCESS", ["test", "test"]) }), home = appHome(t), gh = github([asked, pr(2)], {
    onRead: (p, n) => { if (p.number === 1) p.commits = n === 1 ? checks(null) : checks("SUCCESS", n === 2 ? ["test"] : ["test", "test"]); if (n === 3) seen = [...gh.merged]; },
  });
  let seen = null;
  await startTrain({ home, payload: payload([asked, pr(2)]), launch: async () => {} });
  await runTrain({ home, id: "train-1", host: gh.host });
  assert.deepEqual(seen, []);
  assert.deepEqual(gh.merged.map(([n]) => n), [1, 2]);
});

test("a branch that already has its base merges at the confirmed head", async (t) => {
  const { merged } = await ride(t, [pr(1), pr(2)], { upToDate: true });
  assert.deepEqual(merged.map(([, head]) => head), [oid(1), oid(2)]);
});

test("a red check, a conflict, changes asked for, a new comment or another base stops the train there", async (t) => {
  const cases = [[{ commits: checks("FAILURE") }, /checks failed/], [{ mergeable: "CONFLICTING" }, /Conflicts with main/], [{ reviewDecision: "CHANGES_REQUESTED" }, /Changes requested/],
    [{ reviewThreads: { nodes: [{ isResolved: false }] } }, /unresolved comments/], [{ baseRefName: "release" }, /Now targets release/], [{ isDraft: true }, /draft/],
    [{ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" }, /Needs a review/]];
  for (const [change, why] of cases) {
    const { merged, train } = await ride(t, [pr(1), pr(2), pr(3)], { afterUpdate: (p) => Object.assign(p, change) });
    assert.deepEqual(merged.map(([n]) => n), [1]);
    assert.equal(train.status, "paused");
    assert.match(trainLine(train), why);
  }
});

test("what others said after the PR on screen stops the train, and so does a thread list cut short", async (t) => {
  const old = pr(2).updatedAt, later = new Date(Date.now() + 60000).toISOString(), said = (state, at = later, viewerDidAuthor = false) => ({ said: { nodes: [{ state, submittedAt: at, viewerDidAuthor }] } });
  const comment = (at, viewerDidAuthor = false) => ({ comments: { nodes: [{ createdAt: at, viewerDidAuthor }] } });
  for (const [change, why] of [[comment(later), /new comment or review/], [said("COMMENTED"), /new comment or review/], [{ reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } }, /more checks or comments/]]) {
    const { merged, train } = await ride(t, [pr(1), pr(2)], { afterUpdate: (p) => Object.assign(p, change) });
    assert.deepEqual(merged.map(([n]) => n), [1]);
    assert.match(trainLine(train), why);
  }
  for (const change of [comment(old), comment(later, true), said("APPROVED"), said("COMMENTED", later, true)]) {
    assert.equal((await ride(t, [pr(1), pr(2, { updatedAt: old })], { afterUpdate: (p) => Object.assign(p, change) })).train.status, "landed", JSON.stringify(change));
  }
  assert.deepEqual(trainGroups([pr(1), pr(2, { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } })]), []);
});

test("after the computer sleeps the train is over: what merged counts, and nothing else merges", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const nap = (ms) => { now += ms; };
  for (const ms of [(STALLED_AFTER + 60) * 1000, 3 * 3600e3]) {
    let slept = false;
    const waiting = await ride(t, [pr(1), pr(2)], { afterUpdate: (p) => { p.commits = checks("PENDING"); }, sleep: () => { if (slept) return; slept = true; nap(ms); },
      onRead: (p) => { if (slept) p.commits = checks(); } });
    assert.deepEqual(waiting.merged.map(([n]) => n), [1]);
    assert.match(trainLine(waiting.train), /^Stopped at #2: The computer slept · 1 of 2 landed/);
  }
  const merging = await ride(t, [pr(1), pr(2)], { afterMerge: () => nap(3600e3) });
  assert.deepEqual(merging.merged.map(([n]) => n), [1]);
  assert.match(trainLine(merging.train), /^Stopped at #2: The computer slept · 1 of 2 landed/);
  const at = Math.round(now / 1000);
  assert.match(trainLine({ status: "running", updatedAt: at - STALLED_AFTER - 1, cars: [{ number: 1, status: "merging" }] }, at), /^Stopped while merging #1/);
});

test("checks a long time running end the wait, on a fresh read", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { merged, train } = await ride(t, [pr(1, { commits: checks("PENDING") }), pr(2)], { sleep: () => { now += 100000; } });
  assert.deepEqual(merged, []);
  assert.match(trainLine(train), /It waited too long for “test”/);
});

test("a confirmed check that doesn't run on the updated branch is named, once the others end", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const start = now, both = pr(2, { commits: checks("SUCCESS", ["test", "title"]) }), sleep = () => { now += 20000; };
  const { merged, train } = await ride(t, [pr(1), { ...both }], { afterUpdate: (p) => { p.commits = checks("SUCCESS", ["test"]); }, sleep });
  assert.deepEqual(merged.map(([n]) => n), [1]);
  assert.match(trainLine(train), /^Stopped at #2: “title” didn't run on the updated branch/);
  assert.ok(now - start > 5 * 60000 && now - start < 10 * 60000);
  const from = now;
  const busy = await ride(t, [pr(1), { ...both }], { sleep, afterUpdate: (p) => { p.commits = checks("PENDING", ["test"]); },
    onRead: (p) => { if (p.number === 2 && now - from > 20 * 60000) p.commits = checks("SUCCESS", ["test", "title"]); } });
  assert.equal(busy.train.status, "landed", "while others run, it may still start");
});

test("a merge command cut off is asked about until GitHub tells, and is unknown when it never does", async (t) => {
  let after = 0;
  const cut = (on) => ride(t, [pr(1), pr(2)], { ...on, afterMerge: (p) => { p.late = true; p.state = "OPEN"; } });
  const late = await cut({ cutMerge: true, onRead: (p) => { if (p.late && ++after === 3) p.state = "MERGED"; if (p.late && after > 3) after = 0; } });
  assert.equal(late.train.cars[0].status, "landed");
  const mute = await cut({ cutMerge: true, answer: (p) => ({ nodes: [p.late ? null : p] }) });
  assert.deepEqual(mute.merged.map(([n]) => n), [1]);
  assert.match(trainLine(mute.train), /^Stopped at #1: GitHub did not say if it merged/);
  const open = await cut({ cutMerge: true });
  assert.match(trainLine(open.train), /^Stopped at #1: It did not merge: gh did not answer/);
});

test("an answer in part is read as Reviews reads it, and one without what the merge depends on merges nothing", async (t) => {
  const withheld = { path: ["nodes", 0, "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0, "checkSuite"] };
  const part = await ride(t, [pr(1), pr(2)], { answer: (p) => ({ nodes: [p], errors: [withheld] }) });
  assert.equal(part.train.status, "landed");
  const holes = [{ said: undefined }, { comments: { nodes: [null] } }, { isMergeQueueEnabled: undefined }, { reviewDecision: undefined }, { reviewThreads: null },
    { commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [null] } } } }] } }];
  for (const hole of holes) {
    const { merged, train } = await ride(t, [pr(1), pr(2)], { answer: (p) => ({ nodes: [p.state === "OPEN" ? { ...p, ...hole } : p], errors: [withheld] }) });
    assert.deepEqual(merged, [], JSON.stringify(hole));
    assert.match(trainLine(train), /GitHub did not answer in full/);
  }
  const other = await ride(t, [pr(1), pr(2)], { answer: (p) => ({ nodes: [p], errors: [{ path: ["nodes", 0, "reviewDecision"] }] }) });
  assert.deepEqual(other.merged, []);
});

test("one failed call after the update is asked again; without the proof nothing merges", async (t) => {
  for (const call of ["/commits/", "{status}", "vnd.github.diff", "{behind_by}"]) {
    let failed = 0;
    const once = await ride(t, [pr(1), pr(2)], { fails: (line) => (line.includes(call) && !failed++ ? "gh: Server Error (HTTP 502)" : null) });
    assert.equal(once.train.status, "landed", call);
    const always = await ride(t, [pr(1), pr(2)], { fails: (line) => (line.includes(call) ? "gh: Server Error (HTTP 502)" : null) });
    assert.deepEqual(always.merged.map(([n]) => n), [1], call);
    assert.match(trainLine(always.train), /GitHub did not answer in full/, call);
  }
  const large = await ride(t, [pr(1), pr(2)], { fails: (line) => (line.includes("vnd.github.diff") ? "gh: Sorry, the diff exceeded the maximum number of lines (20000) (HTTP 406)" : null) });
  assert.deepEqual(large.merged.map(([n]) => n), [1]);
  assert.match(trainLine(large.train), /diff is too large/);
  const refused = await ride(t, [pr(1), pr(2)], { fails: (line) => (line.startsWith("pr merge") ? "/w/secret: refused" : null) });
  assert.deepEqual([refused.train.cars[0].note, refused.train.cars[0].detail], ["It did not merge", "/w/secret: refused"]);
});

test("a merge GitHub only queued isn't called landed", async (t) => {
  const { train } = await ride(t, [pr(1), pr(2)], { queues: true });
  assert.equal(train.status, "paused");
  assert.match(trainLine(train), /has not merged it yet · 0 of 2 landed/);
});

test("Stop holds although the runner saves its progress, and nothing more merges", async (t) => {
  const { merged, train, ran } = await ride(t, [pr(1), pr(2)], (home) => ({ afterMerge: () => removeTrain(home, "train-1") }));
  assert.deepEqual(merged.map(([n]) => n), [1]);
  assert.equal(train, undefined);
  assert.equal(ran.some((line) => line.includes("/update-branch")), false);
});

test("one train at a time in a repository, unless the last one's process ended", async (t) => {
  const home = appHome(t), launched = [], launchTrain = async (id) => { launched.push(id); };
  const start = (id) => main(["--home", home, "command", JSON.stringify({ action: "land-train-start", ...payload([pr(1), pr(2)], id) })], { launchTrain });
  assert.equal((await start("a")).code, 0);
  assert.match((await start("b")).output.error, /already running/);
  const later = Date.now() + (STALLED_AFTER + 10) * 1000;
  t.mock.method(Date, "now", () => later);
  assert.match(trainLine(readTrains(home).a), /no sign of it for 5 minutes/);
  assert.equal((await start("c")).code, 0);
  assert.deepEqual(Object.keys(readTrains(home)), ["c"]);
  assert.deepEqual(launched, ["a", "c"]);
});

test("the train runs in a process that outlives the one that started it", async (t) => {
  const home = appHome(t), closed = JSON.stringify({ data: { nodes: [pr(1, { state: "CLOSED" })] } });
  writeFileSync(join(home, "gh"), `#!/bin/sh\ncat <<'EOF'\n${closed}\nEOF\n`, { mode: 0o755 });
  const cli = fileURLToPath(new URL("../runtime/cli.mjs", import.meta.url)), command = JSON.stringify({ action: "land-train-start", ...payload([pr(1), pr(2)]) });
  const out = execFileSync(process.execPath, [cli, "--home", home, "command", command], { env: { ...process.env, PATH: `${home}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(JSON.parse(out).result.status, "running");
  for (let i = 0; i < 200 && readTrains(home)["train-1"].status === "running"; i++) await sleep(100);
  assert.match(trainLine(readTrains(home)["train-1"]), /^Stopped at #1: Closed without merging/);
});

test("gh event listen is asked for checks with a limit, and anything but an event or its limit means polling", async () => {
  const asked = [], answer = (r) => (cmd, args, options) => { asked.push([cmd, ...args]); assert.ok(options.timeout > 60000); return Promise.resolve({ stdout: "", stderr: "", ...r }); };
  const url = "https://github.com/acme/api/pull/4", wait = (exec, on = url) => waitForPrEvent(exec, on, CHECK_EVENTS, 60);
  assert.equal(await wait(answer({ code: 0, stdout: '{"type":"x"}\n' })), "event");
  assert.deepEqual(asked[0], ["gh", "event", "listen", "--resource", url, "--event",
    "com.github.pull_request.state.changed.v1,com.github.pull_request.check_suite.status.changed.v1", "--timeout", "60s"]);
  assert.equal(await wait(answer({ code: 8 })), "timeout");
  assert.equal(await wait(answer({ code: 1, stderr: "unknown command" })), null);
  assert.equal(await wait(async () => { throw Error("no gh"); }), null);
  assert.equal(await wait(() => assert.fail("not asked"), "https://ghe.example.com/a/b/pull/1"), null);
});

const train = (over = {}) => ({ id: "train-1", repo: "acme/api", base: "main", status: "running", at: 1, updatedAt: Math.round(Date.now() / 1000),
  cars: [1, 2].map((n) => ({ number: n, title: `Change ${n}`, url: pr(n).url, head: oid(n), status: "landed", note: null })), ...over });
const TRAINS = "/home/test/.config/herdr-app/relevo-workflow/trains.json";
async function reviews(prs) {
  fake.exec = (cmd, args) => (cmd === "gh" && args[1] === "graphql" ? { stdout: JSON.stringify({ data: { viewer: { login: "me", pullRequests: { nodes: prs }, merged: { nodes: [] } }, search: { nodes: [] } } }) }
    : args.at(-1)?.includes?.("land-train-start") ? { stdout: JSON.stringify({ result: train({ cars: train().cars.map((c) => ({ ...c, status: "queued" })) }) }) } : null);
  const box = new Inbox(), cx = fakeCx();
  box.init({}, cx);
  await flush();
  await box.scanPRs(cx);
  await flush();
  return { box, cx };
}

test("Land N in order asks once with the order, sends the heads on screen, and then shows one card", async () => {
  const prs = [pr(1), pr(2)], { box, cx } = await reviews(prs);
  click(find(box.render(cx), "train-ask-acme/api-main"), cx);
  assert.equal(calls(/land-train-start/).length, 0);
  click(find(box.render(cx), "train-up-2"), cx);
  assert.equal(box.inUse(), false);
  click(find(box.render(cx), "train-start"), cx);
  assert.equal(box.inUse(), true, "an update waits while it starts");
  await flush();
  assert.equal(box.inUse(), false);
  const [line] = calls(/land-train-start/), sent = JSON.parse(line.slice(line.indexOf("{")));
  assert.deepEqual(sent.prs, [2, 1].map((n) => ({ id: `PR_${n}`, number: n, title: `Change ${n}`, head: oid(n), checks: ["test"], seen: prs[n - 1].updatedAt })));
  const tree = box.render(cx);
  assert.match(text(find(tree, "train-1")), /0 of 2 landed/);
  assert.equal(find(tree, `pr-${pr(1).url}`), null);
  box.close();
});

test("a snoozed PR, or one with an agent on it or on its base, isn't in the train", async () => {
  const prs = [1, 2, 3, 4].map((n) => pr(n)), { box, cx } = await reviews(prs);
  const offered = () => box.trainGroups(box.shown()).flatMap((g) => g.prs.map((p) => p.number));
  assert.deepEqual(offered(), [1, 2, 3, 4]);
  box.snoozeRow(`pr-${prs[0].url}`, "tomorrow", { id: `pr-${prs[0].url}`, ci: "SUCCESS", updatedAt: Math.floor(Date.parse(prs[0].updatedAt) / 1000), label: "api #1" }, cx);
  fake.agents = [{ address: "a1", status: "working", tab_name: "x", pane: "p1" }];
  box.places = [{ address: "a1", repo: "acme/api", branch: "feat-2", head: oid(2) }];
  assert.deepEqual(offered(), [3, 4]);
  box.places = [{ address: "a1", repo: "acme/api", branch: "main", head: oid(9) }];
  assert.deepEqual(offered(), []);
  box.close();
});

test("the sheet shows each commit and its checks, drops a PR, and starts nothing while one of them changed", async () => {
  const prs = [pr(1), pr(2), pr(3)], { box, cx } = await reviews(prs), sheet = () => find(box.render(cx), "train-sheet");
  click(find(box.render(cx), "train-ask-acme/api-main"), cx);
  assert.match(text(find(sheet(), "train-pr-1")), /0000000 · 1 check/);
  click(find(sheet(), "train-drop-1"), cx);
  assert.equal(find(sheet(), "train-pr-1"), null);
  assert.equal(find(sheet(), "train-drop-2"), null);
  Object.assign(prs[1], { headRefOid: oid(77), updatedAt: new Date(Date.now() + 5000).toISOString() });
  await box.scanPRs(cx);
  await flush();
  assert.match(text(find(sheet(), "train-pr-2")), /New commits/);
  assert.equal(find(sheet(), "train-start"), null);
  click(find(sheet(), "train-refresh"), cx);
  click(find(sheet(), "train-start"), cx);
  await flush();
  const [line] = calls(/land-train-start/);
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"))).prs.map((p) => p.head), [oid(77), oid(3)]);
  box.close();
});

test("a PR a train landed counts as merged for its run", async () => {
  fake.files[TRAINS] = JSON.stringify({ "train-1": train({ status: "paused", cars: train().cars.map((c, i) => (i ? { ...c, status: "paused", note: "x" } : c)) }) });
  const { box } = await reviews([]);
  assert.deepEqual(box.mergedUrls(), { [pr(1).url]: true });
  box.close();
});

test("a train that ended while Reviews was closed is there when it opens", async () => {
  fake.files[TRAINS] = JSON.stringify({ "train-1": train({ status: "paused", cars: train().cars.map((c, i) => (i ? { ...c, status: "paused", note: "Its checks failed" } : c)) }) });
  const { box, cx } = await reviews([]);
  assert.match(text(find(box.render(cx), "train-1")), /Stopped at #2: Its checks failed · 1 of 2 landed/);
  box.close();
});

test("t tells the agent at rest in the clone, once and without --force; Enter never sends", async () => {
  fake.files[TRAINS] = JSON.stringify({ "train-1": train({ status: "landed" }) });
  fake.panes = [{ pane: "p1", cwd: "/w/other/api" }, { pane: "p2", cwd: "/w/api/src" }];
  fake.agents = [{ address: "vps/a2", status: "idle", tab_name: "remote", pane: "p2" }, { address: "a1", status: "idle", tab_name: "elsewhere", pane: "p1" }, { address: "a2", status: "idle", tab_name: "api", pane: "p2" }];
  const now = Math.round(Date.now() / 1000), url = pr(7).url;
  fake.stored[LANDING] = { [url]: { repo: "acme/api", number: 7, title: "x", base: "main", phase: "landed", at: now, done: now } };
  const { box, cx } = await reviews([]);
  box.clones = { "acme/api": "/w/api" };
  assert.equal(box.landActions(url, box.landing()[url]).main.id, `land-pr-${url}`);
  box.sel = "train-1";
  click(find(box.render(cx), "tell-train-1"), cx);
  await flush();
  assert.deepEqual(calls(/^hc send/), ["hc send -- a2 #1, #2 merged into main."]);
  assert.equal(find(box.render(cx), "tell-train-1"), null);
  box.close();
});
