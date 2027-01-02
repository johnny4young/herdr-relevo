import { div } from "gpui-kit";
import { h_flex, v_flex, Input, TextareaState } from "gpui-base";
import { appHome, exec, shared, setShared } from "herdr";
import { LANE, button, foldBody, foldRow, icon, legHeader, legend, joined, keyBar, keycap, oneFill, openUrl, row, onSubmitChord, calmLine, runLabelled, runLine, skeletonRows } from "./ui.js";
import { RUN_LAUNCH, answerTrust } from "./run-launch.js";
import { GOAL_MODE, GOAL_SCOPE } from "./inbox-goals.js";
import { openGoal } from "./goals-editor.js";
import { openWorkflow, RUN_FOLLOW_UP } from "./workflow-window.js";
import { goalState } from "./lib/goals.js";
import { ago } from "./lib/time.js";
import { reviewableWork, linkedDecision, runProgress } from "./lib/goal-workflow.js";
import { acceptArmed } from "./lib/workflow-navigation.js";
import { reviewerLaunch } from "./run-launcher.js";
import { launchStepsView } from "./deep-review-view.js";
import { counted, mergedFindings, reviewTitle, verdicts } from "./lib/deep-review.js";
import { RUN_GROUPS, bucketTasks, emptyBucket, runRow, runShipped, runSummary, taskTurn, taskReason, taskAt, finishedAt, finishedWords } from "./lib/run-panel.js";
import { canCompare, tookWords } from "./lib/run-compare.js";
import { filterArchive, parseArchiveLines } from "./lib/archive-view.js";
import { taskBag } from "./lib/tasks.js";
import { OPENING_MS, archiveMonthFiles, buildRunTree, collectMergedUrls, isLeadTask, linkedMergedUrls, orderRunTasks } from "./lib/run-views.js";

const ARCHIVE_CHUNK = 7 * 1024 * 1024, ARCHIVE_BUDGET = 32 * 1024 * 1024;

// Linked PR URLs known to have merged, kept after the landing list lets them go.
export const MERGED = "relevo.runs.merged";
const REST = "more-run-rest";
const LAUNCH_SHOWN_MS = 300000;
const LEGEND = ["me", "flight", "ready"];

// Runs in the panel: the list of runs, one run's tasks, navigation, archive, and keybindings. Mixed into Inbox.
export class RunViews {
  startRuns() {
    this.runChange = TextareaState.new({ value: "", placeholder: "What should change?" });
    this.runChange.on("change", (_e, cx) => cx.notify());
    onSubmitChord(this.runChange, (cx) => this.sendRunChanges(cx));
    this.fixNote = TextareaState.new({ value: "", placeholder: "Anything else?" });
    this.fixNote.on("change", (_e, cx) => { this.fixNoteOf = this.runTask; cx.notify(); });
    onSubmitChord(this.fixNote, (cx) => this.sendRunChanges(cx, true));
    this.fixPicks = null;
    this.runPicked = [];
  }

  // URLs known to have merged: the remembered ones and what the landing list and the Land Trains show now.
  mergedUrls() {
    return collectMergedUrls(shared(MERGED), this.landing(), this.trains);
  }

  rememberMerged() {
    const now = linkedMergedUrls(this.goalDoc?.goals, this.workflowTasks, this.mergedUrls());
    if (JSON.stringify(now) !== JSON.stringify(shared(MERGED) ?? {})) setShared(MERGED, now);
  }

  // A run's tasks by turn, grouped once per task list; an unreadable state shows none.
  runBucket(goal, stale = false) {
    if (!this.buckets || this.bucketsOf !== this.workflowTasks) {
      this.bucketsOf = this.workflowTasks;
      this.buckets = bucketTasks(this.workflowTasks ?? []);
    }
    return (this.workflowError && !stale ? null : this.buckets.get(goal.id)) ?? emptyBucket();
  }

  orderedTasks(goal, rest = Boolean(this.expanded[REST])) {
    return orderRunTasks(this.runBucket(goal), rest);
  }

  shownTask() {
    return this.runTask ? (this.workflowTasks ?? []).find((task) => task.id === this.runTask) ?? null : null;
  }

  runEntries() {
    const merged = this.mergedUrls();
    return this.goalProjection.groups.map(({ goal, items }) => {
      const bucket = this.runBucket(goal);
      const decision = Boolean(goal.decision?.trim()) && linkedDecision(goal, bucket.all, this.workflowError).state === "separate";
      const row = runRow(goal, bucket, { engine: this.workflowEngine, error: this.workflowError, decision, reviewCount: reviewableWork(items, this.clones).length, launch: this.liveLaunch(goal.id) });
      const closed = goalState(goal) === "completed", done = finishedAt(goal, bucket.all, this.goalDoc?.history);
      // A finished run says when, so the list reads newest first.
      return { goal, items, closed, shipped: runShipped(goal, this.runBucket(goal, true), items, merged), ...row, finishedAt: done,
        ...((closed || row.group === "ready") && done ? { now: `${row.now} · ${finishedWords(done)}` } : {}) };
    });
  }

  // The runs in list order: by turn, finished ones newest first, and a run's child runs right under it.
  runTree(runs) {
    return buildRunTree(runs, (goal) => this.runBucket(goal).all);
  }

  // A launch the run window left behind (Herdr quit mid-start) stops showing once its wait would have timed out.
  // Of several in one run, the one that waits on a question shows first.
  liveLaunch(goalId) {
    const launch = shared(RUN_LAUNCH), live = launch?.goalId === goalId && Date.now() - (launch.at ?? 0) < LAUNCH_SHOWN_MS ? [launch] : [];
    for (const task of this.workflowTasks ?? []) {
      if (task.goalId === goalId && task.reviewerOpening && Date.now() - task.reviewerOpening.at < OPENING_MS) live.push(reviewerLaunch(task));
    }
    return live.find((x) => x.trust) ?? live[0] ?? null;
  }

  // The open run and task follow the data: one that is gone, or unreadable, closes its view. Returns the runs to draw.
  syncRun(cx) {
    const scope = this.goalProjection.scope, all = scope ? this.runBucket(scope).all : [];
    const task = all.find((item) => item.id === this.runTask);
    if (!task) this.runTask = null;
    const compared = all.find((item) => item.id === this.runCompare);
    if (this.runCompare && !(compared && canCompare(compared))) this.closeCompare();
    if (this.runPicked.length) this.runPicked = this.runPicked.filter((id) => all.some((item) => item.id === id && item.state === "needs_you"));
    if (scope) this.loadRunUsage(cx);
    if (task) this.loadTaskDiff(task, cx);
    if (this.runChangeFor && this.runChangeFor !== this.runTask) this.runChangeFor = null;
    if (this.acceptIntent && (task?.state !== "needs_you" || !acceptArmed(this.acceptIntent, task))) this.acceptIntent = null;
    // A notice or an error belongs to the run and task it was said on, however the view moved on.
    if (this.runPlace() !== this.runAt) { this.runNotice = null; this.runError = null; this.runAt = this.runPlace(); }
    return this.runEntries();
  }

  runPlace() { return `${shared(GOAL_SCOPE) ?? ""}\0${this.runTask ?? ""}`; }

  // What every level change clears; `task` is the one to show, if any.
  resetRun(task = null) {
    this.runTask = task; this.runChangeFor = null; this.acceptIntent = null; this.docPreview = null;
    this.runPicked = []; this.closeCompare();
    if (task) this.dismissRow(`task-${task}`);
  }

  // The words sent as a follow-up stay typed until the run window has taken them.
  followUpTaken(cx) {
    if (!this.runFollowUp || shared(RUN_FOLLOW_UP) === this.runFollowUp) return;
    this.runFollowUp = null;
    taskBag(this).track(cx.spawn(async (cx) => {
      if (taskBag(this).closed) return;
      this.runChange.set_value(""); this.runChangeFor = null; this.runNotice = "The follow-up is ready in the run window.";
      cx.notify();
    }));
  }

  runNav(runs) {
    const scope = this.goalProjection.scope;
    if (this.runTask || this.runCompare) return [];
    if (scope) return this.orderedTasks(scope).map((task) => ({ id: `task-${task.id}`, section: "goals", go: () => this.resetRun(task.id) }));
    const tree = this.runTree(runs);
    return [...tree.open.flatMap((g) => g.rows), ...(this.expanded["runs-closed"] ? tree.closed : [])]
      .map(({ entry }) => ({ id: `goal-${entry.goal.id}`, section: "goals", go: () => this.enterRun(entry.goal) }));
  }

  // The runs still open, in the order their groups are drawn.
  openRuns(runs) {
    return RUN_GROUPS.flatMap(([group]) => runs.filter((entry) => !entry.closed && entry.group === group));
  }

  // A run opens in the panel; its first task, or the one asked for, is selected.
  enterRun(goal, taskId = null) {
    setShared(GOAL_SCOPE, goal.id);
    this.dismissRow(`goal-${goal.id}`);
    this.resetRun();
    const first = taskId ?? this.orderedTasks(goal, false)[0]?.id;
    this.select(first ? `task-${first}` : null);
  }

  openRun(goal, cx, taskId = null) {
    this.enterRun(goal, taskId);
    this.h.focus(); cx.notify();
  }

  leaveRun() {
    const id = shared(GOAL_SCOPE);
    setShared(GOAL_SCOPE, null);
    this.resetRun();
    this.sel = id ? `goal-${id}` : null;
  }

  // Accepted with nothing else open in its run: back to the runs, on this one, keeping what was just said.
  backToRuns(goalId) {
    if (shared(GOAL_SCOPE) !== goalId || (this.workflowTasks ?? []).some((x) => x.goalId === goalId && !["accepted", "cancelled"].includes(x.state))) return false;
    this.leaveRun(); this.runAt = this.runPlace();
    return true;
  }

  // From Reviews: the result opens as its task in Runs.
  showResult(task) {
    setShared(GOAL_MODE, true); setShared(GOAL_SCOPE, task.goalId);
    this.resetRun(task.id); this.sel = null;
    this.h.focus();
  }

  leaveTask() {
    this.sel = this.runTask ? `task-${this.runTask}` : null;
    this.resetRun();
  }

  // The mouse's back button goes up one level (compare, task, run); forward goes back into the one just left.
  runBack(cx) {
    const scope = shared(GOAL_SCOPE), task = this.shownTask();
    if (this.runCompare) this.leaveCompare();
    else if (task) { this.runForward = { scope, task: task.id }; this.leaveTask(); }
    else if (scope) { this.runForward = { scope }; this.leaveRun(); }
    else return;
    cx.notify();
  }

  runAhead(cx) {
    const to = this.runForward, goal = to && (this.goalDoc?.goals ?? []).find((g) => g.id === to.scope);
    if (!goal) return;
    this.runForward = null;
    if (shared(GOAL_SCOPE) !== goal.id) this.enterRun(goal, to.task);
    if (to.task) this.resetRun(to.task);
    cx.notify();
  }

  // Keys of the open run or task; true when the key was theirs.
  runKey(e, cx) {
    const scope = this.goalProjection?.scope, task = this.shownTask();
    if (this.runCompare) {
      if (e.key === "?") return false;
      if (e.key === "escape") this.leaveCompare();
      return e.key !== "tab";
    }
    if (task) {
      if (e.key === "?") return false;
      const waiting = (task.state === "needs_you" || Boolean(task.pr)) && !this.runBusy;
      if (e.key === "escape") {
        if (this.acceptIntent) this.acceptIntent = null;
        else this.leaveTask();
      } else if (waiting && e.key === "a") this.acceptStep(task, cx, false);
      else if (waiting && e.key === "enter" && this.acceptIntent) this.acceptStep(task, cx);
      else {
        const armed = this.acceptIntent;
        this.acceptIntent = null;
        if (waiting && e.key === "r") this.askRunChanges(task, cx);
        else if (e.key === "d") this.seeDiff(task);
        else if (e.key === "c" && canCompare(task)) this.openCompare(task);
        else {
          // Other keys, Tab among them, keep their default once Accept is disarmed.
          if (armed) cx.notify();
          return false;
        }
      }
      return true;
    }
    if (e.key === "n") { openGoal(); return true; }
    if (!scope) {
      const goal = this.sel?.startsWith("goal-") ? (this.goalDoc?.goals ?? []).find((g) => `goal-${g.id}` === this.sel) : null, closed = goal && goalState(goal) === "completed";
      if (!goal) return false;
      if (e.key === "e") openGoal(goal.id);
      else if (e.key === "p" || e.key === "w") openWorkflow(goal.id);
      else if (e.key === "c" && !closed) { this.confirmClose = goal.id; cx.notify(); }
      else if (e.key === "a" && closed) this.archiveRuns([goal], cx);
      else return false;
      return true;
    }
    const at = this.runBucket(scope).all.find((item) => `task-${item.id}` === this.sel), waits = at?.state === "needs_you";
    if (this.runPicked.length && e.key === "enter") this.acceptPicked(scope, cx);
    else if (this.runPicked.length && e.key === "escape") this.runPicked = [];
    else if (e.key === "X" || (e.key === "x" && e.modifiers?.shift)) this.pickRepository(scope, waits ? at : this.runBucket(scope).me[0]);
    else if (e.key === "x") { if (waits) this.togglePick(at); }
    else if (e.key === "c" && at && canCompare(at)) this.openCompare(at);
    else if (e.key === "escape" || e.key === "f") this.leaveRun();
    else if (e.key === "w") openWorkflow(scope.id);
    else if (e.key === "e") openGoal(scope.id);
    else return false;
    return true;
  }

  runAction(t, entry, id, { inRow = false, fill = oneFill() } = {}) {
    const { goal, action } = entry;
    const act = { review: (cx) => this.openRun(goal, cx), why: (cx) => this.openRun(goal, cx, action.taskId), open: (cx) => this.openRun(goal, cx),
      decide: () => openGoal(goal.id, null, "decision"), changes: () => this.showRunReviews(goal), plan: () => openWorkflow(goal.id),
      "retry-reviewer": (cx) => this.retryReviewer((this.workflowTasks ?? []).find((task) => task.id === action.taskId), cx),
      trust: (cx) => {
        if (this.trustBusy) return;
        this.trustBusy = true; this.runError = null; cx.notify();
        cx.spawn(async (cx) => {
          try { await answerTrust(action.trust); } catch (error) { this.runError = String(error?.message ?? error); }
          finally { this.trustBusy = false; if (!taskBag(this).closed) cx.notify(); }
        });
      } }[action.kind];
    return button(t, id, action.label, act, { inRow, kind: fill(["review", "why", "decide", "trust", "retry-reviewer"].includes(action.kind) ? "go" : "outline"),
      ...(action.kind === "retry-reviewer" ? { disabled: Boolean(this.runBusy) } : {}),
      ...(action.kind === "trust" ? { disabled: Boolean(this.trustBusy), tip: "Answers yes in the agent's tab: it may then read, edit and run files in the run's worktree" } : {}) });
  }

  runTools(t, goal) {
    return [
      button(t, `goal-edit-${goal.id}`, [keycap(t, "e"), "Edit"], () => openGoal(goal.id), { kind: "ghost", size: "sm" }),
      ...(goalState(goal) !== "completed" ? [button(t, `goal-close-${goal.id}`, [keycap(t, "c"), "Close"], (cx) => { this.confirmClose = goal.id; cx.notify(); },
        { kind: "ghost", size: "sm", disabled: Boolean(this.closingRun), tip: "Cancel open tasks and close this run" })] : []),
      button(t, `goal-window-${goal.id}`, [keycap(t, "p"), "Plan"], () => openWorkflow(goal.id), { kind: "ghost", size: "sm", tip: "Plan or add tasks in the run window" }),
    ];
  }

  // What the header shows for the list, a run or a task: [left, right].
  runsHeader(t) {
    const scope = this.goalProjection.scope, task = this.shownTask();
    const title = (id, words) => div().id(id).flex_1().min_w(0).truncate().text_size(13).font_semibold().tooltip(words).child(words);
    const back = (id, label, leave) => button(t, id, `‹ ${label}`, (cx) => { leave(); this.h.focus(); cx.notify(); }, { kind: "ghost", size: "sm", tip: "Esc" });
    const compared = scope && this.runCompare ? this.runBucket(scope).all.find((item) => item.id === this.runCompare) : null;
    if (compared) return [[back("compare-back", task ? "Task" : "Tasks", () => this.leaveCompare()), title("compare-title", compared.title),
      div().id("compare-attempts").flex_none().text_size(11).text_color(t.muted).child(tookWords(compared))], []];
    if (task) return [[back("task-back", "Tasks", () => this.leaveTask()), title("task-title", task.pr ? reviewTitle(task.pr) : task.title)], []];
    if (scope) return [[back("runs-back", "Runs", () => this.leaveRun()), title("run-title", scope.title)], this.runTools(t, scope)];
    return [[div().id("runs-title").pl(8).flex_1().text_size(13).font_semibold().child("Runs")],
    [button(t, "goal-new", [keycap(t, "n"), "New run"], () => openGoal(), { size: "sm", tip: "New run · n" })]];
  }

  runsLegend(t, runs) {
    const open = runs.filter((entry) => !entry.closed);
    return legend(t, "runs-legend", LEGEND.map((turn) => ({ turn, n: open.filter((entry) => entry.group === turn).length })));
  }

  runsKeys(t) {
    const help = [["?"], "keys"], task = this.shownTask(), scope = this.goalProjection.scope;
    const compare = (item) => (item && canCompare(item) ? [[["c"], "compare"]] : []);
    if (this.runCompare) return keyBar(t, "list-keys", [[["esc"], "back"]], help);
    if (task) return keyBar(t, "list-keys", [...(task.state === "needs_you" ? [[["a", "enter"], task.pr ? "done" : "accept"], ...(task.pr ? [] : [[["r"], "changes"]])] : []), [["d"], "diff"], ...compare(task), [["esc"], "tasks"]], help);
    if (scope && this.runPicked.length) return this.batchBar(t, scope);
    if (scope) return keyBar(t, "list-keys", [[["j", "k"], "move"], [["enter"], "open the task"],
      ...compare(this.runBucket(scope).all.find((item) => `task-${item.id}` === this.sel)), [["esc"], "runs"]], help);
    const picked = this.sel?.startsWith("goal-") ? (this.goalDoc?.goals ?? []).find((g) => `goal-${g.id}` === this.sel) : null;
    if (picked) return keyBar(t, "list-keys", [[["j", "k"], "move"], [["enter"], "open"], [["e"], "edit"],
      ...(goalState(picked) === "completed" ? [[["a"], "archive"]] : [[["c"], "close"]]), [["p"], "plan"]], help);
    return this.listKeys(t, "runs");
  }

  runsBody(t, runs) {
    const scope = this.goalProjection.scope, entry = scope && runs.find((item) => item.goal.id === scope.id), task = this.shownTask();
    const errors = [this.goalsError ? runLine(this.goalsError, t, true) : null, this.runCloseError ? runLine(this.runCloseError, t, true) : null,
      this.runError ? runLine(this.runError, t, true).id("run-error").role("alert") : null,
      this.runNotice ? runLine(this.runNotice, t).id("run-notice").role("status") : null].filter(Boolean);
    const compared = entry && this.runCompare ? this.runBucket(entry.goal).all.find((item) => item.id === this.runCompare) : null;
    if (compared) return [...errors, ...this.compareView(t, compared)];
    if (entry && task) return [...errors, ...this.taskDetail(t, entry.goal, task)];
    if (entry) return [...errors, ...this.runView(t, entry)];
    return [...errors, ...this.runsGlance(t, runs)];
  }

  runsGlance(t, runs) {
    const tree = this.runTree(runs), open = tree.open.flatMap((g) => g.rows.map((r) => r.entry)), closed = tree.closed.map((r) => r.entry);
    const seen = ({ entry }) => !this.hiddenIds.has(`goal-${entry.goal.id}`);
    // A child run sits under the run it came from, indented.
    const draw = ({ entry, depth }) => (depth ? div().pl(18).child(this.runCard(t, entry, true)) : this.runCard(t, entry));
    const target = runs.find((entry) => `goal-${entry.goal.id}` === this.sel) ?? open[0];
    return [
      ...tree.open.flatMap(({ group, label, rows }) => {
        const shown = rows.filter(seen);
        return shown.length ? [legHeader(t, `runs-leg-${group}`, label, rows.filter((r) => !r.depth).length, { me: group === "me" }), ...joined(t, shown.map(draw))] : [];
      }),
      ...(!runs.length ? [calmLine(t, "runs-empty", "No runs yet")] : []),
      ...(closed.length ? [foldRow(this, t, "runs-closed-fold", "runs-closed", `${closed.length} older finished ${closed.length === 1 ? "run" : "runs"}`, { gap: true })] : []),
      ...(this.expanded["runs-closed"] ? joined(t, tree.closed.filter(seen).map(draw)) : []),
      ...(this.expanded["runs-closed"] && closed.length > 1 ? [h_flex().px(8).pt(4).child(button(t, "runs-archive-all", this.archivingRuns ? "Archiving…" : `Archive all ${closed.length}`,
        (cx) => this.archiveRuns(closed.map((entry) => entry.goal), cx), { size: "sm", disabled: Boolean(this.archivingRuns), tip: "Files every closed run away; their history stays in the runs archive" }))] : []),
      ...this.setupsFold(t, target),
      ...this.archiveFold(t),
    ];
  }

  loadArchive(cx, force = false) {
    if (this.archiveLoading || (this.archivedRuns && !force)) return;
    this.archiveLoading = true;
    cx.notify();
    taskBag(this).replace("archive", cx.spawn(async (cx) => {
      try {
        // exec returns at most 8 MiB: newest months first, each read from its end, where appends land.
        const dir = `${appHome()}/relevo-workflow/archive`;
        const ls = await exec("ls", ["-1", dir]).catch(() => null);
        const months = archiveMonthFiles(ls?.stdout);
        const chunks = [];
        for (let i = 0, budget = ARCHIVE_BUDGET; i < months.length && budget > 0; i++) {
          const r = await exec("tail", ["-c", String(Math.min(ARCHIVE_CHUNK, budget)), `${dir}/${months[i]}`]).catch(() => null);
          if (r?.code !== 0) continue;
          chunks.unshift(r.stdout ?? "");
          budget -= r.stdout?.length ?? 0;
        }
        if (taskBag(this).closed) return;
        this.archivedRuns = parseArchiveLines(chunks.join("\n"));
      } catch {
        this.archivedRuns = [];
      } finally {
        this.archiveLoading = false;
        if (!taskBag(this).closed) cx.notify();
      }
    }));
  }

  archiveFold(t) {
    const open = Boolean(this.expanded["runs-archive"]);
    const all = this.archivedRuns ?? [];
    const shown = filterArchive(all, this.archiveQuery?.value() ?? "");
    const label = this.archivedRuns ? `Archive · ${all.length}` : "Archive";
    return [
      h_flex().id("runs-archive-fold").h(28).px(8).gap(6).items_center().mt(8).cursor_pointer().rounded(6)
        .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
        .on_click((_e, cx) => {
          this.expanded["runs-archive"] = !open;
          if (!open) this.loadArchive(cx);
          else cx.notify();
        })
        .child(icon(open ? "chevron-down" : "chevron-right", t.dim, 11))
        .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.muted).child(label))
        .when(open, (el) => el.child(button(t, "runs-archive-refresh", [icon("refresh")], (cx) => this.loadArchive(cx, true),
          { kind: "ghost", size: "sm", disabled: Boolean(this.archiveLoading), tip: "Reload archive" }))),
      ...(open ? [
        this.archiveQuery ? h_flex().id("runs-archive-search").h(26).mx(8).my(2).px(8).gap(6).items_center().rounded(6)
          .border_1().border_color(t.border).bg(t.background)
          .child(icon("search", t.dim, 11))
          .child(div().flex_1().min_w(0).child(Input.new(this.archiveQuery).id("runs-archive-query").h_full())) : null,
        ...(this.archiveLoading ? skeletonRows(t, "archive-loading", [[150, 60], [110, 80], [170, 50]]).map((el) => el.px(12))
          : !shown.length ? [runLine(all.length ? "No matching archived runs" : "No archived runs yet", t)]
            : shown.slice(0, 40).map((item) => h_flex().id(`archive-row-${item.id}`).min_h(28).px(12).py(3).gap(6).items_center().rounded(6)
              .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
              .child(v_flex().flex_1().min_w(0).gap(1)
                .child(div().truncate().text_size(13).text_color(t.foreground).tooltip(item.title).child(item.title))
                .child(div().truncate().text_size(11).text_color(t.dim)
                  .child([item.repo, item.state, item.attempts ? `${item.attempts} ${item.attempts === 1 ? "try" : "tries"}` : null, item.archivedAt ? ago(Date.parse(item.archivedAt) / 1000) : null].filter(Boolean).join(" · "))))
              .when(Boolean(item.pr), (el) => el.child(button(t, `archive-pr-${item.id}`, "PR", () => openUrl(item.pr), { kind: "ghost", size: "sm", tip: item.pr }))))),
      ].filter(Boolean) : []),
    ];
  }

  closedActions(t, goal) {
    const busy = Boolean(this.archivingRuns);
    if (this.confirmDelete === goal.id) return h_flex().gap(5).items_center()
      .child(div().text_size(11).text_color(t.blocked).child("Delete it and its worktrees?"))
      .child(button(t, `goal-delete-no-${goal.id}`, "Keep", (cx) => { this.confirmDelete = null; cx.notify(); }, { size: "sm", inRow: true, disabled: busy }))
      .child(button(t, `goal-delete-yes-${goal.id}`, "Delete", (cx) => this.archiveRuns([goal], cx, { remove: true }), { size: "sm", inRow: true, kind: "danger", disabled: busy }));
    return h_flex().gap(5)
      .child(button(t, `goal-archive-${goal.id}`, "Archive", (cx) => this.archiveRuns([goal], cx), { size: "sm", inRow: true, disabled: busy, tip: "A · files it away; its history stays in the runs archive" }))
      .child(button(t, `goal-delete-${goal.id}`, "Delete", (cx) => { this.confirmDelete = goal.id; cx.notify(); }, { size: "sm", inRow: true, kind: "ghost", disabled: busy, tip: "Also removes its worktrees, unless one has uncommitted work" }));
  }

  // A run answers three questions: what it is, what it does or wants now, and what it shipped.
  runCard(t, entry, child = false) {
    const { goal, shipped, hot } = entry, id = `goal-${goal.id}`, sel = this.selected(id), launch = this.liveLaunch(goal.id);
    // One filled button in the row: its action's, drawn first, else the close confirmation's.
    const fill = oneFill();
    const answer = (key, label, value, tone) => runLabelled(t, `${key}-${goal.id}`, label,
      div().flex_1().min_w(0).truncate().text_size(13).text_color(tone).tooltip(value).child(value));
    return row(t, id, {
      // A click selects, showing Edit, Close and Plan; a second click, or Enter, opens it.
      turn: entry.turn, title: child ? `↳ ${goal.title}` : goal.title, selected: sel, onSelect: (cx) => { if (sel) this.openRun(goal, cx); else { this.select(id); this.clicked = true; this.h.focus(); cx.notify(); } },
      lines: [answer("goal-now", "Now", entry.now, hot ? t.blocked : t.foreground),
        // A run starting shows its steps instead of what it shipped.
        ...(launch?.steps ? [div().pl(LANE).pr(8).py(2).child(launchStepsView(t, `launch-${goal.id}`, launch.steps))]
          : [answer("goal-shipped", "Shipped", shipped.text, shipped.any ? t.foreground : t.muted)])],
      // A finished run is closed from its row: it then folds into the older finished runs, which archive or delete.
      action: entry.closed ? this.closedActions(t, goal)
        : entry.group === "ready" && goalState(goal) !== "completed" && !this.openTasks(goal.id).length
        ? button(t, `goal-close-row-${goal.id}`, this.closingRun === goal.id ? "Closing…" : "Close", (cx) => this.closeRun(goal, cx),
          { size: "sm", inRow: true, disabled: Boolean(this.closingRun), tip: "Nothing is left open: this files it under older finished runs" })
        : entry.group !== "flight" || sel ? this.runAction(t, entry, `goal-action-${goal.id}`, { inRow: true, fill }) : null,
      below: sel ? [h_flex().gap(5).children(this.runTools(t, goal)), this.confirmClose === goal.id ? this.closeConfirm(t, goal, fill("solid")) : null].filter(Boolean) : null,
    });
  }

  runView(t, entry) {
    const { goal } = entry, bucket = this.runBucket(goal), tasks = bucket.all, summary = runSummary(bucket), outside = this.goalProjection.outsideBlockers;
    const progress = runProgress(goal.id, tasks, this.workflowEngine, this.workflowError);
    const rest = [...bucket.open, ...bucket.done];
    const rows = (list) => joined(t, list.filter((task) => isLeadTask(tasks, task)).map((task) => (task.pr ? this.deepRow(t, goal, task, tasks) : this.taskRow(t, goal, task))));
    const group = (turn, label) => {
      const shown = rows(bucket[turn]);
      return shown.length ? [legHeader(t, `run-leg-${turn}`, label, bucket[turn].length, { me: turn !== "flight", after: turn === "me" ? this.pickHint(t, goal) : [] }), ...shown] : [];
    };
    const now = (id) => h_flex().id(id).px(8).pb(4).gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(13).text_color(entry.hot ? t.blocked : t.muted).child(entry.now))
      .when(entry.action.kind !== "open", (el) => el.child(this.runAction(t, entry, `run-action-${goal.id}`)));
    return [
      ...(this.confirmClose === goal.id ? [div().px(8).child(this.closeConfirm(t, goal))] : []),
      ...(outside > 0 ? [runLine(`${outside} need attention elsewhere`, t, true)] : []),
      tasks.length ? v_flex().id("run-meta-compact").px(8).pb(4).gap(2)
        .child(h_flex().id("run-summary").flex_wrap().gap(5).text_size(11).text_color(t.muted)
          .child(div().child(summary.head))
          .children(summary.parts.map((part, i) => div().when(part.hot, (el) => el.font_semibold().text_color(t.blocked)).child(i ? `· ${part.text}` : part.text))))
        .child(this.runCost(t, entry))
        .when(Boolean(progress), (el) => el.child(div().id(`goal-progress-${goal.id}`).text_size(11).text_color(t.dim).truncate().tooltip(progress).child(progress)))
        : now("run-summary"),
      ...(tasks.length && entry.action.kind === "trust" ? [now("run-trust")] : []),
      ...(this.workflowError ? [runLine(this.workflowError, t, true)] : []),
      ...group("me", "Needs me"), ...group("stuck", "Stuck"), ...group("flight", "In flight"),
      ...(rest.length ? [foldRow(this, t, "run-rest-fold", REST, `${bucket.open.length} not started · ${bucket.done.length} done`, { gap: true })] : []),
      ...(rest.length ? [foldBody(this, REST, () => rows(rest))] : []),
    ];
  }

  deepRow(t, goal, lead, tasks) {
    const reviews = tasks.filter((x) => x.pr?.url === lead.pr.url), id = `task-${lead.id}`, turn = taskTurn(lead), at = taskAt(lead);
    const open = (cx) => { this.resetRun(lead.id); this.h.focus(); cx.notify(); };
    const left = verdicts(reviews).filter((v) => v.state === "working").length, found = mergedFindings(reviews);
    const reason = left ? `${reviews.length - left} of ${reviews.length} reviewers done` : found.length ? counted(found) : "no findings";
    return this.item(t, id, {
      turn: turn === "done" ? "ready" : turn, kind: "relay", title: reviewTitle(lead.pr), reason, age: at ? ago(at, true) : null, tip: lead.pr.url,
      main: ["me", "stuck"].includes(turn) ? { id: `task-review-${lead.id}`, label: "Review", run: open, kind: "go" } : { id: `task-open-${lead.id}`, label: "Open", run: open },
      lines: () => (turn === "stuck" ? this.stuckLines(t, goal, lead) : []), actions: [],
    });
  }

  taskRow(t, goal, task) {
    const turn = taskTurn(task), id = `task-${task.id}`, at = taskAt(task);
    const open = (cx) => { this.resetRun(task.id); this.h.focus(); cx.notify(); };
    const picking = turn === "me" && this.runPicked.length > 0;
    const main = picking ? { el: this.pickBox(t, task) } : turn === "me" ? { id: `task-review-${task.id}`, label: "Review", run: open, kind: "go" }
      : turn === "stuck" ? { id: `task-why-${task.id}`, label: "See why", run: (cx) => { this.select(id); this.clicked = true; this.h.focus(); cx.notify(); } } : null;
    return this.item(t, id, {
      turn: turn === "done" ? (task.state === "accepted" ? "ready" : "old") : turn, kind: "relay", title: task.title, reason: picking ? this.thenReason(task, goal) : taskReason(task),
      age: at ? ago(at, true) : null, tip: task.title, main,
      lines: () => [...this.attemptLines(t, task), ...(turn === "stuck" ? this.stuckLines(t, goal, task) : [])],
      actions: [turn === "me" ? null : { id: `task-open-${task.id}`, label: "Open", run: open, tip: "Who did what on this task" },
        canCompare(task) ? { el: this.compareButton(t, task, `task-compare-${task.id}`) } : null].filter(Boolean),
    });
  }

  compareButton(t, task, id) {
    return button(t, id, [keycap(t, "c"), "Compare attempts"], (cx) => { this.openCompare(task); this.h.focus(); cx.notify(); }, { kind: "ghost" });
  }
}
