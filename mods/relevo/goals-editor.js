import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { agents, props, openOverlay, closeOverlay, exec, pickFiles, run, setShared } from "herdr";
import { theme } from "./lib/readable.js";
import { readRunState } from "./runtime-cli.js";
import { TEXT_MAX } from "./lib/run-report.js";
import { button, overlayHeight, onSubmitChord, surface, titleText } from "./ui.js";
import { newGoal, webLink, GOAL_STATES, STEP_STATES, goalState, withFiles } from "./lib/goals.js";
import { readGoals, writeGoal } from "./goals-store.js";
import { linkedDecision } from "./lib/goal-workflow.js";
import { projectGoalPlan } from "./lib/goal-plan.js";
import { openWorkflow } from "./workflow.js";
import { noteUse } from "./run-usage.js";
import { focusedCwd } from "./panelbar.js";
import { accountOf, loadClaudeQuotas } from "./accounts.js";
import { resolveRunContext } from "./context.js";
import { runAccountsFor, runQuotaAdvice } from "./workflow-runs.js";
import { parseIssueRef, issuePrompt, issueTitle } from "./lib/issue-prompt.js";
import { githubRepo, withoutLogin } from "./lib/git.js";
import { RUN_START } from "./run-launcher.js";
import { GOAL_MODE, GOAL_SCOPE } from "./inbox-goals.js";
import { showPanel } from "./toolbar.js";
import { taskBag } from "./lib/tasks.js";

async function workflowTasks() {
  const raw = await readRunState();
  return raw ? JSON.parse(raw).tasks ?? [] : [];
}

export function openGoal(id = null, source = null, panel = "decision", extra = {}) {
  // Keep the native subtree uncached; size the content in render instead.
  openOverlay({ mod: "relevo", kind: "dialog", width: 620,
    props: { role: "goal-editor", goalId: id, source, panel, mode: id || source ? undefined : "run", ...extra } });
}
const labels = { title: "Run title", owner: "Human owner", decision: "Pending decision", recommendation: "Saved recommendation", criteria: "Acceptance criteria" };
const multiline = new Set(["decision", "recommendation", "criteria", "response"]);
const row = (value, t) => div().text_size(13).text_color(t.muted).child(value);

export class GoalEditor {
  init(_props, cx) {
    this.closed = false;
    this.loading = false;
    this.h = cx.focus_handle();
    this.panel = ["plan", "ownership"].includes(props()?.panel) ? props().panel : "decision";
    this.resolvePending = false;
    this.reviewNotesOpen = false;
    this.planFocusRequest = 0;
    const newRun = props()?.mode === "run";
    this.newRunTitleOpen = false;
    this.issueOpen = Boolean(props()?.fromIssue);
    this.issueBusy = false;
    this.issueRef = InputState.new({ value: "", placeholder: "#123, owner/repo#123, or GitHub issue URL" });
    this.issueRef.on("submit", (_e, cx) => this.importIssue(cx));
    this.fields = Object.fromEntries(Object.keys(labels).map((k) => [k, (multiline.has(k) ? TextareaState : InputState).new({
      value: "", placeholder: newRun && k === "criteria" ? "What would you like the agents to do?" : labels[k],
    })]));
    this.fields.decision.on("change", (_event, cx) => {
      this.decisionTaskId = null; this.linkedResolution = null; this.resolvePending = false; cx.notify();
    });
    this.response = TextareaState.new({ value: "", placeholder: "Decision or feedback (recorded, not sent automatically)" });
    for (const state of [...Object.values(this.fields), this.response]) onSubmitChord(state, (cx) => this.save(cx));
    this.link = InputState.new({ value: "", placeholder: "HTTPS link to a screenshot or video of this commit" });
    this.kind = "screenshot";
    this.steps = [];
    this.busy = false;
    const { goalId, source, adoptWorktree } = props() ?? {};
    this.loadContext = { goalId, sourceKey: source?.key, mode: props()?.mode, adoptWorktree: adoptWorktree ?? null };
    this.load(cx);
  }

  load(cx) {
    // Retry only an unloaded editor. Never discard a loaded human draft.
    if (this.closed || this.loading || this.goal) return;
    this.loading = true;
    this.busy = true;
    this.error = undefined;
    cx.notify();
    taskBag(this).replace("load", cx.spawn(async (cx) => {
      try {
        const { doc } = await readGoals();
        if (this.closed) return;
        const { goalId, sourceKey } = this.loadContext;
        this.options = doc.goals;
        this.goal = goalId ? doc.goals.find((g) => g.id === goalId) : newGoal(`goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, "", sourceKey ? [sourceKey] : []);
        if (!this.goal) throw Error("This goal is no longer available");
        this.version = this.goal.version;
        this.steps = (this.goal.steps ?? []).map((s) => ({ ...s, input: InputState.new({ value: s.title }) }));
        for (const k of Object.keys(labels)) this.fields[k].set_value(this.goal[k]);
        this.reviewNotesOpen = Boolean(this.goal.decision?.trim() || this.goal.recommendation?.trim());
        this.workflowTasks = await workflowTasks().catch(() => []);
        if (this.loadContext.mode === "run") {
          const adopted = this.loadContext.adoptWorktree;
          let root = adopted?.base ?? null;
          if (!root) {
            const cwd = focusedCwd();
            if (cwd) {
              const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
              root = top?.code === 0 ? top.stdout.trim() : null;
            }
          }
          if (root) {
            const [quotas, { remote }] = await Promise.all([
              loadClaudeQuotas().catch(() => ({})),
              resolveRunContext(root).catch(() => ({ remote: null })),
            ]);
            const picked = runAccountsFor(root, quotas, { remote });
            this.runDefaults = {
              root,
              repo: root.split("/").pop(),
              writer: accountOf(picked.executor)?.label ?? picked.executor,
              reviewer: accountOf(picked.reviewer)?.label ?? picked.reviewer,
              quotaWarnings: runQuotaAdvice(picked, quotas),
              ...(adopted ? { adopted } : {}),
            };
          }
        }
        const linked = linkedDecision(this.goal, this.workflowTasks);
        this.decisionTaskId = this.goal.decisionLink?.question === this.goal.decision.trim() ? this.goal.decisionLink.taskId : null;
        if (linked.state === "resolved") { this.resolvePending = true; this.linkedResolution = this.goal; }
        if (this.closed) return;
      } catch (e) {
        if (this.closed) return;
        this.error = String(e.message ?? e);
      }
      this.loading = false;
      this.busy = false;
      const focusField = this.loadContext.mode === "run"
        ? (this.issueOpen ? this.issueRef : this.fields.criteria)
        : this.fields.title;
      taskBag(this).replace("focus", cx.timer.after(30, () => {
        if (!this.closed && !this.busy && this.panel === "decision" && this.goal) focusField.focus();
      }));
      cx.notify();
    }));
  }

  close() {
    taskBag(this).cancelAll();
    if (this.closed) return;
    this.closed = true;
    this.h.release();
    this.issueRef?.blur?.();
    this.issueRef?.release();
    for (const f of [...Object.values(this.fields), this.response, this.link, ...this.steps.map((s) => s.input)]) { f.blur?.(); f.release(); }
  }

  importIssue(cx) {
    if (this.closed || this.busy || this.issueBusy) return;
    const ref = parseIssueRef(this.issueRef.value());
    if (!ref) {
      this.error = "Enter an issue number (#123), owner/repo#123, or GitHub issue URL.";
      return cx.notify();
    }
    if (!ref.repo && !this.runDefaults?.root) {
      this.error = "Focus a repository or include owner/repo#number for this issue.";
      return cx.notify();
    }
    this.issueBusy = true;
    this.error = null;
    cx.notify();
    taskBag(this).replace("issue", cx.spawn(async (cx) => {
      try {
        // Another repo's issue text would land in this repo's PR body: the second Load confirms it.
        const root = this.runDefaults?.root;
        if (ref.repo && root) {
          const origin = await exec("git", ["-C", root, "remote", "get-url", "origin"]).catch(() => null);
          const here = origin?.code === 0 ? githubRepo(withoutLogin(origin.stdout)) : null;
          const key = `${ref.repo}#${ref.number}`.toLowerCase();
          if (here && here.toLowerCase() !== ref.repo.toLowerCase() && this.crossRepoOk !== key) {
            this.crossRepoOk = key;
            this.error = `${ref.repo} is not this run's repository (${here}): its issue text would go into this repo's PR. Load again to import it anyway.`;
            return;
          }
        }
        const args = ["issue", "view", ref.number, ...(ref.repo ? ["--repo", ref.repo] : []), "--json", "number,title,body,url,labels"];
        const r = await exec("gh", args, this.runDefaults?.root ? { cwd: this.runDefaults.root } : undefined);
        if (this.closed) return;
        if (r.code !== 0) throw Error((r.stderr || "gh issue view failed").trim().split("\n")[0]);
        const issue = JSON.parse(r.stdout || "{}");
        if (!issue?.number) throw Error("Could not read issue details.");
        const typed = this.fields.criteria.value().trim(), room = TEXT_MAX - (typed ? typed.length + 2 : 0);
        if (room < 400) throw Error("the prompt is too long to add the issue; shorten it first.");
        if (!this.fields.title.value().trim()) this.fields.title.set_value(issueTitle(issue));
        this.fields.criteria.set_value(typed ? `${typed}\n\n${issuePrompt(issue, room)}` : issuePrompt(issue));
        this.crossRepoOk = null;
        this.issueOpen = false;
        this.issueRef.set_value("");
        this.fields.criteria.focus();
      } catch (e) {
        if (!this.closed) this.error = `Issue not loaded: ${e?.message ?? e}`;
      } finally {
        this.issueBusy = false;
        if (!this.closed) cx.notify();
      }
    }));
  }

  focusPlanStep(input, cx) {
    const request = ++this.planFocusRequest;
    taskBag(this).replace("plan-focus", cx.timer.after(30, () => {
      if (this.closed || this.busy || this.panel !== "plan" || request !== this.planFocusRequest) return;
      if (input && this.steps.some((step) => step.input === input)) input.focus();
      else if (!input && !this.steps.length) { this.panel = "decision"; this.fields.criteria.focus(); cx.notify(); }
    }));
  }

  async attachFiles(cx) {
    const paths = await pickFiles({ prompt: "Attach", multiple: true }).catch(() => null);
    if (!paths?.length) return;
    this.fields.criteria.set_value(withFiles(this.fields.criteria.value(), paths));
    cx.notify();
  }

  addStep(cx) {
    if (this.closed || this.busy || !this.goal || this.panel !== "plan" || this.steps.length >= 20) return;
    const step = { id: `step-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, state: "todo", input: InputState.new({ value: "" }) };
    this.steps.push(step); this.focusPlanStep(step.input, cx); cx.notify();
  }

  removeStep(step, cx) {
    if (this.closed || this.busy || !this.goal || this.panel !== "plan") return;
    const index = this.steps.indexOf(step);
    if (index < 0) return;
    this.steps.splice(index, 1); step.input?.blur?.(); step.input.release();
    this.focusPlanStep(this.steps[Math.min(index, this.steps.length - 1)]?.input, cx); cx.notify();
  }

  validateAll(cx) {
    if (this.closed || this.busy || !this.goal || this.panel !== "plan") return;
    this.steps.forEach((step) => { step.state = "done"; });
    cx.notify();
  }

  projectedSteps() {
    return projectGoalPlan({ ...this.goal, criteria: this.fields.criteria.value().trim(),
      steps: this.steps.map(({ id, state, input }) => ({ id, state, title: input.value().trim() })) }, this.workflowTasks);
  }

  decisionLinkControls(t) {
    const tasks = (this.workflowTasks ?? []).filter((task) => task.goalId === this.goal.id && task.state !== "cancelled");
    const linked = tasks.find((task) => task.id === this.decisionTaskId);
    return v_flex().gap(5)
      .when(Boolean(linked), (el) => el.child(row(`${this.linkedResolution ? "Resolved by your acceptance" : "Included with result"}: ${linked.title}`, t)))
      .child(button(t, "goal-decision-link-toggle", this.decisionLinksOpen ? "Hide result choices" : linked ? "Change linked result…" : "Link to result…", (cx) => {
        this.decisionLinksOpen = !this.decisionLinksOpen; cx.notify();
      }, { size: "sm", disabled: this.busy, tip: "Include this question in one task review. Accepting that result also resolves this exact question." }))
      .when(this.decisionLinksOpen, (el) => el
        .child(button(t, "goal-decision-unlink", "Keep as a separate decision", (cx) => {
          this.decisionTaskId = null; this.linkedResolution = null; this.resolvePending = false; this.decisionLinksOpen = false; cx.notify();
        }, { disabled: this.busy }))
        .children(tasks.map((task) => button(t, `goal-decision-link-${task.id}`, task.title, (cx) => {
          this.decisionTaskId = task.id;
          const candidate = { ...this.goal, decision: this.fields.decision.value().trim(), decisionLink: { taskId: task.id, question: this.fields.decision.value().trim() } };
          this.linkedResolution = linkedDecision(candidate, this.workflowTasks).state === "resolved" ? candidate : null;
          this.resolvePending = Boolean(this.linkedResolution); this.decisionLinksOpen = false; cx.notify();
        }, { disabled: this.busy, tip: "Save links this question to this result; it does not accept or start work" })))
        .when(!tasks.length, (content) => content.child(row("No tasks in this run yet. The question stays separate.", t))));
  }

  save(cx, { startNow = false } = {}) {
    if (this.closed || this.busy || !this.goal) return;
    this.planFocusRequest++;
    // Capture exactly what was submitted; callbacks never consume a later edit.
    const isNewRun = this.loadContext.mode === "run";
    const quickStart = isNewRun && startNow && Boolean(this.runDefaults?.root);
    const prompt = this.fields.criteria.value().trim();
    const submittedTitle = this.fields.title.value().trim();
    const derivedTitle = prompt.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 240) ?? "";
    const goal = { ...this.goal, ...Object.fromEntries(Object.entries(this.fields).map(([k, f]) => [k, f.value().trim()])),
      steps: this.steps.map(({ id, state, input }) => ({ id, state, title: input.value().trim() })) };
    // Saving again without touching the title doesn't make it one the person wrote.
    goal.titled = Boolean(submittedTitle) && (submittedTitle !== this.goal.title || this.goal.titled === true);
    if (isNewRun) {
      if (!prompt) { this.error = "Enter a prompt before saving this run."; cx.notify(); return; }
      goal.title = submittedTitle || derivedTitle;
      goal.criteria = prompt;
      goal.steps = [];
    }
    const accepted = this.projectedSteps().filter((item) => item.source === "workflow" && item.state === "done").map((item) => item.step.id);
    goal.steps = goal.steps.map((step) => accepted.includes(step.id) ? { ...step, state: "done" } : step);
    const response = this.response.value().trim(), url = this.link.value().trim(), kind = this.kind, source = props()?.source, overlay = props()?.overlay;
    goal.decisionLink = this.decisionTaskId && goal.decision ? { taskId: this.decisionTaskId, question: goal.decision } : null;
    const linkedResolution = this.resolvePending ? this.linkedResolution : null;
    const resolved = this.resolvePending ? goal.decision : "";
    if (resolved) { goal.decision = ""; goal.decisionLink = null; }
    // Validate the editable draft before any read, evidence lookup or write.
    // The store remains authoritative for versions and document invariants.
    const checks = [
      { input: this.fields.title, value: goal.title, panel: "decision", label: "the run title", limit: 240, required: "Enter a run title before saving." },
      ...["owner", "decision", "recommendation", "criteria"].map((key) => ({ input: this.fields[key], value: goal[key],
        panel: key === "owner" ? "ownership" : "decision", label: labels[key], limit: key === "criteria" ? TEXT_MAX : 2000 })),
      ...goal.steps.map((step, index) => ({ input: this.steps[index].input, value: step.title, panel: "plan",
        label: `plan step ${index + 1}`, limit: 240, required: `Enter an expected outcome for plan step ${index + 1}.` })),
      { input: this.response, value: response, panel: "decision", label: "decision or feedback", limit: 2000 },
    ];
    const evidenceError = !url ? null
      : !webLink(url) ? "Enter an HTTPS evidence URL, or clear it to save without adding evidence."
        : typeof source?.key !== "string" || !source.key.startsWith("pr:") || !source.key.slice(3) || !/^[a-f0-9]{40,64}$/.test(source.revision)
          ? "Open this goal from a PR with a known commit before attaching evidence, or clear the URL to save other edits."
          : !goal.sources.includes(source.key) ? "Link this PR to the goal before attaching evidence, or clear the URL to save other edits."
            : goal.evidence.length >= 20 ? "This goal already has 20 evidence links. Clear this URL to save the other edits." : null;
    const unfinished = goal.steps.findIndex((step) => step.state !== "done");
    const completionError = goalState(goal) !== "completed" ? null
      : goal.decision ? { input: this.fields.decision, panel: "decision",
        message: "Resolve the pending decision before closing this goal, or choose In progress." }
        : unfinished < 0 ? null : { input: this.steps[unfinished].input, panel: "plan",
          message: `Validate plan step ${unfinished + 1} before closing this goal, or choose In progress.` };
    const invalid = checks.find((field) => (field.required && !field.value) || field.value.length > field.limit)
      ?? completionError
      ?? (evidenceError ? { input: this.link, panel: "decision", message: evidenceError } : null);
    if (invalid) {
      const message = invalid.message ?? (!invalid.value ? invalid.required : `Keep ${invalid.label} to ${invalid.limit} characters or fewer.`);
      this.error = message; this.panel = invalid.panel;
      if ([this.fields.decision, this.fields.recommendation, this.response].includes(invalid.input)) this.reviewNotesOpen = true;
      taskBag(this).replace("focus", cx.timer.after(30, () => {
        const retained = [...Object.values(this.fields), this.response, this.link, ...this.steps.map((step) => step.input)].includes(invalid.input);
        if (!this.closed && !this.busy && this.error === message && this.panel === invalid.panel && retained) invalid.input.focus();
      }));
      cx.notify(); return;
    }
    this.busy = true;
    this.error = null;
    cx.spawn(async (cx) => {
      try {
        if (linkedResolution && linkedDecision(linkedResolution, await workflowTasks()).state !== "resolved") {
          throw Error("The linked acceptance changed. Reopen this run before resolving its question.");
        }
        if (accepted.length) {
          const tasks = await workflowTasks();
          // Recheck the submitted outcomes against current evidence, using the
          // original manual state so an optimistic projection cannot validate itself.
          const original = { ...goal, steps: goal.steps.map((step) => accepted.includes(step.id) ? { ...step, state: "todo" } : step) };
          const validated = projectGoalPlan(original, tasks).filter((item) => item.source === "workflow" && item.state === "done").map((item) => item.step.id);
          if (accepted.some((id) => !validated.includes(id))) throw Error("An accepted workflow result changed. Reopen this goal to review current progress.");
        }
        if (url) {
          const r = await exec("gh", ["pr", "view", source.key.slice(3), "--json", "headRefOid"]);
          if (r.code !== 0 || JSON.parse(r.stdout).headRefOid !== source.revision) throw Error("The PR changed or could not be verified. Refresh Inbox before attaching evidence.");
          goal.evidence = [...goal.evidence, { source: source.key, revision: source.revision, kind, url, label: kind === "video" ? "Product demo" : "Product screenshot" }];
        }
        const record = (text, extra = {}) => ({ text, ...extra, at: new Date().toISOString(), revisions: source?.revision ? [{ source: source.key, revision: source.revision }] : [] });
        goal.decisions = [...goal.decisions, ...(resolved ? [record(resolved, { resolved: true })] : []), ...(response ? [record(response)] : [])];
        await writeGoal(goal, this.version);
        if (!this.closed) {
          closeOverlay(overlay);
          if (quickStart) {
            setShared(RUN_START, { fields: { goalId: goal.id, title: goal.title, root: this.runDefaults.root, criteria: goal.criteria }, pr: null,
              ...(this.runDefaults.adopted ? { adoptedWorktree: this.runDefaults.adopted } : {}), at: Date.now() });
            setShared(GOAL_MODE, true); setShared(GOAL_SCOPE, null);
            showPanel("inbox");
            run("relevo.run-start");
          } else if (isNewRun) {
            openWorkflow(goal.id, null, this.runDefaults?.adopted ? { adoptWorktree: this.runDefaults.adopted } : {});
          }
        }
      } catch (e) { if (!this.closed) this.error = `Not saved: ${e.message ?? e}`; }
      if (this.closed) return;
      this.busy = false;
      cx.notify();
    });
  }

  linkExisting(goal, cx) {
    if (this.closed || this.busy) return;
    const source = props()?.source, overlay = props()?.overlay;
    if (!source) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        await writeGoal({ ...goal, sources: [...new Set([...goal.sources, source.key])] }, goal.version);
        if (!this.closed) closeOverlay(overlay);
      } catch (e) { if (!this.closed) this.error = String(e.message ?? e); }
      if (this.closed) return;
      this.busy = false;
      cx.notify();
    });
  }

  // A run that has planning in it, or a person who asked for it, shows Outcomes and Ownership.
  planning(goal) {
    return Boolean(this.planningOpen || this.panel !== "decision" || this.steps?.length || goal?.steps?.length || goal?.owner || this.fields?.owner?.value?.() || goal?.lead || (goal && goal.priority !== 2));
  }

  render() {
    const t = theme(), p = props(), goal = this.goal;
    const projected = this.projectedSteps();
    // Keep a named group as well: some host builds omit the retained editor's
    // own accessible name, even when the native frame supplies it.
    const field = (key, input, label) => v_flex().id(`goal-field-group-${key}`).role("group").accessibility_label(label).gap(4).child(row(label, t))
      .when(Boolean(goal), (el) => el.child((multiline.has(key) ? Textarea : Input).new(input).id(`goal-field-${key}`).disabled(this.busy).accessibility_label(label)
        .h(multiline.has(key) ? 76 : 32).px(8).rounded(6).border(1).border_color(t.border).bg(t.background)));
    const choice = (id, label, selected, action, tip) => button(t, id, label, action,
      { kind: selected ? "solid" : "outline", selected, disabled: this.busy, tip });
    const isNewRun = this.loadContext.mode === "run";
    return surface(t, "goal-editor").role("dialog").accessibility_label(isNewRun ? "New run" : "Run details").track_focus(this.h)
      .on_key_down((e, cx) => {
        const platformChord = e.modifiers?.platform && !e.modifiers?.alt && !e.modifiers?.control;
        if (platformChord && (e.key === "s" || e.key === "enter")) { cx.stop_propagation(); this.save(cx); }
      })
      .w_full().h(overlayHeight(isNewRun ? 320 : p?.goalId ? 620 : 440)).max_h_full().min_h(0)
      .child(h_flex().gap(8).items_center().child(titleText(isNewRun ? "New run" : "Run details").flex_1())
        .child(button(t, "goal-cancel", "Close", () => closeOverlay(p?.overlay), { tip: this.busy && !this.loading ? "Close this editor. A save already started may still complete." : "Close without saving these edits" })))
      // Steps, owner, priority and lead stay out of the way until a run uses them or the person asks.
      .when(!isNewRun, (el) => el.child(h_flex().gap(6)
        .children([["decision", "Brief"], ...(this.planning(goal) ? [["plan", "Outcomes"], ["ownership", "Ownership"]] : [])].map(([panel, label]) =>
          choice(`goal-panel-${panel}`, label, this.panel === panel, (cx) => { this.planFocusRequest++; this.panel = panel; cx.notify(); },
            panel === "decision" ? "Prompt, evidence and your feedback" : panel === "plan" ? "Acceptance criteria, progress and completion" : "Human owner, priority and an existing lead agent")))
        .when(!this.planning(goal), (row) => row.child(choice("goal-planning", "Planning…", false, (cx) => { this.planningOpen = true; noteUse("planning"); cx.notify(); },
          "Steps to validate, an owner, a priority and a lead agent")))))
      .child(v_flex().id(`goal-editor-scroll-${this.panel}`).flex_1().min_h(0).overflow_y_scrollbar().gap(10)
        .when(this.loading, (el) => el.child(row("Loading goal context…", t).id("goal-loading").role("status")))
        .when(Boolean(this.error), (el) => el.child(div().id("goal-save-error").role("alert").text_color(t.blocked).child(this.error)))
        .when(Boolean(this.error) && !this.loading && !goal, (el) => el
          .child(row("Your saved goals have not been changed. Retry loading or close this editor.", t))
          .child(button(t, "goal-retry-load", "Retry loading", (cx) => this.load(cx),
            { tip: "Read this goal again without saving or replacing any data" })))
        .when(Boolean(p?.source), (el) => el.child(row(`Work: ${p.source.title}`, t)))
        .when(!p?.goalId && Boolean(p?.source) && Boolean(this.options?.length), (el) => el
          .child(row("Link to an existing goal", t))
          .children((this.options ?? []).map((g) => button(t, `goal-link-${g.id}`, g.title, (cx) => this.linkExisting(g, cx), { disabled: this.busy, tip: "Link this work; existing goal details stay unchanged" }))))
        .when(this.panel === "decision", (el) => el
          .when(isNewRun, (content) => content
            .child(field("criteria", this.fields.criteria, "Prompt"))
            .when(Boolean(this.runDefaults), (el) => el.child(h_flex().id("new-run-defaults").px(8).py(5).gap(6).items_center().rounded(6).bg(t.raised)
              .text_size(11).text_color(t.muted)
              .child(div().flex_1().min_w(0).truncate().child(`${this.runDefaults.repo} · ${this.runDefaults.adopted ? `${this.runDefaults.adopted.branch} (adopted)` : "own worktree"} · ${this.runDefaults.writer} → ${this.runDefaults.reviewer}`))))
            .when(Boolean(this.runDefaults?.quotaWarnings?.length), (el) => el.child(div().id("new-run-quota-warn").px(8).py(4).rounded(6).bg(t.raised)
              .text_size(11).text_color(t.ansi3).child(`Quota tight: ${this.runDefaults.quotaWarnings.join(" · ")}`)))
            .child(h_flex().gap(6).flex_wrap()
              .child(button(t, "new-run-title-toggle", this.newRunTitleOpen ? "Hide title" : this.fields.title.value().trim() ? "Edit title" : "Add a title", (cx) => {
                this.newRunTitleOpen = !this.newRunTitleOpen; cx.notify();
              }, { size: "sm", tip: "Optional title; by default the first prompt line names this run" }))
              .child(button(t, "new-run-attach", "Attach files…", (cx) => this.attachFiles(cx),
                { size: "sm", disabled: this.busy, tip: "Lists the files under Files: in the prompt, for the agents to read" }))
              .child(button(t, "new-run-from-issue", this.issueOpen ? "Hide issue" : "From issue…", (cx) => {
                this.issueOpen = !this.issueOpen;
                if (this.issueOpen) this.issueRef.focus();
                cx.notify();
              }, { size: "sm", disabled: this.busy || this.issueBusy, tip: "Import a GitHub issue (#123 or URL) into this run prompt" })))
            .when(this.issueOpen, (content) => content.child(h_flex().id("new-run-issue-bar").gap(6).items_center()
              .child(div().flex_1().min_w(0).h(30).px(8).flex().items_center().rounded(6).border(1).border_color(t.accent).bg(t.background)
                .child(Input.new(this.issueRef).id("new-run-issue-input").disabled(this.issueBusy).w_full()))
              .child(button(t, "new-run-issue-load", this.issueBusy ? "Loading…" : "Load", (cx) => this.importIssue(cx),
                { size: "sm", kind: "solid", disabled: this.busy || this.issueBusy }))))
            .when(this.newRunTitleOpen, (content) => content.child(field("title", this.fields.title, "Run title (optional)"))))
          .when(!isNewRun, (content) => content.child(field("title", this.fields.title, labels.title)).child(field("criteria", this.fields.criteria, labels.criteria)))
          .when(!isNewRun, (content) => content.child(choice("goal-review-notes-toggle", this.reviewNotesOpen ? "Hide decision and review notes" : "Optional decision and review notes", this.reviewNotesOpen,
            (cx) => { this.reviewNotesOpen = !this.reviewNotesOpen; cx.notify(); }, "Expand to record a pending decision, saved recommendation or review note")))
          .when(!isNewRun && this.reviewNotesOpen, (el) => el.children(["decision", "recommendation"].map((k) => field(k, this.fields[k], labels[k])))
            .child(field("response", this.response, "Review note · saved with this goal"))
            .child(row("Notes stay local; they do not send instructions or validate outcomes.", t)))
          .when(!isNewRun && (Boolean(p?.source?.revision) || Boolean(this.link.value())), (el) => el.child(field("evidence", this.link, "Evidence URL · exact PR commit"))
            .child(h_flex().gap(5).children([["screenshot", "Screenshot"], ["video", "Video"]].map(([kind, label]) =>
              choice(`goal-kind-${kind}`, label, this.kind === kind, (cx) => { this.kind = kind; cx.notify(); }, "The PR commit is checked again before attaching this link")))))
          .when(Boolean(this.fields.decision.value().trim()), (el) => el.child(choice("goal-resolve-decision", this.resolvePending ? "Decision resolved on save ✓" : "Resolve pending decision", this.resolvePending,
            (cx) => { if (!this.closed && !this.busy && this.goal) { this.resolvePending = !this.resolvePending;
              if (!this.resolvePending && this.linkedResolution) { this.linkedResolution = null; this.decisionTaskId = null; }
              cx.notify(); } },
            "Save clears the pending decision and keeps its text in the history. Click again to leave it pending.")))
          .when(!isNewRun && this.reviewNotesOpen && Boolean(this.fields.decision.value().trim()), (el) => el.child(this.decisionLinkControls(t)))
          .when(!isNewRun && this.reviewNotesOpen, (el) => el.children((goal?.decisions ?? []).slice(-5).map((d) => row(`${d.at} · ${d.resolved ? "Resolved decision" : "Review note"}: ${d.text}`, t)))
            .child(row("To request changes, use Send to agent in Review or Message lead in Inbox.", t))))
        .when(this.panel === "plan", (el) => el
          .child(row(`${projected.filter((step) => step.state === "done").length}/${this.steps.length} steps validated · save to apply`, t))
          .child(row("Accepted Workflow outcomes already count. Validate remaining outcomes here; Save applies your progress.", t))
          .child(h_flex().gap(6).flex_wrap().child(button(t, "goal-validate-all", "Validate all steps", (cx) => this.validateAll(cx),
            { disabled: this.busy || !goal || !this.steps.some((step) => step.state !== "done"), tip: "Confirm you reviewed every outcome. Marks all steps Validated in this draft; Save applies it." }))
          .when(Boolean(this.fields.decision.value().trim()) && !this.resolvePending, (el) => el
            .child(button(t, "goal-plan-decision", "Resolve pending decision…", (cx) => { this.panel = "decision"; cx.notify(); },
              { disabled: this.busy, tip: "Open Decision to record the outcome and resolve the question before finishing" }))))
          .children(this.steps.map((step) => v_flex().gap(4)
            .child(field(`step-${step.id}`, step.input, "Expected outcome"))
            .when(projected.some((item) => item.step.id === step.id && item.source === "workflow" && item.state === "done"), (el) => el.child(row("Validated by your Workflow acceptance · checked again on save", t)))
            .child(h_flex().gap(4).flex_wrap().children(Object.entries(STEP_STATES).map(([state, label]) =>
              choice(`goal-step-${step.id}-${state}`, label, (projected.find((item) => item.step.id === step.id)?.state === "done" ? "done" : step.state) === state, (cx) => { step.state = state; cx.notify(); },
                state === "done" ? "Record your validation of this result" : "Record this step's current stage")))
              .child(button(t, `goal-step-remove-${step.id}`, "Remove", (cx) => this.removeStep(step, cx),
                { disabled: this.busy, tip: "Remove this plan step when you save" })))))
          .child(button(t, "goal-add-step", "+ Outcome", (cx) => this.addStep(cx),
            { disabled: this.busy || this.steps.length >= 20, tip: "Add a concrete result to validate; up to 20 steps" }))
          .child(row(`Run status · ${GOAL_STATES[goalState(goal)]} · closing does not approve or merge PRs`, t))
          .child(h_flex().gap(5).children(Object.entries(GOAL_STATES).filter(([state]) => state !== "completed").map(([state, label]) =>
            choice(`goal-state-${state}`, label, goal && goalState(goal) === state, (cx) => { if (this.goal) this.goal = { ...this.goal, state }; cx.notify(); },
              "Update or reopen the goal state without starting or stopping agents")))))
        .when(this.panel === "ownership", (el) => el
          .child(field("owner", this.fields.owner, labels.owner))
          .child(row("Declared priority · visible blockers appear first", t))
          .child(h_flex().gap(5).children(["Urgent", "High", "Normal", "Low"].map((label, priority) =>
            choice(`goal-priority-${priority}`, label, goal?.priority === priority, (cx) => { if (this.goal) this.goal = { ...this.goal, priority }; cx.notify(); }, "Break ties between goals with the same urgency"))))
          .child(row("Lead · link an existing agent; this does not launch one", t))
          .child(row(goal?.lead ? `Assigned: ${goal.lead}${agents().some((a) => a.address === goal.lead) ? "" : " · not connected"}` : "No lead assigned", t))
          .child(h_flex().flex_wrap().gap(5)
            .child(choice("goal-no-lead", "No lead", !goal?.lead, (cx) => { if (this.goal) this.goal = { ...this.goal, lead: "" }; cx.notify(); }, "Remove the assignment without stopping the agent"))
            .children(agents().map((a) => choice(`goal-lead-${a.address}`, a.tab_name || a.address, goal?.lead === a.address, (cx) => {
              if (this.goal) this.goal = { ...this.goal, lead: a.address }; cx.notify();
            }, "Assign this connected agent as the goal's lead"))))))
      .child(h_flex().flex_none().gap(8).flex_wrap()
        .when(isNewRun && Boolean(this.runDefaults), (el) => el.child(button(t, "goal-start-now", this.busy ? "Starting…" : "Start run", (cx) => this.save(cx, { startNow: true }),
          { kind: "accent", disabled: this.busy || !goal, tip: `Starts immediately in ${this.runDefaults.repo} with ${this.runDefaults.writer} → ${this.runDefaults.reviewer}` })))
        .child(button(t, "goal-save", this.loading ? "Loading…" : this.busy ? "Saving…" : isNewRun ? "Choose agents →" : "Save", (cx) => this.save(cx),
          { kind: isNewRun && this.runDefaults ? "outline" : "solid", disabled: this.busy || !goal, tip: isNewRun ? "⌘Enter saves the prompt and opens agent setup; no work starts until Start." : "⌘Enter or ⌘S saves all sections. Enter alone keeps editing this field." }))
        .when(this.panel === "plan" && goalState(goal) !== "completed", (el) => el.child(button(t, "goal-finish", "Finish run", (cx) => {
          if (this.closed || this.busy || !this.goal) return;
          this.goal = { ...this.goal, state: "completed" }; this.save(cx);
        }, { disabled: this.busy || !goal || this.steps.some((step) => step.state !== "done") || (Boolean(this.fields.decision.value().trim()) && !this.resolvePending),
          tip: "Requires every step validated and the pending decision resolved. Saves and closes this goal; agents and PRs keep their own workflow." }))));
  }
}
