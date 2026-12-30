import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { fake, resetFake, theme } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";
import { AGY_AWK, AGY_SCAN, SeenIds, addAgy, cutDay, emptyState, parseScan, reportOf } from "../lib/usage-scan.js";
import { SNOOZE_PRESETS, isSnoozed, nextWake, pruneSnoozed, snoozeLabel, snoozeUntil } from "../lib/snooze.js";
import { INBOX_SHORTCUT_ACTIONS } from "../lib/shortcut-help.js";
import { PROVIDERS } from "../lib/providers.js";
import { summarize } from "../lib/usage.js";

const { Inbox } = await import("../inbox.js");
const { AccountStatus } = await import("../account-status.js");
const { UsageDialog } = await import("../usage.js");
const { COUNT, InboxButton, RUNS_COUNT, RUNS_FLIGHT } = await import("../toolbar.js");
const { SessionFinder } = await import("../sessions.js");
const { GOAL_SCOPE } = await import("../inbox-goals.js");
const { UsageScanner } = await import("../usage-scan.js");
const { GoalEditor, openGoal } = await import("../goals-editor.js");
const { RUN_START } = await import("../run-launcher.js");
const { row } = await import("../ui.js");

let dir;
beforeEach(() => {
  resetFake();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), "relevo-p1-"));
});

test("Antigravity token transcripts are scanned cleanly without double-counting and appear in Usage summary", () => {
  assert.equal(PROVIDERS.agy.caps.usage, true);
  assert.deepEqual(PROVIDERS.agy.usageDirs({}, "/h"), ["/h/.gemini/antigravity/brain", "/h/.gemini/antigravity-cli/brain"]);
  const conv = join(dir, "brain", "16a41124-baa5-4535-944e-803e82d86fdf", ".system_generated", "logs");
  mkdirSync(conv, { recursive: true });
  const file = join(conv, "transcript.jsonl");
  const now = new Date().toISOString();
  writeFileSync(file, [
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hi" }),
    JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: now, model: "gemini-4-neon-high", input_tokens: 17413, cache_read_tokens: 0, output_tokens: 911 }),
    JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", tool_calls: [{ args: { AbsolutePath: JSON.stringify("/Users/dev/herdr-relevo/README.md") } }] }),
    JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: now, model: "gemini-4-neon-high", input_tokens: 9344, cache_read_tokens: 17414, output_tokens: 530 }),
  ].join("\n") + "\n");
  const len = readFileSync(file).length;
  const out = execFileSync("sh", ["-c", AGY_SCAN, "sh", AGY_AWK, `${file}|0|${len}`]).toString();
  const parsed = parseScan(out);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].agy.length, 2);
  const state = emptyState(), seen = new SeenIds(state);
  addAgy(state, seen, parsed[0], { account: "agy", project: (cwd) => cwd.split("/").pop(), cut: cutDay() });
  // Re-reading the same byte range counts nothing twice.
  addAgy(state, seen, parsed[0], { account: "agy", project: (cwd) => cwd.split("/").pop(), cut: cutDay() });
  const report = reportOf(state, Math.round(Date.now() / 1000));
  const summary = summarize(report, 7, "agy");
  assert.equal(summary.total.write, 17413 + 9344);
  assert.equal(summary.total.read, 17414);
  assert.equal(summary.total.output, 911 + 530);
  assert.equal(summary.surfaces[0].label, "Antigravity");
  assert.equal(summary.projects[0].key, "herdr-relevo");
});

test("AccountStatus exposes Usage and Settings in the bar and popup, and UsageDialog closes on Escape", () => {
  const bar = new AccountStatus(), cx = fakeCx();
  bar.init({ detail: false }, cx);
  const leaf = bar.render();
  assert.ok(find(leaf, "account-status-bar-usage"));
  assert.ok(find(leaf, "account-status-bar-settings"));
  click(find(leaf, "account-status-bar-usage"), cx);
  assert.equal(fake.overlays.at(-1).props.role, "usage");

  const pop = new AccountStatus();
  pop.init({ detail: true }, cx);
  const detail = pop.render();
  assert.ok(find(detail, "account-status-usage"));
  assert.ok(find(detail, "account-status-week"));
  assert.ok(find(detail, "account-status-settings"));

  fake.props = { overlay: "usage-dlg" };
  const dlg = new UsageDialog();
  dlg.init({}, cx);
  const tree = dlg.render(cx);
  assert.equal(text(find(tree, "usage-title")), "Tokens & Usage");
  find(tree, "relevo-usage").handlers.on_key_down({ key: "escape", modifiers: {} }, cx);
  assert.deepEqual(fake.closedOverlays, ["usage-dlg"]);
  dlg.close();
  pop.close();
});

test("Needs me and stuck rows place their reason on a dedicated second line; ready rows stay one line", () => {
  const t = { accent: "#a", selected: "#s", blocked: "#b", muted: "#m", dim: "#d", done: "#g", working: "#w", idle: "#i", border: "#r", raised: "#x", background: "#bg" };
  const hot = row(t, "pr-1", { turn: "me", kind: "pr", title: "app #1", reason: "CI failing: unit · 2 comments" });
  const ready = row(t, "pr-2", { turn: "ready", kind: "pr", title: "app #2", reason: "ready to merge" });
  assert.equal(text(find(hot, "pr-1-reason")), "CI failing: unit · 2 comments");
  assert.equal(find(ready, "pr-2-reason"), null);
});

test("Snooze hides items until deadline or CI green, supports undo and Maintenance wake, and auto-advances selection", async () => {
  const nowSec = 1_700_000_000;
  const untilCi = snoozeUntil("ci", { since: nowSec - 10, label: "app #1" }, nowSec * 1000);
  assert.equal(isSnoozed(untilCi, { ci: "FAILURE", updatedAt: nowSec - 10 }, nowSec + 60), true);
  assert.equal(isSnoozed(untilCi, { ci: "SUCCESS", updatedAt: nowSec - 10 }, nowSec + 60), false);
  assert.equal(isSnoozed(untilCi, { ci: "FAILURE", updatedAt: nowSec + 30 }, nowSec + 60), false);
  assert.equal(snoozeLabel(untilCi, nowSec + 60), "until CI green");
  assert.deepEqual(pruneSnoozed({ old: { until: nowSec - 1 }, live: untilCi }, nowSec), { live: untilCi });
  assert.ok(SNOOZE_PRESETS.some((p) => p.key === "30m"));

  const pr = (n) => ({
    url: `https://github.com/acme/app/pull/${n}`, repo: "acme/app", number: n, title: `PR ${n}`,
    reasons: ["CI failing"], skills: ["fix"], ci: "FAILURE", updatedAt: new Date().toISOString(),
  });
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.h.is_focused = () => true;
  inbox.clones["acme/app"] = "/work/app";
  inbox.mine = [pr(1), pr(2)];
  inbox.sel = `pr-${pr(1).url}`;
  inbox.render(cx);
  // h opens Snooze menu; choosing 30m hides PR #1 and auto-advances selection to PR #2.
  inbox.navKey({ key: "h", modifiers: {} }, cx);
  const menu = find(inbox.render(cx), "inbox-action-menu");
  assert.ok(menu);
  click(find(menu, `snooze-30m-pr-${pr(1).url}`), cx);
  inbox.render(cx);
  assert.equal(inbox.sel, `pr-${pr(2).url}`, "auto-advances to next item");
  // Maintenance lists the snoozed PR and Wake restores it.
  inbox.setReviewView("maintenance", cx);
  inbox.expanded["maintenance-snoozed"] = true;
  const maint = inbox.render(cx);
  assert.ok(find(maint, `unsnooze-pr-${pr(1).url}`));
  click(find(maint, `unsnooze-pr-${pr(1).url}`), cx);
  assert.equal(inbox.snoozed[`pr-${pr(1).url}`], undefined);
});

test("⌘K opens contextual Action Panel, m toggles Now/Maintenance, empty states render cleanly, and Runs tab shows badges", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.h.is_focused = () => true;
  const pr = {
    url: "https://github.com/acme/app/pull/9", repo: "acme/app", number: 9, title: "Fix cache",
    reasons: ["CI failing"], skills: [], ci: "FAILURE", updatedAt: new Date().toISOString(),
  };
  inbox.mine = [pr];
  inbox.sel = `pr-${pr.url}`;
  inbox.render(cx);
  inbox.navKey({ key: "k", modifiers: { platform: true } }, cx);
  const panel = find(inbox.render(cx), "inbox-action-menu");
  assert.ok(panel);
  assert.ok(find(panel, `copy-url-pr-${pr.url}`));
  const { shown } = find(panel, "action-menu-list").scroll;
  inbox.actionMenuKey({ key: "up" }, cx);
  inbox.render(cx);
  assert.deepEqual(shown, [0, inbox.filteredActionMenu().length - 1], "the list scrolls to the selected row");
  inbox.actionMenuKey({ key: "enter", is_held: true }, cx);
  assert.ok(inbox.actionMenu, "held Enter runs nothing");
  inbox.actionMenuKey({ key: "escape" }, cx);
  assert.equal(inbox.actionMenu, null);

  // Filter with no matches shows clearable empty state.
  inbox.filterField.set_value("zzzz-no-hit");
  const filtered = inbox.render(cx);
  assert.ok(find(filtered, "now-no-matches"));
  click(find(filtered, "now-clear-filter"), cx);
  assert.equal(inbox.filterField.value(), "");

  // m toggles Now -> Maintenance -> Now, and empty Maintenance says All clean.
  inbox.navKey({ key: "m", modifiers: {} }, cx);
  assert.equal(inbox.reviewView(), "maintenance");
  assert.ok(find(inbox.render(cx), "maintenance-empty"));
  inbox.navKey({ key: "m", modifiers: {} }, cx);
  assert.equal(inbox.reviewView(), "now");

  // Runs tab badge reflects needs_you count or in-flight working dot.
  fake.layout = { id: "root", children: [{ id: "panel", hidden: false }, { id: "panel-body", active: "inbox" }] };
  fake.stored[RUNS_COUNT] = 0;
  fake.stored[RUNS_FLIGHT] = 2;
  const bar = new InboxButton();
  assert.ok(find(bar.render(), "runs-flight-dot"));
  fake.stored[RUNS_COUNT] = 3;
  assert.equal(text(find(bar.render(), "runs-badge")), "3");
});

test("New run composer offers one-step Start run when a repository is focused", async () => {
  fake.focused = { pane: "p1", cwd: "/work/app" };
  fake.panes = [{ pane: "p1", cwd: "/work/app" }];
  fake.exec = (cmd, args) => (cmd === "git" && args.includes("--show-toplevel") ? { code: 0, stdout: "/work/app\n" } : { code: 1, stdout: "" });
  openGoal();
  fake.props = { ...fake.overlays.at(-1).props, overlay: "new-run-fast" };
  const editor = new GoalEditor(), cx = fakeCx();
  editor.init({}, cx); await flush();
  const tree = editor.render();
  assert.ok(find(tree, "new-run-defaults"));
  assert.ok(find(tree, "goal-start-now"));
  fake.stored[GOAL_SCOPE] = "old-run";
  editor.fields.criteria.set_value("Add dark mode toggle");
  click(find(tree, "goal-start-now"), cx); await flush();
  assert.equal(fake.stored[RUN_START].fields.root, "/work/app");
  assert.equal(fake.stored[RUN_START].fields.criteria, "Add dark mode toggle");
  assert.deepEqual(fake.runs.at(-1), ["relevo.run-start", undefined]);
  assert.equal(fake.stored[GOAL_SCOPE], null, "Runs shows the new run");
  editor.close();
});

test("shortcut help catalog covers every command in keys.json", () => {
  const keysJson = JSON.parse(readFileSync(new URL("../../../keys.json", import.meta.url), "utf8"));
  const commands = Object.values(keysJson["layout:relevo"]);
  const listed = new Set(INBOX_SHORTCUT_ACTIONS.map((a) => a.id));
  const missing = commands.filter((cmd) => !listed.has(cmd));
  assert.deepEqual(missing, []);
});

test("an Antigravity line cut at a block start is not counted again as step 0", () => {
  const line = JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", created_at: "2026-11-25T10:00:00Z", model: "m", input_tokens: 100, cache_read_tokens: 0, output_tokens: 1000 });
  const out = execFileSync("awk", [AGY_AWK], { input: `F\tf\t1\t\n${line}\nF\tf\t2\t\n${line.slice(10)}\n` }).toString();
  assert.deepEqual(out.split("\n").filter((l) => l.startsWith("A")), ["A\t7\t2026-11-25T10:00:00Z\tm\t100,0,1000"]);
});

const ciPR = (n, extra = {}) => ({
  url: `https://github.com/acme/app/pull/${n}`, repo: "acme/app", number: n, title: `PR ${n}`,
  reasons: ["CI failing"], skills: ["fix"], updatedAt: new Date().toISOString(),
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] }, ...extra,
});

test("snooze reads CI from the PR's checks, and a snooze CI ended leaves Maintenance", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.h.is_focused = () => true;
  inbox.mine = [ciPR(1)];
  inbox.sel = `pr-${ciPR(1).url}`;
  inbox.render(cx);
  inbox.h.focus = () => { inbox.h.focused = true; };
  inbox.navKey({ key: "h", modifiers: {} }, cx);
  assert.equal(inbox.h.focused, true, "snooze menu leaves the keys on the list");
  assert.ok(find(inbox.render(cx), `snooze-ci-pr-${ciPR(1).url}`), "Until CI green is offered");
  click(find(inbox.render(cx), `snooze-ci-pr-${ciPR(1).url}`), cx);
  inbox.mine = [ciPR(1, { commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } })];
  inbox.setReviewView("maintenance", cx);
  inbox.expanded["maintenance-snoozed"] = true;
  assert.equal(find(inbox.render(cx), "maintenance-snoozed"), null);
});

test("snoozes read at start update the Needs me badge", async () => {
  const id = `pr-${ciPR(1).url}`;
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.mine = [ciPR(1)];
  inbox.publish();
  assert.equal(fake.stored[COUNT], 1);
  fake.files["/home/test/.local/state/relevo/snoozed.json"] = JSON.stringify({ [id]: { until: Date.now() / 1000 + 3600, label: "app #1" } });
  inbox.loadSnoozed(cx); await flush();
  assert.equal(fake.stored[COUNT], 0);
});

test("Runs badge counts blocked tasks and its dot counts running ones", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.workflowTasks = [{ state: "blocked" }, { state: "failed" }, { state: "running", attempts: [{}] }];
  inbox.publishRunsCount();
  assert.equal(fake.stored[RUNS_COUNT], 2);
  assert.equal(fake.stored[RUNS_FLIGHT], 1);
});

test("held Enter runs nothing, and a selection never jumps into another list", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.h.is_focused = () => true;
  let ran = 0;
  inbox.render(cx);
  inbox.nav = [{ id: "x", go: () => { ran += 1; } }];
  inbox.sel = "x";
  inbox.navKey({ key: "enter", modifiers: {}, is_held: true }, cx);
  assert.equal(ran, 0);
  inbox.navKey({ key: "enter", modifiers: {} }, cx);
  assert.equal(ran, 1);

  inbox.mine = [ciPR(1)];
  inbox.navView = "maintenance";
  inbox.nav = [{ id: "a" }, { id: "gone" }];
  inbox.sel = "gone";
  inbox.advanceFrom = "gone";
  inbox.render(cx);
  assert.equal(inbox.sel, null);
});

test("Deep review runs from the Action Panel, and Maintenance offers no snooze", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.clones["acme/app"] = "/work/app";
  const pr = ciPR(1, { headRefOid: "abc" });
  const deep = inbox.prActions(theme(), pr, false).allActions.find((a) => a.id === `deep-${pr.url}`);
  assert.equal(typeof deep.run, "function");
  assert.ok(inbox.prActions(theme(), pr, false).actions.some((a) => a.id === `snooze-pr-${pr.url}`));
  inbox.setReviewView("maintenance", cx);
  assert.ok(!inbox.prActions(theme(), pr, false).actions.some((a) => a.id === `snooze-pr-${pr.url}`));
});

test("the session finder resumes a session once when Enter reaches both handlers", () => {
  const finder = new SessionFinder();
  const row = { project: "/work/app", title: "Fix", account: "personal", id: "0b8e2a8c-1d2e-4f50-9a6b-7c8d9e0f1a2b" };
  finder.open(row);
  finder.open(row);
  assert.equal(fake.runs.filter(([name]) => name === "space.new" || name === "tab.new").length, 1);
});

test("a row a refresh takes away clears the selection instead of handing Enter to its neighbour", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.mine = [ciPR(1), ciPR(2)];
  inbox.sel = `pr-${ciPR(1).url}`;
  inbox.render(cx);
  inbox.mine = [ciPR(2)];
  inbox.render(cx);
  assert.equal(inbox.sel, null);
});

test("a snooze that runs out brings its row back without waiting for a PR scan", async () => {
  assert.equal(nextWake({}, 100), null);
  assert.equal(nextWake({ a: { until: 160 }, b: { until: 130 }, old: { until: 90 } }, 100), 30);
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  const id = `pr-${ciPR(1).url}`;
  inbox.mine = [ciPR(1)];
  inbox.snoozeRow(id, "30m", { label: "app #1" }, cx);
  assert.equal(fake.stored[COUNT], 0);
  const wake = cx.timers.filter((t) => t.once).at(-1);
  assert.ok(wake && wake.ms > 29 * 60e3 && wake.ms <= 30 * 60e3 + 1000);
  inbox.snoozed[id].until = Date.now() / 1000 - 1;
  wake.fn(cx);
  assert.equal(fake.stored[COUNT], 1);
});

test("Antigravity tool args name the transcript's folder: a file's parent, or a searched directory itself", () => {
  const file = join(dir, "transcript.jsonl");
  const step = (args) => JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "tool", args }] }) + "\n";
  const cwdOf = (line) => {
    writeFileSync(file, line);
    const out = execFileSync("sh", ["-c", AGY_SCAN, "sh", AGY_AWK, `${file}|0|${readFileSync(file).length}`]).toString();
    return parseScan(out)[0].cwd;
  };
  assert.equal(cwdOf(step({ AbsolutePath: JSON.stringify("/work/app/src/README.md") })), "/work/app/src");
  assert.equal(cwdOf(step({ Path: JSON.stringify("/work/app/Dockerfile.dev") })), "/work/app");
  assert.equal(cwdOf(step({ DirectoryPath: JSON.stringify("/work/app") })), "/work/app");
  assert.equal(cwdOf(step({ SearchPath: JSON.stringify("/work/app") })), "/work/app");
  assert.equal(cwdOf(step({ SearchPath: JSON.stringify("/work/app/main.go") })), "/work/app");
  assert.equal(cwdOf(step({ DirectoryPath: JSON.stringify("/home/u/.gemini/antigravity") })), null);
});

test("Antigravity transcripts are not read when no Antigravity account was found", async () => {
  await new UsageScanner().list();
  assert.equal(fake.execs.some((line) => line.includes("/.gemini/")), false);
});

test("marking or landing the selected row hands the selection to its neighbour", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.mine = [ciPR(1), ciPR(2)];
  inbox.sel = `pr-${ciPR(1).url}`;
  inbox.render(cx);
  inbox.prActions(theme(), ciPR(1), false).mark.run(cx);
  inbox.render(cx);
  assert.equal(inbox.sel, `pr-${ciPR(2).url}`);
  fake.exec = () => new Promise(() => {});
  inbox.land(ciPR(2), false, cx);
  assert.equal(inbox.advanceFrom, `pr-${ciPR(2).url}`);
});

test("a usage scan a reload stranded gives way to the next one after a while", async () => {
  const scanner = new UsageScanner();
  fake.exec = (cmd, args) => (cmd === "sh" && String(args[1]).startsWith("for d;") ? new Promise(() => {}) : null);
  scanner.scan();
  await flush();
  assert.equal(scanner.busy, true);
  const before = fake.execs.length;
  await scanner.scan();
  assert.equal(fake.execs.length, before, "a scan still within its time is left alone");
  fake.exec = () => null;
  scanner.busySince -= 16 * 60e3;
  await scanner.scan();
  assert.ok(fake.execs.length > before);
  assert.equal(scanner.busy, false);
});

test("PR card keeps Deep review / Skills account picker direct, and ⋯ lists only overflow without repeating card buttons", async () => {
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  inbox.h.is_focused = () => true;
  inbox.clones["acme/app"] = "/work/app";
  const pr = {
    url: "https://github.com/acme/app/pull/162", repo: "acme/app", number: 162, title: "Perf",
    reasons: [], skills: [], headRefOid: "abc", baseRefName: "main", headRefName: "feat/p2",
    mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", reviewDecision: "APPROVED",
    repository: { nameWithOwner: "acme/app", mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false },
    updatedAt: new Date().toISOString(),
  };
  inbox.ready = [pr];
  inbox.sel = `pr-${pr.url}`;
  const tree = inbox.render(cx);
  // Land, Deep review (with its ▾ account/skills picker), Review and Open PR are direct on the card.
  assert.ok(find(tree, `land-btn-${pr.url}`));
  assert.ok(find(tree, `deep-${pr.url}`));
  assert.ok(find(tree, `deep-pick-${pr.url}`));
  click(find(tree, `deep-pick-${pr.url}`), cx);
  assert.equal(fake.overlays.at(-1).props.role, "account-menu");
  assert.equal(fake.overlays.at(-1).props.reviews, true);

  // Clicking ⋯ opens More actions with ONLY overflow items (no Land, Review, Deep review, Open PR, Addressed, or Snooze).
  click(find(inbox.render(cx), `more-pr-${pr.url}`), cx);
  const moreMenu = find(inbox.render(cx), "inbox-action-menu");
  assert.ok(moreMenu);
  assert.equal(find(moreMenu, `land-btn-${pr.url}`), null);
  assert.equal(find(moreMenu, `review-pr-${pr.url}`), null);
  assert.equal(find(moreMenu, `deep-${pr.url}`), null);
  assert.equal(find(moreMenu, `open-${pr.url}`), null);
  assert.equal(find(moreMenu, `snooze-30m-pr-${pr.url}`), null);
  assert.ok(find(moreMenu, `copy-url-pr-${pr.url}`));
  inbox.closeActionMenu(cx);

  // ⌘K still shows the full keyboard-filterable palette.
  inbox.navKey({ key: "k", modifiers: { platform: true } }, cx);
  const fullMenu = find(inbox.render(cx), "inbox-action-menu");
  assert.ok(find(fullMenu, `land-btn-${pr.url}`));
  assert.ok(find(fullMenu, `copy-url-pr-${pr.url}`));
  inbox.closeActionMenu(cx);

  // A cloned PR without skills or Deep review (e.g. no headRefOid) still exposes a direct Skills ▾ picker.
  const fork = { ...pr, url: "https://github.com/acme/app/pull/163", number: 163, headRefOid: null };
  const forkActions = inbox.prActions(theme(), fork, false).actions;
  const fallback = forkActions.find((a) => a.id === `skills-menu-${fork.url}`);
  assert.ok(fallback);
  fallback.run();
  assert.equal(fake.overlays.at(-1).props.role, "account-menu");
});
