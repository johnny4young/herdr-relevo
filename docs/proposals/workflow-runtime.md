# How runs work

Open **Runs** in the panel, then open a run to see its window. **Reviews** keeps the original PR, CI, review, account and worktree controls. A run is stored as a goal record; older records open without migration. A task in a run has an expected outcome, a checkout, an implementer and an independent reviewer. An idle terminal is never taken as proof that its task succeeded.

The run window opens on work that needs you. The result shows the agent's summary, the recorded checks and the independent review. Read the changes and evidence as needed, then choose **Accept**, **Request changes** or **Later**. Sessions, messages and skills are under **Tools**. Reading a report does not require opening the agent's session.

Accepting saves the decision and opens the next pending result. When nothing is waiting, the queue says what is still running, paused or finished. Accepted tasks stay in **History**. Before you accept, the window says whether a follow-up task will continue. Tasks that were already started and not paused continue through the coordinator; acceptance can restart a coordinator whose process was lost. It does not start tasks that were only planned, and it does not override a stop. The run's own criteria and any GitHub approval stay separate from accepting a task.

**Request changes** opens a draft before anything is sent. If the round limit is used up, **Prepare follow-up** prefills a separate task for you to review and start; the existing result stays pending. A follow-up of a worktree run starts from the repository, never the run's worktree, and a fix of a pull request still pushes to its branch. A stuck run whose writer is its own can instead **Try again** (`retry`): its attempt limit grows by one and the writer gets what to fix, in the same worktree. A task's criteria and a request for changes hold up to 16,000 characters. A decision note can be discarded without sending, and drafts are kept per task.

A blocked task leads with the latest review findings. **Retry** and **Resume** appear only when the recorded budget and attempt state allow them, and the coordinator checks the live checkout again. An attempt whose delivery is uncertain must be inspected and reconciled first.

## Execution and decisions

Creating a task records it as planned. **Start** enables a local coordinator process, run through `hc`. The coordinator sends the implementer a bounded assignment, runs the configured checks, sends the same revision to the reviewer, and returns the result for your decision. Reviewer findings can trigger another implementation attempt within the round limit. Dependent tasks wait for your acceptance. One active attempt owns a checkout at a time, and at most two tasks run at once.

Activity records assignment, delivery, report and decision separately. A delivery acknowledgement is not completion. Each agent writes a JSON report for its attempt; the coordinator checks the report's attempt id and token (only the token's hash is stored) and waits for the agent to stop working.

- **Accept** records acceptance of the current checkout fingerprint and lets dependent work continue. It does not approve or merge a GitHub PR or mark the run's manual steps as validated.
- **Request changes** sends your correction to the implementer on the next attempt, then requires an independent review again.
- **Later** leaves the decision pending and pauses new work.
- **Pause** stops new assignments; an agent already working can finish.
- **Pause automation** stops new dispatches and aborts checks in progress without counting that as a failed check. Resuming validates the same saved report without another implementation round.
- **Cancel** cancels the task and asks the agent to stop only when the assigned turn can still be identified. Inspect the session if the stop was not confirmed.

A queued follow-up waits for the agent to be idle; **Send now** targets the implementer through `hc`. During an independent review it stays queued so the checkout does not change. No send bypasses a permission prompt. A follow-up invalidates a pending review. An uncertain delivery is never sent again: wait for the report, or inspect the session and reconcile the attempt.

### Checks

Checks are **No automated checks**, **npm test** or **Custom** (JSON argument lists). No command is inferred from the repository, and choosing a preset does not run it. Each check runs in its own process group, keeps the end of its output, and has its own time budget of up to 10 minutes. Checks that take longer than half a second finish in the background and wake the coordinator, so one slow suite does not hold other tasks. Pausing automation, cancelling the task, stopping the coordinator or starting a newer attempt aborts them.

## Worktree runs

By default a run gets its own worktree. **Start** creates the branch `run/<slug>` from HEAD under `~/.herdr/worktrees/<repo>/`, opens the implementer account you chose in a tab there, and starts once it exists. The reviewer account opens in a second tab when the implementer has reported and the checks have run; the Inbox opens it and assigns it to the task (`assign-reviewer`). **Existing sessions** uses agents already open in the repository instead.

- **`.worktreeinclude`** at the repository root lists ignored files the run needs, in `.gitignore` syntax. They are copied into the worktree; a path is never written outside it through `..` or a symlinked directory.
- **Accepting** commits exactly the tree the reviewer saw to the run branch, without running hooks. The tree is recorded between two fingerprints of the checkout, so it is used only if the checkout did not change while it was read. Anything changed after the review stays uncommitted.
- **Commit accepted changes** appears when an acceptance was saved but its commit did not land, and commits that same accepted revision.
- **Open draft PR** pushes the run branch and runs `gh pr create --draft` against the branch the run started from.
- **Remove worktree** closes the run's tabs and removes the worktree. It refuses while there are uncommitted changes and keeps a branch that has commits.
- **Discard worktree** is offered on a cancelled run and deletes its worktree with whatever it left uncommitted.
- **Review a batch** accepts several results at once. Runs from the same repository can go in one batch; each run is committed to its own branch and each commit is recorded as it lands.

### Attempt snapshots

Each time the implementer of a worktree run reports, the coordinator keeps the worktree's tree as a commit on `refs/relevo/attempts/<task id>/<n>` in the base repository, where `n` counts that task's implementer attempts. The attempt records it as `snapshot: { ref, commit, at }`, with `change: { files, added, removed }` against the commit the run started from. A run on existing sessions keeps none.

- **How.** The tree is read once per report, the same read a review uses, through a temporary index under `relevo-workflow/tmp/`, with the same exclusions as acceptance: ignored files stay out and nested repositories stay as HEAD has them. The run branch, HEAD and the index the agents use are not touched, the commit has a fixed author, and no hook runs.
- **Failure.** A snapshot written for a report the state no longer takes (the task was cancelled meanwhile) is deleted at once. A snapshot that cannot be written is recorded on the attempt as `snapshotError` and in Activity; the run continues to checks and review.
- **Comparing.** The `attempt-diff` command takes `taskId`, `to` and an optional `from` (attempt ids) and returns the files changed with lines added and removed, between two attempts or from the run's start. It reads commits only, and answers only while each ref still points at the recorded commit.
- **Cleanup.** Removing or discarding the run's worktree deletes the task's snapshot refs and keeps each attempt's `change`. Archiving a task deletes any that are left. The commits go with git's next garbage collection.
- **Never pushed.** No branch or default refspec names these refs. Relevo pushes only the run branch, and only for **Open draft PR**. `git push --mirror` would send them, and `git log --all` shows them.

### What a run agent can touch

A run agent can write its worktree and its own report, and nothing else in the app.

- **Codex** starts with `--sandbox workspace-write` and the reports folder as an extra writable directory. `RUN_CODEX_MODEL` in `config.js` sets its model.
- **Claude** starts with Bash in the operating system's sandbox and no way to run a command outside it. Edit deny rules keep its file tools off Relevo's state, locks, mods and settings. A Claude reviewer gets only Read, Write, Grep and Glob.

These limits apply to agents Relevo starts for a worktree run. An existing session keeps whatever permissions it already has.

## Local state and evidence

State lives under the app home in `relevo-workflow/`, separate from the repository. Writes are locked and atomic; the coordinator and the writers share one lock implementation. The coordinator keeps running when the run window closes. Terminal events and report files drive progress; a timer only checks deadlines. A restart reconciles unfinished deliveries without sending anything twice. The coordinator stops cleanly on SIGTERM, SIGINT and SIGHUP (`hc kill`). Its lock counts as held only while the pid in it still runs this home's `cli.mjs … serve`, so a dead or reused pid is reclaimed, and pausing does not wait on it. A reviewer the coordinator finds on a prompt or busy is waited for instead of blocking the task, so a checked implementation keeps its review. A diff longer than the read limit reaches the reviewer cut, with a note, not as an error. An attempt's time limit leaves out the time the machine slept (`pausedMs`). A cancelled task's unreconciled attempt keeps its checkout and agents but frees its run slot, and reconcile accepts an agent whose terminal is gone. The app reads `state.json` through `cat` when `readTextFile`'s 1 MiB is not enough. `prepare-worktree` with `pr: { headRef }` fetches that branch from origin and starts the run from it (`baseBranch` and `prHead` name it); `worktree-push` pushes an accepted run onto `prHead` without force, so a branch that moved is refused. A task created with `reviewOnly` (a second opinion) starts at its checks (`nextRole: "checks"`), run on the work already in the checkout, then goes to its reviewer whatever they say; a reviewer's changes_requested comes to the person instead of going back to the writer, and Resume starts again at the checks until someone asks for changes. While tasks need it, the Inbox asks the CLI once a minute (`{"action":"wake"}`) to start a coordinator if none is alive. With nothing to do for ten minutes the coordinator exits (its terminal goes with it, `hc run --rm`), and a command that leaves it work starts it again. An agent watch (`hc events`) that ends is opened again, at most every 30 seconds. An install that changes the runs code stops an idle coordinator, so the next run starts the new version; a busy one finishes first.

Each write also updates `state.rev`, a few bytes holding the state's revision. The run window and the Inbox poll that file and read the full state only when it changes.

`herdr-core` normalizes agent state (from `OSC 7501` and Herdr's agent integrations) into `agents()` and `hc get --json`. The UI reads `agents()` live (so Reviews and Alerts already surface `blocked` prompts and launch trust), while `coordinator.mjs` reads `hc get --json` (`statusOf`) at concrete checkpoints: readiness, post-Stop `agentWait`, post-report verification (after `reports/<attempt>.json` exists) and idle reaping. Mid-attempt `blocked` polling before a report is intentionally left out of the coordinator, and the coordinator itself never emits `OSC 7501` because it runs in a background `herdr-core` terminal (`hc run --bg --no-notify`) where emitting it would register a fake agent in `agents()` and the sidebar.

The fingerprint covers HEAD, tracked changes and untracked files that are not ignored. Review and decisions fail closed if it changes. Screenshots, videos and reports you attach are copied into private storage, hashed and bound to the reviewed fingerprint. The limits are 20 MiB per file and 100 MiB in total. Nothing here publishes evidence or session results.

### Cost of a run

The token scanner keeps, for sessions whose folder is a run worktree (`~/.herdr/worktrees/<repo>/<words>-<6 hex>`), the tokens of each five minutes. Its report lists them under `runs`: `{ id, folder, last, spans }`, a span being `[five-minute bucket, context tokens, output tokens]`. Only folders still on disk or still in the run queue are listed, newest first, up to 8,000 spans, which keeps that part of the report under 250 KB. `lib/run-cost.js` turns that into `{ output, context, total, minutes }` for an attempt or a run.

- An attempt's window runs from its assignment to its report, timeout or reconciliation (`endedAt`). `minutes` is the length of those windows.
- A session counts only when its folder is the run's worktree or inside it, and only for the five-minute spans that start inside the window, whose own start is taken back to its span. When the transcript the attempt recorded for its agent is one of those sessions, only that session counts. A span is whole: one that two attempts of a task share goes to the earlier attempt, so a task's attempts add up to its total.
- A run on existing sessions has no folder of its own: it counts time and no tokens. Tokens spent before this was recorded, and tasks already archived, are not counted.

A run can carry `maxAgentMinutes` and `maxTokens`. They are numbers to compare the cost against; nothing stops when one is passed.

Round, concurrency and per-attempt time limits bound the work. Remote checkouts, automatic account or model selection and provider spending limits are not implemented.

### Archive

The queue holds up to 200 tasks and 200 plans. When a new task or plan would pass that, the same archive runs first on its own, for every run, and the event log says so; only if nothing can go does the queue refuse. **Archive older than 7 days**, in a run's **History**, moves that run's finished tasks that have been idle for a week to `relevo-workflow/archive/<month>.jsonl`, with their events, and removes their evidence and reports from disk. A task stays in the queue while:

- its run is open and still reads it: an accepted task linked to a plan step, or the task a decision is linked to;
- another task that is not being archived depends on it, or its plan has unfinished tasks;
- its worktree still exists.

Records are written to a pending file first and join the monthly file only after the state is saved. A reported attempt keeps the first 2,000 characters of its prompt.

## Preferences, skills and input

Configured skills are explicit actions. A skill message carries the selected task's context and accepted preferences; sending a skill is not proof that it completed. The PR skill and account controls in Reviews are unchanged.

A preference has a run or project scope and stays pending until you accept it. Repeated matching corrections can suggest one; a one-off note is not learned. Accepted guidance appears in later task prompts and never grants permissions.

Native text fields accept system dictation as editable text. Nothing is sent until you send it.

## Installation and rollback

`scripts/live-relevo.mjs` installs the mod with a backup path. It preserves `config.js`, accounts, layouts, keys, run records and sessions. Its rollback launcher stops the coordinator before restoring code. Running agent sessions are not killed, and private state and evidence stay on disk. See [installation and rollback](decision-inbox.md).

This is a bounded coordinator for one task at a time per checkout. Breaking a goal into tasks and choosing agents stay with you, and accepting a result is always your action.

For the product goal, the research behind it and the engineering handoff, see the [continuation guide](workflow-continuation.md).

## Everyday use

Open a run to see **Needs me** first. Read the result and the evidence, then **Accept** or **Ask for changes**. Accepting advances the queue; dependent tasks continue only when their prerequisites are accepted and automation is on.

**Tools** (**T** in the run window) searches task actions, configured skills and agent sessions. Choosing a skill previews its command and recipient; **Queue skill** sends it. Queued work can change a pending result, so look at new changes before accepting. **Activity** shows who received each assignment and what they reported.

**New task** starts from the outcome you want. A run with no outcomes offers **Create first task** with its prompt filled in. **Start** creates and starts the task in one step; **Save for later** keeps it planned. Drafts survive switching sections and validation errors. Escape leaves a text field first, then returns to the queue, then closes the window.
