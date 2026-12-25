// Regression tests for Land Train, verifyUpdateCommit safety, gh event listen, and Post-Merge Agent Relay.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { TRAINS, createTrain, reorderCars, trainEligible, trainSummary, usesNativeMergeQueue, verifyUpdateCommit } from "../lib/land-train.js";
import { EVENT_TIMEOUT_CODE, eventListenArgs, parsePrEventOutput } from "../lib/gh-events.js";
import { readTrains, runLandTrain } from "../runtime/land-train.mjs";

const { Inbox } = await import("../inbox.js");
const { LANDING } = await import("../inbox-land.js");

let tempAppHome = null;

beforeEach(() => {
  resetFake();
  tempAppHome = realpathSync(mkdtempSync(join(tmpdir(), "relevo-train-")));
});

afterEach(() => {
  if (tempAppHome) rmSync(tempAppHome, { recursive: true, force: true });
  tempAppHome = null;
});

const readyPr = (repo, number, extra = {}) => ({
  repo, number, url: `https://github.com/${repo}/pull/${number}`, title: `PR ${number}`,
  isDraft: false, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", baseRefName: "main",
  headRefName: `feat-${number}`, headRefOid: `sha-${number}`, updatedAt: new Date().toISOString(),
  repository: { squashMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH" },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
  reviewThreads: { nodes: [] },
  ...extra,
});

test("trainEligible groups >=2 ready PRs per repo and skips repos with native GitHub Merge Queue", () => {
  const prs = [
    readyPr("acme/api", 12),
    readyPr("acme/api", 10),
    readyPr("acme/web", 3),
    readyPr("acme/queued", 1, { mergeQueueEntry: { position: 1 } }),
    readyPr("acme/queued", 2, { mergeQueueEntry: { position: 2 } }),
  ];
  assert.equal(usesNativeMergeQueue(prs[3]), true);
  const groups = trainEligible(prs);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].repo, "acme/api");
  assert.deepEqual(groups[0].prs.map((p) => p.number), [10, 12]);

  const reordered = reorderCars(groups[0].prs, 1, -1);
  assert.deepEqual(reordered.map((p) => p.number), [12, 10]);
});

test("verifyUpdateCommit accepts pure merge/FF updates and refuses unexpected external commits", () => {
  assert.equal(verifyUpdateCommit({ newHead: "h1", expectedOldHead: "h1" }).ok, true);
  assert.equal(verifyUpdateCommit({ newHead: "h2", parents: ["h1", "base2"], expectedOldHead: "h1", expectedBaseTip: "base2" }).ok, true);
  assert.equal(verifyUpdateCommit({ newHead: "h2", parents: ["h1"], expectedOldHead: "h1" }).ok, true);
  const external = verifyUpdateCommit({ newHead: "h3", parents: ["rogue-commit"], expectedOldHead: "h1", expectedBaseTip: "base2" });
  assert.equal(external.ok, false);
  assert.match(external.reason, /External commits pushed/);
});

test("gh event listen args builder and output parser handle events, exit 8 timeout, and unsupported fallback", () => {
  const url = "https://github.com/acme/api/pull/42";
  const args = eventListenArgs(url, { timeout: "5m" });
  assert.deepEqual(args.slice(0, 4), ["event", "listen", "--resource", url]);
  assert.throws(() => eventListenArgs("http://evil.example/pr/1"), /Invalid GitHub PR URL/);

  assert.equal(parsePrEventOutput({ code: EVENT_TIMEOUT_CODE }).kind, "timeout");
  assert.equal(parsePrEventOutput({ code: 0, stdout: '{"event":"review"}\n' }).kind, "event");
  const unsup = parsePrEventOutput({ code: 1, stderr: 'unknown command "event" for "gh"' });
  assert.equal(unsup.fallback, true);
});

test("runLandTrain merges PR #1, updates PR #2, verifies commit parents, waits CI, and merges PR #2", async () => {
  const merged = [];
  let pr2Head = "sha-2";
  const host = {
    sleep: async () => {},
    exec: async (_cmd, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const num = Number(args[2]);
        const head = num === 1 ? "sha-1" : pr2Head;
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: head, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
      }
      if (args[0] === "api" && args[1]?.includes("git/ref/heads/main")) return { code: 0, stdout: "base-tip-2\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "update-branch") { pr2Head = "sha-2-updated"; return { code: 0, stdout: "", stderr: "" }; }
      if (args[0] === "api" && args[1]?.includes("commits/sha-2-updated")) return { code: 0, stdout: JSON.stringify(["sha-2", "base-tip-2"]), stderr: "" };
      if (args[0] === "pr" && args[1] === "merge") { merged.push([Number(args[2]), args.at(-1)]); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const result = await runLandTrain({
    home: tempAppHome,
    payload: { id: "t-ok", repo: "acme/api", base: "main", prs: [readyPr("acme/api", 1), readyPr("acme/api", 2)] },
    host, useEvents: false,
  });
  assert.equal(result.status, "landed");
  assert.deepEqual(merged, [[1, "sha-1"], [2, "sha-2-updated"]]);
  assert.equal(trainSummary(result), "Landed all 2 PRs");
  assert.equal(readTrains(tempAppHome)["t-ok"].status, "landed");
});

test("runLandTrain pauses only the failing car if unexpected external commits appear after branch update", async () => {
  let pr2Head = "sha-2";
  const host = {
    sleep: async () => {},
    exec: async (_cmd, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const num = Number(args[2]);
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: num === 1 ? "sha-1" : pr2Head, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", statusCheckRollup: [] }), stderr: "" };
      }
      if (args[0] === "api" && args[1]?.includes("git/ref/heads/main")) return { code: 0, stdout: "base-tip-2\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "update-branch") { pr2Head = "sha-rogue"; return { code: 0, stdout: "", stderr: "" }; }
      if (args[0] === "api" && args[1]?.includes("commits/sha-rogue")) return { code: 0, stdout: JSON.stringify(["unrelated-sha"]), stderr: "" };
      if (args[0] === "pr" && args[1] === "merge") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const result = await runLandTrain({
    home: tempAppHome,
    payload: { id: "t-pause", repo: "acme/api", base: "main", prs: [readyPr("acme/api", 1), readyPr("acme/api", 2)] },
    host, useEvents: false,
  });
  assert.equal(result.status, "paused");
  assert.equal(result.cars[0].status, "landed");
  assert.equal(result.cars[1].status, "paused");
  assert.match(result.cars[1].note, /External commits pushed/);
});

test("Post-Merge Agent Relay offers Tell <agent> on landed PR and sends without --force", async () => {
  const url = "https://github.com/acme/api/pull/77";
  fake.agents = [{ address: "a1", status: "idle", space_name: "api", tab_name: "api-main", pane: "p1" }];
  fake.panes = [{ pane: "p1", terminal: "a1", cwd: "/w/api" }];
  fake.stored[LANDING] = {
    [url]: { repo: "acme/api", number: 77, title: "Add rate limiter", base: "main", phase: "landed", done: Math.round(Date.now() / 1000), at: Math.round(Date.now() / 1000) },
  };
  fake.stored[TRAINS] = {
    "tr-1": { ...createTrain({ id: "tr-1", repo: "acme/web", base: "main", prs: [readyPr("acme/web", 4), readyPr("acme/web", 5)] }), status: "running" },
  };
  const box = new Inbox(), cx = fakeCx();
  box.init({}, cx);
  await flush();
  box.sel = `land-${url}`;
  const tree = box.render(cx);
  const tell = find(tree, `land-tell-${url}`);
  assert.ok(tell);
  assert.match(text(tell), /Tell api-main/);
  assert.ok(find(tree, "train-tr-1"));
  click(tell, cx);
  await flush();
  const sendCalls = calls(/^hc send a1 /);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0], "hc send a1 PR #77 merged into main.");
  assert.doesNotMatch(sendCalls[0], /--force/);
  box.close();
});
