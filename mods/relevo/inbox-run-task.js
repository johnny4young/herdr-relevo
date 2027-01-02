import { div } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextView } from "gpui-base";
import { agents, notify, panes, run, setShared, terminals } from "herdr";
import { agentMarkdown } from "./lib/agent-markdown.js";
import { runtimeCommand } from "./runtime-cli.js";
import { button, icon, keycap, meTint, oneFill, openUrl, plusMinus, runLabelled, runLine, skeletonRows } from "./ui.js";
import { openReview } from "./review.js";
import { OPENING_LABEL } from "./run-launch.js";
import { workflowCommand } from "./inbox-goals.js";
import { openWorkflow, RUN_FOLLOW_UP } from "./workflow-window.js";
import { ago } from "./lib/time.js";
import { linkedDecision } from "./lib/goal-workflow.js";
import { decideGuard, decidePayload, armAccept, acceptArmed } from "./lib/workflow-navigation.js";
import * as config from "./config.js";
import { deepReviewNotice, dropReviewTrees, fixFindings, postDraftReview } from "./deep-review.js";
import { leftoverCloses } from "./lib/agent-wait.js";
import { deepReviewView, fixChecklistView, fixGlanceView, notesView } from "./deep-review-view.js";
import { caption } from "./workflow-labels.js";
import { fixChecklist, fixOutcome, fixRequest, mergedFindings, reviewAdvice } from "./lib/deep-review.js";
import { changesPlan, taskTurn, taskReason, stuckFindings, followUpAvailable, canTryAgain, taskLegs,
  taskSummary, taskNotes, finishedAgents, statusWords } from "./lib/run-panel.js";
import { canCompare, diffFiles } from "./lib/run-compare.js";
import { reviewerOpenFailed, reviewerOpening } from "./lib/engine.js";
import { taskBag } from "./lib/tasks.js";
import { OPENING_MS, acceptButton, acceptEffectText, decideNotice, decisionLeavesTask, firstDocPreviewFile,
  fixesOfReviews, isSafeDocRelPath, reviewOpenAskKey, taskDiffKey, toggleFindingPicks } from "./lib/run-views.js";

const WHY_LINES = 4, FILE_LINES = 8;
// An acceptance is one process that goes on if the panel closes; Herdr ends it at this limit, past the process's own.
const ACCEPT_MS = 300000;
// What a step of a task is, as the lane glyph of its row.
const LEG_MARK = { ok: ["check", "done"], bad: ["warn", "blocked"], run: [null, "working"], you: [null, "accent"], wait: [null, "dim"] };

// Task detail, decisions, diff/doc preview, deep-review actions, and agent lifecycle for Runs. Mixed into Inbox.
export class RunTaskViews {
  // A command's answer carries the new state; keep it so the panel doesn't wait for the next read.
  takeDoc(response) {
    if (!Array.isArray(response.doc?.tasks)) return;
    this.workflowTasks = response.doc.tasks;
    this.closeDoneAgents(this.workflowTasks);
    this.workflowEngine = response.doc.engine ?? this.workflowEngine;
  }

  // The run window's guard and command: only the revision on screen, only while it still waits.
  decideRun(task, outcome, cx, text = "") {
    if (this.runBusy || this.workflowError || !decideGuard(task, this.workflowTasks)) return;
    if (outcome === "changes" && !text.trim()) return;
    this.acceptIntent = null; this.runBusy = true; this.runError = null; cx.notify();
    // A run that fixes a pull request goes onto it with the same click, in the same command.
    const push = outcome === "accept" && Boolean(task.worktree?.prHead);
    cx.spawn(async (cx) => {
      try {
        const response = await workflowCommand({ ...decidePayload(task, outcome, text, { draft: config.RUN_DRAFT_PR !== false }), ...(push ? { push } : {}) }, push ? { timeout: ACCEPT_MS } : undefined);
        this.takeDoc(response);
        if (outcome === "accept" && task.reviewSource) await dropReviewTrees([task]);
        const kept = outcome === "accept" && Boolean(task.worktree);
        const { pushError } = response.result ?? {};
        this.runNotice = decideNotice(task, outcome, response.result);
        if (pushError) this.runError = `Not pushed: ${pushError}`;
        // What was typed or marked on another task stays.
        if (this.runChangeOf === task.id) this.runChange.set_value("");
        this.runChangeFor = null;
        if (this.fixPicks?.taskId === task.id) this.fixPicks = null;
        if (this.fixNoteOf === task.id) this.fixNote.set_value("");
        // A pull request fix leaves once its push lands; a draft PR run once its PR is open.
        const done = decisionLeavesTask(task, outcome, response.result);
        if (this.runTask === task.id && !(done && this.backToRuns(task.goalId)) && !kept) {
          this.runTask = null; this.runAt = this.runPlace();
          const next = this.orderedTasks({ id: task.goalId }, false).find((item) => item.id !== task.id);
          this.sel = next ? `task-${next.id}` : null;
        }
      } catch (e) { this.runError = `Action needs attention: ${e.message ?? e}`; }
      this.runBusy = false;
      this.loadGoals(cx);
      this.h.focus(); cx.notify();
    });
  }

  // The accepted commit onto the pull request the run fixes; refused, not forced, when that branch moved.
  pushRun(task, cx) {
    if (this.runBusy) return;
    this.runBusy = true; this.runError = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.takeDoc(await workflowCommand({ action: "worktree-push", taskId: task.id }, { timeout: ACCEPT_MS }));
        this.runNotice = `Pushed to ${task.worktree.prHead}. The pull request's checks run again on GitHub.`;
        if (this.runTask === task.id) this.backToRuns(task.goalId);
      } catch (e) { this.runError = `Not pushed: ${e.message ?? e}`; }
      this.runBusy = false;
      cx.notify();
    });
  }

  // A, or a click, arms the acceptance of the revision on screen; only Enter, or a second click, confirms it.
  acceptStep(task, cx, confirm = true) {
    if (task.pr) return this.finishStep(task, cx, confirm);
    if (this.runBusy || task.state !== "needs_you") return;
    if (confirm && acceptArmed(this.acceptIntent, task)) return this.decideRun(task, "accept", cx);
    this.acceptIntent = armAccept(task);
    cx.notify();
  }

  // Done on a deep review closes every reviewer's part: a verdict is accepted, anything else cancelled.
  finishStep(task, cx, confirm = true) {
    if (this.runBusy) return;
    if (!confirm || !acceptArmed(this.acceptIntent, task)) { this.acceptIntent = armAccept(task); cx.notify(); return; }
    this.acceptIntent = null;
    this.closeReview(task, cx, "Deep review closed.");
  }

  // Its findings are handled (posted, handed to a fix run, or done with): no reviewer part stays open, and its
  // worktrees go.
  closeReview(task, cx, notice, then = null) {
    if (this.runBusy) return;
    const reviews = this.reviewsOf(task).filter((x) => !["accepted", "cancelled"].includes(x.state));
    this.runBusy = true; this.runError = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        for (const r of reviews) {
          this.takeDoc(await workflowCommand(r.state === "needs_you" ? decidePayload(r, "accept", "", { draft: false }) : { action: "cancel", taskId: r.id }));
        }
        await dropReviewTrees(this.reviewsOf(task));
        this.runNotice = notice;
        this.runTask = null; this.runAt = this.runPlace(); this.sel = null;
      } catch (e) { this.runError = `Action needs attention: ${e.message ?? e}`; }
      this.runBusy = false;
      if (!taskBag(this).closed) cx.notify();
      then?.();
    });
  }

  // Their report is in Runs: the tab of an agent whose part is over goes, unless it is working on something.
  closeDoneAgents(tasks) {
    for (const address of finishedAgents(tasks ?? [])) this.closeAgent(address);
    // What a failed opening left goes once its task no longer waits on it.
    for (const task of tasks ?? []) if (task.reviewerLeft && !reviewerOpenFailed(task)) this.closeOpening(task.reviewerLeft, task);
  }

  closeAgent(address) {
    this.closedAgents ??= new Set();
    if (this.closedAgents.has(address) || agents().find((a) => a.address === address)?.status === "working") return;
    const pane = panes().find((p) => p.terminal === address)?.pane;
    if (!pane) return;
    this.closedAgents.add(address);
    run("pane.close", { pane });
  }

  // Only the terminal that opening made.
  closeOpening(mark, task) {
    const k = terminals().find((x) => x.labels?.[OPENING_LABEL] === mark);
    if (leftoverCloses(k, task, this.workflowTasks)) this.closeAgent(k.address);
  }

  // A fix run measured against the deep review it came from; null when it came from none.
  fixOutcomeOf(task) {
    const reviews = task.worktree?.prUrl ? (this.workflowTasks ?? []).filter((x) => x.pr?.url === task.worktree.prUrl) : [];
    const findings = mergedFindings(reviews);
    if (!findings.length) return null;
    const d = this.taskDiff?.taskId === task.id ? this.taskDiff : null;
    return fixOutcome(findings, task, d?.result ? diffFiles(d.result).list.map((f) => f.path) : []);
  }

  fixSummary(t, task, ui, outcome) {
    if (outcome) return [div().px(8).pb(8).child(fixGlanceView(t, "task-fix-outcome", outcome, ui))];
    const list = fixChecklist(task);
    return list ? [div().px(8).pb(6).child(fixChecklistView(t, "task-checklist", list))] : [];
  }

  // A run that opens its reviewer late: when its writing is done and checked, one process opens it (runtime/open-reviewer.mjs),
  // whoever asks. Each opening is asked for once: a failure is saved in the task, and waits for Try again.
  openPendingReviewers(tasks, cx) {
    if (taskBag(this).closed) return;
    this.openings ??= new Map();
    for (const task of tasks ?? []) {
      // Another panel's process has it, or left it behind: the coordinator knows which, so it is asked once about each.
      const opening = reviewerOpening(task), asked = reviewOpenAskKey(task, opening);
      const last = this.openings.get(task.id);
      if (!task.reviewLater || task.reviewer || task.state !== "needs_review" || task.reviewerOpenError || last?.live || last?.asked === asked) continue;
      const mine = { asked, live: true };
      this.openings.set(task.id, mine);
      const follow = taskBag(this).track(cx.timer.every(1500, (cx) => this.loadGoals(cx)));
      cx.spawn(async (cx) => {
        let result, doc;
        // One that ended without an answer is asked for once more: the next takes over what it left.
        for (let tries = 0; tries < 2 && !doc; tries++) {
          try { ({ result, doc } = await workflowCommand({ action: "open-reviewer", taskId: task.id, opening }, { timeout: OPENING_MS })); }
          catch (error) { result = { status: "unsaved", error: String(error?.message ?? error) }; }
        }
        follow.cancel();
        mine.live = false;
        // Not saved, it opens again when the run state next moves.
        if (result.status === "unsaved") this.openings.delete(task.id);
        if (doc) this.takeDoc({ doc });
        if (result.error) notify({ title: result.status === "opened" ? "The reviewer opened, but its review did not start" : "The reviewer did not open", body: result.error, level: "error" });
        if (result.status === "stale") this.openPendingReviewers(this.workflowTasks, cx);
        cx.notify();
      });
    }
  }

  retryReviewer(task, cx) {
    if (!task || this.runBusy) return;
    this.runBusy = true; this.runError = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.takeDoc(await workflowCommand({ action: "retry-reviewer-open", taskId: task.id }));
        this.openPendingReviewers(this.workflowTasks, cx);
      } catch (error) { this.runError = String(error?.message ?? error); }
      this.runBusy = false;
      if (!taskBag(this).closed) cx.notify();
    });
  }

  retryReviewerButton(t, task, id, kind = "go") {
    return button(t, id, "Try again", (cx) => this.retryReviewer(task, cx), { kind, disabled: Boolean(this.runBusy) });
  }

  followUpButton(t, goal, task, id) {
    return button(t, id, "Prepare a follow-up", () => openWorkflow(goal.id, task.id, { followUp: "blocked" }),
      { tip: "Opens a new task with the findings in the run window; nothing is sent until you start it" });
  }

  reviewsOf(task) {
    return (this.workflowTasks ?? []).filter((x) => x.goalId === task.goalId && x.pr?.url === task.pr?.url);
  }

  // Findings marked with Ask to fix, kept while the task waits on this same revision.
  picksOf(task) {
    const p = this.fixPicks;
    return p && p.taskId === task.id && p.revision === task.revision && (task.state === "needs_you" || canTryAgain(task)) ? p.items : new Map();
  }

  // Marks the findings, or unmarks them when every one is marked already.
  togglePicks(task, list, cx) {
    const items = toggleFindingPicks(this.picksOf(task), list);
    this.fixPicks = items.size ? { taskId: task.id, revision: task.revision, items } : null;
    cx.notify();
  }

  clearPicks() {
    this.fixPicks = null; this.fixNote.set_value("");
  }

  // The fields whose text can still be sent on the task it was typed for, also while another is on screen.
  runTexts() {
    const task = (id) => this.workflowTasks?.find((item) => item.id === id), asked = task(this.runChangeOf), noted = task(this.fixNoteOf);
    return [asked?.state === "needs_you" && this.runChange, noted && (this.picksOf(noted).size > 0 || canTryAgain(noted)) && this.fixNote];
  }

  askRunChanges(task, cx) {
    if (task.pr) return;
    this.runChangeFor = this.runChangeOf = task.id; this.acceptIntent = null;
    cx.notify();
    taskBag(this).replace("run-change-focus", cx.timer.after(30, () => { if (!taskBag(this).closed && this.runChangeFor === task.id) this.runChange.focus(); }));
  }

  cancelRunChanges() {
    this.runChange.set_value(""); this.runChangeFor = null;
    this.h.focus();
  }

  // With no attempts left the words go to a new task, prepared in the run window for the person to start.
  // `picked`: sent from the marked findings, whose details go under the person's own words.
  sendRunChanges(cx, picked = false) {
    const task = this.shownTask();
    if (picked && task && canTryAgain(task)) return this.tryAgain(cx);
    if (!task || task.state !== "needs_you" || this.runBusy || (!picked && task.id !== this.runChangeFor)) return;
    const picks = [...this.picksOf(task).values()], words = (picked ? this.fixNote : this.runChange).value().trim();
    const text = picks.length ? fixRequest(picks, words) : words;
    if (!text) return;
    if (changesPlan(task).spent) {
      if (picks.length) this.clearPicks();
      this.runFollowUp = openWorkflow(task.goalId, task.id, { followUp: "changes", text });
      setShared(RUN_FOLLOW_UP, this.runFollowUp);
      this.runNotice = "Sent to the run window."; this.runError = null;
      cx.notify();
    } else this.decideRun(task, "changes", cx, text);
  }

  // The files a worktree run changed, read once per change it keeps: the accepted commit, the reviewed tree or a snapshot.
  loadTaskDiff(task, cx) {
    const key = taskDiffKey(task);
    if (!key || this.taskDiff?.key === key) return;
    this.taskDiff = { key, taskId: task.id, loading: true };
    taskBag(this).replace("task-diff", cx.spawn(async (cx) => {
      let next;
      try { next = { key, taskId: task.id, result: (await workflowCommand({ action: "task-diff", taskId: task.id })).result }; }
      catch (e) { next = { key, taskId: task.id, error: String(e.message ?? e) }; }
      if (taskBag(this).closed) return;
      if (this.taskDiff?.key === key) this.taskDiff = next;
      cx.notify();
    }));
  }

  // The run's change in the review pane beside the panel, on `file` when given; a run without one opens its window.
  seeDiff(task, file = null) {
    const d = this.taskDiff?.taskId === task.id ? this.taskDiff.result : null;
    if (!d) return openWorkflow(task.goalId, task.id, { tab: "Changes" });
    openReview(d.root, null, null, null, { from: d.fromCommit, to: d.toCommit, label: `${task.title} · ${task.state === "accepted" ? "as accepted" : "as reviewed"}`, ...(file ? { file } : {}) });
  }

  // The change itself, each file with its lines; a click opens that file in the diff.
  taskFiles(t, task) {
    const d = this.taskDiff?.taskId === task.id ? this.taskDiff : null;
    if (!d) return [];
    if (d.loading) return [v_flex().id("task-files-loading").role("status").accessibility_label("Reading the change").pt(10).children(skeletonRows(t, "task-file-loading", [[130, 40], [90, 40], [160, 40]], { h: 22 }))];
    if (d.error) return [runLine(d.error, t)];
    const files = diffFiles(d.result), shown = files.list.slice(0, FILE_LINES), more = files.more + files.list.length - shown.length;
    return this.taskFilesView(t, task, files, shown, more);
  }

  toggleDocPreview(task, relPath, cx) {
    if (this.docPreview?.taskId === task.id && this.docPreview?.path === relPath) {
      this.docPreview = null;
      cx.notify();
      return;
    }
    if (!task.worktree || !isSafeDocRelPath(relPath)) return;
    this.docPreview = { taskId: task.id, path: relPath, loading: true, text: null };
    cx.notify();
    taskBag(this).replace("doc-preview", cx.spawn(async (cx) => {
      // Read the exact blob from the reviewed git tree (rejects symlinks and unreviewed disk edits).
      const res = await runtimeCommand({ action: "task-file", taskId: task.id, path: relPath }).catch(() => null);
      if (taskBag(this).closed) return;
      let content = null;
      if (res?.code === 0) {
        try { content = JSON.parse(res.stdout || "{}")?.result?.content ?? null; } catch { content = null; }
      }
      if (this.docPreview?.taskId === task.id && this.docPreview?.path === relPath) {
        this.docPreview = { taskId: task.id, path: relPath, loading: false, text: content };
        cx.notify();
      }
    }));
  }

  taskFilesPreview(t, task, files) {
    const previewPath = firstDocPreviewFile(task, files);
    if (!previewPath) return null;
    const open = this.docPreview?.taskId === task.id && this.docPreview?.path === previewPath;
    return {
      button: button(t, "task-doc-preview", open ? "Hide preview" : "Preview doc", (cx) => this.toggleDocPreview(task, previewPath, cx),
        { kind: "ghost", size: "sm", tip: `Render ${previewPath}` }),
      body: open ? v_flex().id("task-doc-preview-body").w_full().min_w(0).p(10).mt(4).gap(6).rounded(8).bg(t.raised)
        .child(div().text_size(11).font_family("JetBrains Mono").text_color(t.dim).child(previewPath))
        .child(this.docPreview.loading ? div().text_size(11).text_color(t.muted).child("Loading…")
          : this.docPreview.text == null ? div().text_size(11).text_color(t.muted).child("Could not read file.")
            : TextView.markdown(`task-doc-md-${task.id}`, agentMarkdown(this.docPreview.text)).selectable(true).on_link_click(() => {}).w_full().text_size(13).text_color(t.foreground)) : null,
    };
  }

  taskFilesView(t, task, files, shown, more) {
    const preview = this.taskFilesPreview(t, task, files);
    return [v_flex().id("task-files").px(8).pt(10).gap(2)
      .child(h_flex().gap(6).items_center().pb(2)
        .child(div().text_size(11).font_semibold().text_color(t.muted).child(files.head)).children(plusMinus(t, files.added, files.removed))
        .child(div().flex_1())
        .when(Boolean(preview?.button), (el) => el.child(preview.button))
        .child(button(t, "task-diff", [keycap(t, "d"), "Review"], () => this.seeDiff(task),
          { kind: task.state === "needs_you" ? "solid" : "ghost", tip: task.worktree ? "Opens the change in the review pane beside the panel" : "Opens the run window on this task's result and diff" })))
      .children(shown.map((file, i) => h_flex().id(`task-file-${i}`).gap(6).items_center().cursor_pointer().rounded(4).hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
        .on_click(() => this.seeDiff(task, file.path))
        .child(div().flex_1().min_w(0).truncate().text_size(13).tooltip(file.path).child(file.path))
        .children(file.binary ? [div().flex_none().text_size(11).text_color(t.dim).child("binary")] : plusMinus(t, file.added, file.removed))))
      .when(more > 0, (el) => el.child(div().id("task-files-more").text_size(11).text_color(t.dim).child(`+${more} more in the diff`)))
      .when(Boolean(preview?.body), (el) => el.child(preview.body))];
  }

  dismissReview(task, cx) {
    if (this.runBusy) return;
    this.runBusy = true; cx.notify();
    cx.spawn(async (cx) => {
      try { this.takeDoc(await workflowCommand({ action: "cancel", taskId: task.id })); }
      catch (error) { this.runError = String(error?.message ?? error); }
      this.runBusy = false;
      if (!taskBag(this).closed) cx.notify();
    });
  }

  // Why a task is stuck, in the reviewer's words, and the one way on.
  // `detail`: in the task's own view, where its findings show as cards and Try again sits with the decision.
  stuckLines(t, goal, task, detail = false) {
    const retry = canTryAgain(task), openFailed = reviewerOpenFailed(task);
    if (detail && (retry || openFailed)) return [runLabelled(t, `task-why-text-${task.id}`, "Why", div().flex_1().min_w(0).text_size(13).child(stuckFindings(task)[0]), 40)];
    const findings = stuckFindings(task), more = findings.length - WHY_LINES;
    // A stuck PR review has nothing to retry into: it goes, and a new Deep review starts fresh.
    const next = task.pr ? button(t, `task-dismiss-${task.id}`, "Dismiss", (cx) => this.dismissReview(task, cx), { tip: "Cancels this reviewer's part; start Deep review again from the PR" })
      : openFailed ? this.retryReviewerButton(t, task, `task-retry-reviewer-${task.id}`, retry ? "outline" : "go")
      : followUpAvailable(task) ? this.followUpButton(t, goal, task, `task-follow-up-${task.id}`)
      : button(t, `task-retry-${task.id}`, "Retry in the run window", () => openWorkflow(goal.id, task.id), { tip: "It still has attempts left" });
    return [
      runLabelled(t, `task-why-text-${task.id}`, "Why", v_flex().flex_1().min_w(0).gap(2)
        .children(findings.slice(0, WHY_LINES).map((words) => div().min_w(0).text_size(13).child(words)))
        .when(more > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(`+${more} more in the run window`))), 40),
      runLabelled(t, `task-next-${task.id}`, "Next", h_flex().gap(5)
        .when(retry, (el) => el.child(button(t, `task-again-${task.id}`, "Try again…", () => this.resetRun(task.id),
          { kind: "solid", tip: "Opens the task: its findings, what to fix, then one more try in the same worktree" })))
        .child(next), 40),
    ];
  }

  // What Send will ask for: the count of marked findings, an optional note, Send and Clear.
  // `plan`: { head, hint, send, run(cx) }; Clear shows only while something is marked.
  picksBar(t, task, n, plan, kind = "solid") {
    return v_flex().id("task-picks").w_full().gap(6).p(8).rounded(6).bg(t.raised)
      .child(h_flex().gap(6).items_center().child(icon("check", t.done, 12))
        .child(div().flex_none().text_size(13).font_semibold().child(plan.head ?? `${n} to fix`))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(plan.hint)))
      .child(Textarea.new(this.fixNote).id("task-picks-note").w_full().min_w(0).accessibility_label("Anything else?")
        .h(40).px(7).rounded(5).border(1).border_color(t.border).bg(t.background))
      .child(h_flex().gap(6)
        .child(button(t, "task-picks-send", plan.send, (cx) => (plan.run ?? ((c) => this.sendRunChanges(c, true)))(cx), { kind, disabled: Boolean(this.runBusy), tip: "⌘Enter" }))
        .when(n > 0, (el) => el.child(button(t, "task-picks-clear", "Clear", (cx) => { this.clearPicks(); cx.notify(); }, { kind: "ghost", disabled: Boolean(this.runBusy) }))));
  }

  // A stuck run, once more in place: the marked findings, or every one when none is marked, and the note.
  tryAgain(cx) {
    const task = this.shownTask();
    if (!task || !canTryAgain(task) || this.runBusy) return;
    const picks = [...this.picksOf(task).values()], findings = picks.length ? picks : taskNotes(task).findings, words = this.fixNote.value().trim();
    const text = findings.length ? fixRequest(findings, words) : words;
    if (!text) { this.runError = "Say what the next try should fix."; cx.notify(); return; }
    this.runBusy = true; this.runError = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.takeDoc(await workflowCommand({ action: "retry", taskId: task.id, text }));
        if (!taskBag(this).closed) this.clearPicks();
        this.runNotice = "Trying again: the writer has what to fix, then the reviewer looks again.";
      } catch (e) { this.runError = `Action needs attention: ${e.message ?? e}`; }
      this.runBusy = false;
      if (taskBag(this).closed) return;
      this.loadGoals(cx);
      this.h.focus(); cx.notify();
    });
  }

  // One line per leg: done, going, waiting, or your turn tinted.
  legLine(t, leg) {
    const at = Date.parse(leg.at ?? ""), [glyph, tone] = LEG_MARK[leg.state] ?? LEG_MARK.wait;
    return h_flex().id(`task-leg-${leg.id}`).w_full().min_w(0).gap(8).px(4).py(2).items_center().rounded(4).tooltip(leg.what)
      .when(leg.state === "you", (el) => el.bg(meTint(t)))
      .child(h_flex().w(12).flex_none().justify_center().child(glyph ? icon(glyph, t[tone], 11) : div().size(6).rounded_full().bg(t[tone])))
      .child(div().flex_none().text_size(13).font_semibold().text_color(leg.state === "wait" ? t.muted : t.foreground).child(leg.who))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.muted).child(leg.what))
      .when(Boolean(leg.now) || Number.isFinite(at), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(leg.now ? "now" : ago(at / 1000, true))));
  }

  // The run a deep review handed its findings to: the newest task working on that PR's branch in another run.
  fixOf(reviews) {
    return this.fixesOf(reviews).at(-1) ?? null;
  }

  // Every run that fixes this review's pull request: the latest task of each.
  fixesOf(reviews) {
    return fixesOfReviews(reviews, this.workflowTasks);
  }

  deepUi(reviews) {
    this.deepOpen ??= new Set();
    const fix = this.fixOf(reviews), outcome = fix ? fixOutcome(mergedFindings(reviews), fix) : null;
    const byFinding = new Map(outcome?.groups.flatMap((g) => g.rows.map((r) => [`${r.f.where}|${r.f.issue}`, g.outcome])) ?? []);
    return { open: this.deepOpen, outcomeOf: (f) => byFinding.get(`${f.where}|${f.issue}`) ?? null,
      toggle: (key, cx) => { if (!this.deepOpen.delete(key)) this.deepOpen.add(key); cx.notify(); },
      openFile: (where) => { const r = reviews[0]; openReview(r.root, null, null, null, { from: r.reviewBase, to: "HEAD", file: where.replace(/:\d+(-\d+)?$/, "") }); } };
  }

  taskDetail(t, goal, task) {
    const tasks = this.runBucket(goal).all, waiting = task.state === "needs_you", summary = taskSummary(task);
    if (task.pr) {
      const reviews = tasks.filter((x) => x.pr?.url === task.pr.url);
      // The runs this review handed its findings to, each a click away.
      const fixes = this.fixesOf(reviews).map((fix) => [fix, (this.goalDoc?.goals ?? []).find((g) => g.id === fix.goalId)]).filter(([, g]) => g);
      return [
        ...(fixes.length ? [v_flex().id("deep-fix-run").px(8).pb(6).gap(4)
          .child(div().text_size(11).text_color(t.dim).child(`Runs from this review · ${fixes.length}`))
          .children(fixes.map(([fix, fixGoal], i) => h_flex().id(`deep-fix-run-${i}`).gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(13).child(`↳ ${fixGoal.title} · ${taskReason(fix)}`))
            .child(button(t, i ? `deep-fix-open-${i}` : "deep-fix-open", "Open", (cx) => this.openRun(fixGoal, cx, fix.id), { size: "sm" }))))] : []),
        div().px(8).pb(6).child(deepReviewView(t, `deep-${goal.id}`, reviews, this.deepUi(reviews))), this.taskDecision(t, goal, task, tasks)];
    }
    const retry = canTryAgain(task), notes = waiting || retry ? taskNotes(task) : null, linked = linkedDecision(goal, tasks).task?.id === task.id;
    // A file a finding names opens in the run's change, beside the panel.
    const picks = this.picksOf(task);
    const pick = (waiting || retry) && !task.pr && task.executor ? { pick: (list, cx) => this.togglePicks(task, list, cx), picked: (key) => picks.has(key) } : {};
    const snapshotLive = Boolean(task.reviewBase && !(task.reviewSource && ["accepted", "cancelled"].includes(task.state)));
    const ui = { ...this.deepUi([task]), ...pick, openFile: task.worktree ? (where) => this.seeDiff(task, where.replace(/:\d+(-\d+)?$/, ""))
      : snapshotLive ? (where) => { void openReview(task.root, null, null, null, { from: task.reviewBase, to: "HEAD", file: where.replace(/:\d+(-\d+)?$/, "") }).catch(() => null); } : null };
    const outcome = this.fixOutcomeOf(task), left = outcome?.left.length ?? 0, status = statusWords(task);
    const tries = (task.attempts ?? []).filter((a) => a.role === "executor").length;
    return [
      ...(taskTurn(task) === "stuck" ? [v_flex().id("task-stuck").px(8).pb(6).gap(4).children(this.stuckLines(t, goal, task, true))] : []),
      div().id("task-status").px(8).pb(4).text_size(13).font_semibold().text_color(left ? t.ansi3 : t[status.tone])
        .child(left ? `${status.text} · ${left} ${left === 1 ? "major" : "majors"} from the deep review left` : status.text),
      ...(summary ? [div().id("task-summary").px(8).pb(6).text_size(13).child(summary)] : []),
      ...this.fixSummary(t, task, ui, outcome),
      ...(notes && (notes.findings.length || notes.unchecked.length || (notes.decided?.length ?? 0) || (notes.rules?.length ?? 0) || notes.rulesNote) ? [div().id("task-notes").px(8).pt(2).child(notesView(t, `notes-${task.id}`, notes, ui))] : []),
      ...(linked ? [runLine(`Also resolves: ${caption(goal.decision, 120)}`, t)] : []),
      ...this.taskFiles(t, task),
      v_flex().id("task-how").px(8).pt(10).gap(3)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(`How it went${tries > 1 ? ` · ${tries} tries` : ""}`))
          .when(canCompare(task), (el) => el.child(button(t, "task-attempts-toggle", this.attemptsOpen === task.id ? "Hide tries" : `${tries} tries ▾`, (cx) => {
            this.attemptsOpen = this.attemptsOpen === task.id ? null : task.id; cx.notify();
          }, { kind: "ghost", size: "sm" }))))
        .children(taskLegs(task).map((leg) => this.legLine(t, leg))),
      ...(canCompare(task) && this.attemptsOpen === task.id ? [v_flex().id("task-attempts").px(8).pt(6).gap(2).children(this.attemptLines(t, task))] : []),
      this.taskDecision(t, goal, task, tasks),
    ];
  }

  // A deep review of a PR has no writer to send changes to: its findings go to GitHub as a draft review, or to a fix run.
  prReviewDecision(t, goal, task, tasks, keyed, confirming, diff, more) {
    const reviews = tasks.filter((x) => x.pr?.url === task.pr.url), found = mergedFindings(reviews);
    const must = found.filter((f) => f.level !== "minor").length, busy = Boolean(this.runBusy) || this.posting === goal.id;
    const say = reviewAdvice(reviews);
    return v_flex().id("task-decision").px(8).pt(8).gap(6)
      .child(h_flex().flex_wrap().gap(6).items_center()
        .child(button(t, "task-post-review", this.posting === goal.id ? "Posting…" : "Post as draft review", (cx) => this.postReview(goal, reviews, cx),
          { kind: "accent", disabled: busy || !found.length, tip: "A pending review on the PR, with a comment on each line found; you edit and send it on GitHub" }))
        .child(button(t, "task-fix-findings", "Fix with a run", (cx) => this.closeReview(task, cx, "Handed to a fix run.", () => fixFindings(reviews).catch((e) => deepReviewNotice("Could not prepare the run", e))),
          { disabled: busy || !must, tip: "Starts now, on a copy of the PR's branch, with your usual writer and reviewer; Runs shows it starting" }))
        .child(button(t, "task-fix-adjust", "Adjust…", (cx) => this.closeReview(task, cx, "Handed to a fix run.", () => fixFindings(reviews, { adjust: true }).catch((e) => deepReviewNotice("Could not prepare the run", e))),
          { kind: "ghost", size: "sm", disabled: busy || !must, tip: "Choose who writes and reviews it, and its tests, before it starts" }))
        .child(button(t, "task-accept", confirming ? keyed("enter", "Confirm done") : keyed("a", "Done"), (cx) => this.acceptStep(task, cx),
          { disabled: busy, tip: "Closes the whole deep review; nothing is merged or posted" }))
        .child(diff).child(div().flex_1()).child(more))
      .child(div().id("task-effect").min_w(0).text_size(11).text_color(t.muted).child(say));
  }

  postReview(goal, reviews, cx, task = reviews[0]) {
    if (this.posting) return;
    this.posting = goal.id; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const url = await postDraftReview(reviews);
        notify({ title: `Draft review on #${reviews[0].pr.number}`, body: "Pending on GitHub until you send it", level: "success" });
        openUrl(url);
        this.posting = null;
        this.closeReview(task, cx, "Posted as a draft review.");
      } catch (error) { deepReviewNotice("Draft review not posted", error); }
      this.posting = null;
      if (!taskBag(this).closed) cx.notify();
    });
  }

  taskDecision(t, goal, task, tasks) {
    const waiting = task.state === "needs_you", editing = waiting && this.runChangeFor === task.id, plan = changesPlan(task);
    const confirming = acceptArmed(this.acceptIntent, task);
    const keyed = (cap, label) => [keycap(t, cap), label];
    const more = button(t, "task-more", "More", () => openWorkflow(goal.id, task.id), { kind: "ghost", tip: "Full report, evidence and activity in the run window" });
    const filesShown = !task.pr && this.taskDiff?.taskId === task.id && Boolean(this.taskDiff.result);
    // One filled button in a task: what was marked to fix, else the decision it waits for, else what is left to do.
    const fill = oneFill();
    const diff = filesShown ? null : button(t, "task-diff", keyed("d", "See the diff"), () => this.seeDiff(task),
      { kind: waiting ? "outline" : "ghost", tip: task.worktree ? "Opens the change in the review pane beside the panel" : "Opens the run window on this task's result and diff" });
    const retry = canTryAgain(task), picks = waiting || retry ? this.picksOf(task) : new Map(), all = retry ? taskNotes(task).findings.length : 0;
    const retryPlan = { head: picks.size ? `${picks.size} to fix` : all ? `All ${all} ${all === 1 ? "finding" : "findings"} to fix` : "Try again",
      hint: "One more try in its worktree: write, then review.", send: "Try again", run: (cx) => this.tryAgain(cx) };
    if (editing) return v_flex().id("task-decision").px(8).pt(8).gap(6)
      .when(picks.size > 0, (el) => el.child(div().id("task-changes-picks").text_size(11).text_color(t.done).child(`With the ${picks.size} marked to fix`)))
      .child(Textarea.new(this.runChange).id("task-changes-field").w_full().min_w(0).accessibility_label("What should change?")
        .h(64).px(7).rounded(5).border(1).border_color(t.border).bg(t.background))
      .child(div().text_size(11).text_color(t.muted).child(plan.hint))
      .child(h_flex().gap(6)
        .child(button(t, "task-send-changes", plan.send, (cx) => this.sendRunChanges(cx),
          { kind: "solid", disabled: Boolean(this.runBusy) || !this.runChange.value().trim(), tip: "⌘Enter" }))
        .child(button(t, "task-changes-cancel", "Cancel", (cx) => { this.cancelRunChanges(); cx.notify(); }, { kind: "ghost", disabled: Boolean(this.runBusy) })));
    if (task.pr) return this.prReviewDecision(t, goal, task, tasks, keyed, confirming, diff, more);
    const draft = config.RUN_DRAFT_PR !== false;
    const accept = acceptButton(task, confirming, draft);
    const effect = acceptEffectText(task, tasks, this.workflowEngine, draft);
    const push = task.state === "accepted" && task.worktree?.prHead && !task.worktree.pushed && !task.worktree.removed;
    return v_flex().id("task-decision").px(8).pt(8).gap(6)
      .when(picks.size > 0 || retry, (el) => el.child(this.picksBar(t, task, picks.size, retry ? retryPlan : plan, fill("solid"))))
      .child(h_flex().flex_wrap().gap(6).items_center()
        .when(waiting, (bar) => bar
          .child(button(t, "task-accept", keyed(accept.cap, accept.label), (cx) => this.acceptStep(task, cx),
            { kind: fill("accent"), disabled: Boolean(this.runBusy), tip: "A, then Enter" }))
          .child(button(t, "task-changes", keyed("r", "Ask for changes"), (cx) => this.askRunChanges(task, cx), { disabled: Boolean(this.runBusy) }))
          .when(Boolean(diff), (b) => b.child(diff)))
        .when(reviewerOpenFailed(task), (bar) => bar.child(this.retryReviewerButton(t, task, "task-retry-reviewer", fill("go"))))
        .when(followUpAvailable(task), (bar) => bar.child(this.followUpButton(t, goal, task, "task-follow-up")))
        .when(Boolean(push), (bar) => bar.child(button(t, "task-push", `Push to ${task.worktree?.prHead}`, (cx) => this.pushRun(task, cx),
          { kind: fill("go"), disabled: Boolean(this.runBusy), tip: "Adds the accepted commit to the pull request's branch on GitHub; never forced" })))
        .when(["accepted", "cancelled"].includes(task.state), (bar) => bar.child(button(t, "task-rerun", "Re-run with changes…",
          () => openWorkflow(goal.id, task.id, { followUp: "rerun" }), { tip: "Opens a new task with this one's prompt in the run window; nothing is sent until you start it" })))
        .when(canCompare(task), (bar) => bar.child(this.compareButton(t, task, "task-compare")))
        .when(!waiting && Boolean(diff), (bar) => bar.child(diff)).child(div().flex_1()).child(more))
      .when(Boolean(push && task.worktree.pushError && !this.runError), (el) => el.child(div().id("task-push-error").min_w(0).text_size(11).text_color(t.blocked).child(`Not pushed: ${task.worktree?.pushError}`)))
      .when(waiting, (el) => el.child(div().id("task-effect").min_w(0).text_size(11).text_color(t.muted).child(effect)));
  }
}
