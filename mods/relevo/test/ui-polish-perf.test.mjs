// Regression tests for UI/UX layout improvements and P1/P2 runtime optimizations.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text } from "./fake/ui.mjs";
import { mapReady } from "../lib/github.js";
import { tightestWindow, quotaSummary } from "../lib/account-status.js";
import { prMoves } from "../lib/land.js";
import { prReason, prTurn } from "../lib/lanes.js";
import { terminalRow } from "../lib/terminals.js";
import { sandbox } from "../lib/trusted-git.js";

const { keycap, foldRow, button } = await import("../ui.js");
const { InboxButton, RUNS_TOTAL } = await import("../toolbar.js");
const { AccountMenu } = await import("../account-menu.js");
const { UsageDialog } = await import("../usage.js");
const { ReviewDiff } = await import("../review.js");
const { ACCOUNTS, allAccounts } = await import("../accounts.js");
const { publishSetup, SHARED_SETUP } = await import("../context.js");
const { applyQuiet } = await import("../../relevo-spaces/model.js");

const t = new Proxy({}, { get: (_x, name) => (typeof name === "string" ? `#${name}` : undefined) });

beforeEach(() => resetFake());

test("keycap formats modifier combos into macOS glyphs and foldRow keeps trailing controls as siblings", () => {
  assert.equal(text(keycap(t, "cmd-k")), "⌘K");
  assert.equal(text(keycap(t, "shift-x")), "⇧X");
  assert.equal(text(keycap(t, "j")), "j");

  const view = { expanded: {} };
  const after = button(t, "after-btn", "Week", () => {});
  const el = foldRow(view, t, "fold-id", "today", "Agent time today", { after });
  // Trigger button is a sibling of after-btn, not an ancestor.
  const trigger = find(el, "fold-id");
  assert.ok(trigger);
  assert.equal(find(trigger, "after-btn"), null);
  assert.ok(find(el, "after-btn"));
});

test("InboxButton dynamically resizes its slot when Runs tab hides or reappears", () => {
  fake.layout = { id: "root", children: [{ id: "inbox-button", size: { px: 184 } }] };
  fake.stored[RUNS_TOTAL] = 0;
  const btn = new InboxButton();
  btn.init({});
  btn.render();
  assert.deepEqual(fake.runs.at(-1), ["layout.resize", { id: "inbox-button", px: 104 }]);

  fake.layout = { id: "root", children: [{ id: "inbox-button", size: { px: 104 } }] };
  fake.stored[RUNS_TOTAL] = 2;
  btn.render();
  assert.deepEqual(fake.runs.at(-1), ["layout.resize", { id: "inbox-button", px: 184 }]);
});

test("tightestWindow and quotaSummary inspect multi-group quotas so secondary group >=80% warns", () => {
  const now = Date.now() / 1000;
  const grouped = {
    updated: now - 30,
    h5: { pct: 20, resets: now + 3600 },
    groups: [
      { name: "Gemini", label: "Gemini", h5: { pct: 20, resets: now + 3600 }, d7: { pct: 15 } },
      { name: "Claude/GPT", label: "Claude/GPT", h5: { pct: 86, resets: now + 3600 }, d7: { pct: 50 } },
    ],
  };
  assert.equal(tightestWindow(grouped).pct, 86);
  const summary = quotaSummary(grouped, now);
  assert.equal(summary.warn, true);
  assert.equal(summary.pct, 86);
});

test("a green PR its branch's rules still block keeps its row and Land when ready, among those waiting on others", () => {
  const pr = (url, over) => ({
    url, number: 1, title: "T", isDraft: false, updatedAt: new Date().toISOString(),
    reviewDecision: null, mergeable: "MERGEABLE", baseRefName: "main",
    repository: { nameWithOwner: "acme/app", autoMergeAllowed: true },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
    reviewThreads: { nodes: [] }, ...over,
  });
  const ready = mapReady({ viewer: { pullRequests: { nodes: [pr("u1", { mergeStateStatus: "CLEAN" }),
    pr("u2", { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }), pr("u3", { mergeStateStatus: "BLOCKED" })] } } });
  const by = (u) => ready.find((x) => x.url === u);
  assert.deepEqual(["u1", "u2", "u3"].map(by).map((x) => [x.url, prTurn(x, { ready: true }), prReason(x, { ready: true })]), [
    ["u1", "ready", "CI passed, ready to merge"],
    ["u2", "open", "CI passed, waiting for a review"],
    ["u3", "open", "CI passed, blocked by its branch's rules"],
  ]);
  assert.equal(prMoves(by("u2")).auto, true);
});

test("terminalRow keeps an active-space open-pane shell idle instead of flagging it old", () => {
  const now = Date.now();
  const term = {
    address: "t1", state: "live", pid: 10, argv: ["/bin/zsh"], created_ms: now - 48 * 3600e3,
    labels: { "herdr.space": "sp-active" },
  };
  const pane = { pane: "p1", terminal: "t1" };
  assert.equal(terminalRow(term, { panes: [pane], activeSpaceId: "sp-active", now }).state, "idle");
  assert.equal(terminalRow(term, { panes: [pane], activeSpaceId: "sp-other", now }).state, "old");
});

test("AccountMenu supports Escape, Tab account cycling, and arrow navigation", () => {
  fake.props = {
    overlay: "am1", current: ACCOUNTS[0].key, skill: "review", folder: "/w/app",
    pr: { repo: "acme/app", number: 9, url: "https://github.com/acme/app/pull/9", headRefName: "feat", untrusted: false },
  };
  const menu = new AccountMenu(), cx = fakeCx();
  menu.init({}, cx);
  menu.key({ key: "down", modifiers: {} }, cx);
  assert.equal(menu.at, 1);
  if (ACCOUNTS.length > 1) {
    const before = menu.account;
    menu.key({ key: "tab", modifiers: {} }, cx);
    assert.notEqual(menu.account, before);
  }
  menu.key({ key: "escape", modifiers: {} }, cx);
  assert.deepEqual(fake.closedOverlays, ["am1"]);
  menu.close();
});

test("UsageDialog supports 1-4 range shortcuts, r refresh, and <1% share formatting", async () => {
  const view = new UsageDialog(), cx = fakeCx();
  view.init({}, cx);
  const todayKey = new Date().toISOString().slice(0, 10);
  view.report = {
    updated: Date.now() / 1000,
    rows: [
      { day: todayKey, account: "personal", surface: "terminal", project: "app", kind: "main", input: 0, write: 1000, read: 0, output: 100000 },
      { day: todayKey, account: "codex", surface: "codex", project: "app", kind: "main", input: 0, write: 1, read: 0, output: 100 },
    ],
    sessions: [],
  };
  view.loaded = true;
  view.key({ key: "4", modifiers: {} }, cx);
  assert.equal(view.range, "30d");
  view.key({ key: "r", modifiers: {} }, cx);
  assert.ok(fake.runs.some(([name]) => name === "relevo.usage-scan"));
  const tree = view.render(cx);
  assert.match(text(find(tree, "usage-codex")), /<1%/);
  view.close();
});

test("ReviewDiff jumps to top on g/Home and renders status note in its own dismissible strip", async () => {
  const view = new ReviewDiff(), cx = fakeCx();
  view.init({}, cx);
  view.root = "/demo"; view.key = "/demo";
  view.files = [{ path: "a.js", add: 1, del: 0 }];
  view.open = view.files[0];
  view.hashes = new Map([["a.js", "h1"]]);
  view.viewStart = 40;
  view.note = "Comment saved locally";
  const tree = view.render();
  assert.match(text(find(tree, "rv-status-strip")), /Comment saved locally/);
  assert.equal(view.paneKey({ key: "g", modifiers: {} }, cx), true);
  assert.equal(view.viewStart, 0);
  view.close();
});

test("sandboxed git skips upfront object-format probe on sha1 repos and retries once on sha256", async () => {
  const seen = [];
  const fakeExec = async (cmd, args) => {
    seen.push([cmd, ...args]);
    if (cmd === "sh" && args[1]?.includes("--exec-path")) return { code: 0, stdout: "/usr/bin/git\n/usr/libexec/git-core\n", stderr: "" };
    if (args.includes("--show-object-format")) return { code: 0, stdout: "sha256\n", stderr: "" };
    if (args.some((a) => a.includes("4b825dc642cb6eb9a060e54bf8d69288fbee4904"))) {
      return { code: 128, stdout: "", stderr: "fatal: bad --attr-source" };
    }
    return { code: 0, stdout: "ok\n", stderr: "" };
  };
  const runGit = sandbox(fakeExec);
  const res = await runGit(["git", "status"], { cwd: "/repo-sha256" });
  assert.equal(res.code, 0);
  assert.equal(seen.filter((c) => c.includes("--show-object-format")).length, 1);
  // Second call on same sha256 repo uses cached sha256 directly without probing again.
  await runGit(["git", "status"], { cwd: "/repo-sha256" });
  assert.equal(seen.filter((c) => c.includes("--show-object-format")).length, 1);
  // A script may hide the error or go on after it, so its first run already has the right format.
  seen.length = 0;
  await runGit(["sh", "-c", "git diff --quiet 2>/dev/null || echo changed", "sh"], { cwd: "/other-sha256" });
  const scripts = seen.filter((c) => c[0] === "sh" && c[2].includes("echo changed"));
  assert.equal(scripts.length, 1);
  assert.ok(!scripts[0].some((a) => a.startsWith("4b825dc")), "never run with the sha1 empty tree");
});

test("applyQuiet partitions quiet units in place", () => {
  const model = {
    groups: [{
      id: "g1",
      rows: [
        { w: { id: "s1" }, tree: null, quiet: false },
        { w: { id: "s1-wt" }, tree: "last", quiet: false },
        { w: { id: "s2" }, tree: null, quiet: false },
      ],
    }],
    order: ["s1", "s1-wt", "s2"],
  };
  applyQuiet(model, new Set(["s1", "s1-wt"]));
  assert.deepEqual(model.order, ["s2", "s1", "s1-wt"]);
  assert.equal(model.groups[0].rows[1].quiet, true);
});

test("publishSetup exports apps mapping for single-login providers", () => {
  publishSetup([...allAccounts(), { key: "agy", provider: "agy", label: "Antigravity", letter: "A", bg: "#8aadf4", fg: "#1e2030" }]);
  assert.equal(fake.stored[SHARED_SETUP].apps.codex, "codex");
  assert.equal(fake.stored[SHARED_SETUP].apps.antigravity, "agy");
  assert.equal(fake.stored[SHARED_SETUP].apps.agy, "agy");
});
