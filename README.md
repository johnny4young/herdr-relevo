# Relevo

A Herdr Desktop layout for running coding agents across multiple accounts:

- **Multi-account quota tracking, routing and handoff:** tracks 5h/7d Claude quotas alongside Codex (single or separate personal/work `CODEX_ACCOUNTS`) and Antigravity usage, routes new work away from full or near-full Claude accounts (`QUOTA_STRATEGY`), and hands off active sessions between accounts.
- **Cross-provider Second opinion, Deep review and dual-agent Runs:** runs Second opinion on uncommitted local changes in an isolated worktree snapshot with the repo's tests (Claude ↔ Codex) without interrupting the writer, runs multi-provider Deep reviews on whole PRs, and chains writer → checks → reviewer Runs.
- **Per-ticket time and token ledger:** records agent time per ticket/branch (`ledger.jsonl`) and tracks token usage per session and run.

It also includes a Reviews panel to answer waiting agents and triage PRs, a diff review pane that sends line, range and file comments back to the agent, Spaces grouped by folder, and alerts when CI or reviews change.

See [how Relevo compares with other agent managers](docs/comparison.md) (Claude Code `claude agents`, Conductor, Paradev, T3 Code, Vibe Kanban, Claude Squad and AWS CAO).

![Relevo](preview.png)

*The pictures use demo data; most are drawn from Relevo's own code with `node scripts/shots/readme.mjs`.*

## Whose turn is it?

Relevo answers one question across every agent, run and pull request: **whose turn is it?**

- **Needs me**: an agent asked (in a dialog, or with a question at the end of its message when Relevo's Claude hook is installed), a result or decision waits, someone asked for your review or opened a PR on your repos, your PR is failing.
- **In flight**: agents are working, CI is running, a merge is landing. Nothing to do.
- **Ready**: one key from done: land the PR, open the Desktop session.
- **Maintenance**: everything that can wait: merged worktrees, old PRs, stale branches, agent time.

Every row reads the same way, left to right:

| lane | body | edge |
|---|---|---|
| who holds it (● needs me · spinner in flight · ✓ ready) | what it is and the one reason it is here | its age and the one action |

Select a row for the rest: its checks, its files, its run, and every other action with its key. `j`/`k` move,
Enter runs the main action, `1`–`9` answer an agent, `x` selects in Maintenance, `?` lists every key. Relevo is
Spanish for relay: the work passes between you and your agents, and the list always says who is holding it.

![How to read Relevo: a row, a run, the three levels, ten keys and the symbols](screenshots/how-to-read.png)

## Runs: hand a task to two agents

The panel has two views. **Reviews** is described below. Besides review requests, it lists people's open PRs on your repos, asked or not, until you review their last push; Settings › Reviews adds orgs or other owners (`REVIEW_OWNERS`), and bots stay out. **Runs** is for work you hand off: one agent writes it, your tests run, a second agent reviews it, and the result waits for your decision. Its tab shows once you have a run; until then, `n` in Reviews starts one.

1. **New run** (`n`) takes a prompt (or **From issue…** to add a GitHub issue `#123` or URL below it, with safe delimiters; an issue from another repository asks first). Its first line names the run.
2. When a repository is focused, **Start run** launches immediately with prefilled defaults (`repo · own worktree · writer → reviewer`) chosen from accounts with comfortable quota room (automatically avoiding accounts full or filling within 15 minutes); **Choose agents →** opens the full setup window when you want to adjust agents, worktree or tests.
3. **Start**. By default the run gets its own worktree, `run/<slug>` under `~/.herdr/worktrees/<repo>/`, and its writer opens there in a tab. The reviewer opens in a second tab when the writing is done and its tests have run. If a writer (or a Claude or Antigravity reviewer) asks whether to trust the new folder, Runs shows it under Needs me with **Trust and continue**; Codex reviewers open restricted automatically without trusting the folder. **Existing sessions** uses agents you already have open in the repository instead.
4. The result appears under **Needs me**, in Reviews with its agents, attempt, tests, verdict and age, and in Runs on its run. Open it to read where it stands in one line, the writer's summary, the files it changed and who did what. **Review** (**D**, or a click on a file) opens the change beside the panel. Then accept (**A**, then Enter: **Accept and open draft PR**) or ask for changes (**R**). **Ask to fix** on a reviewer's finding marks it, and **Send feedback** asks the writer for every marked finding, whole, with your note. Accepting the last open task takes you back to Runs, on that run. A run the agents could not finish shows as **Stuck**; **See why** opens it on the reviewer's finding.

**Fix a pull request with a run.** On a PR of yours with failing CI, changes requested or unresolved comments, **Fix with a run** writes the prompt from GitHub (the failing checks and each unresolved comment with its file and line, since the agents work offline) and opens the run window on a copy of the PR's branch. You check it and press Start. **Accept and push to <branch>** commits the result and adds it to the pull request in one click; the push is never forced, so a branch that moved on GitHub refuses it and **Push to <branch>** stays to try again. When a PR carries `claude-pr-steward-watching` (or a label configured in `FIX_AGENT_LABELS` in `config.js`, which replaces the default — include it to keep it, or set `[]` to disable), Reviews notes that an automated agent is watching it, asks for confirmation before launching **Fix with a run**, and tells the run to inspect recent commits on the checked-out head first.

**A second opinion.** On an agent's row in Reviews with uncommitted work, **Second opinion** opens a reviewer of another provider beside it (Codex for Claude's work, Claude for Codex's), runs the repository's tests on a copy of the work as it is and sends the reviewer the diff. The reviewer opens in that copy and can write only its report, so the agent can go on working. The agent whose work it is gets nothing; the verdict waits in Runs under Needs me, and only if you ask for changes do they go to that agent.

### Bringing existing work into Relevo

Already started a branch in a linked git worktree outside Relevo (manually or with another tool)? You can hand it off to Relevo without recreating the checkout or losing uncommitted work:

1. Open **Maintenance** and select the linked worktree.
2. Click **Adopt as run**. Relevo checks that the worktree is one its repository records, reading its git in macOS's `sandbox-exec` like every run, and opens **New run** targeted at that worktree and branch while leaving uncommitted files and commits untouched.
3. Enter your prompt and click **Start run** (or **Choose agents →** to adjust accounts or tests).

**Coming from another tool?** A workspace in Conductor, Paradev or Vibe Kanban maps to a **Run** with a linked worktree, archiving lives in **Maintenance**, and diffs and checks live in the **Review** pane — see [the migration guide and comparison](docs/comparison.md#coming-from-another-tool).

**What Relevo will do:**
- Open the writer agent in that worktree, run your configured checks, and hand the diff (from the merge-base with the repository's default branch) to an independent reviewer.
- Keep a copy of your uncommitted work from before the writer starts, until the run is archived: `git show refs/relevo/attempts/<task id>/0` (files git ignores are not in it).
- Commit the reviewed tree directly onto the adopted branch when you accept (without running git hooks), and optionally push that branch to open a draft pull request. If the branch already has one open, nothing is pushed until you click **Push to <branch>**.
- Allow archiving the finished task once accepted or cancelled.

**What Relevo will not do:**
- Never moves, recreates, or deletes the adopted worktree or its branch when the run is accepted, fails, is cancelled, closed, archived, or deleted. Once the run ends, **Maintenance** and **Land** treat it like any other worktree; while it is open, they leave it alone.
- Never commits over commits you made after the review, and never changes the branch's upstream.

A git folder named `.git` makes the folder holding it the repository, as git itself does: a bare clone into `proj/.git` with worktrees under `proj/` adopts with `proj` as its repository. So does `--separate-git-dir /store/.git`, with `/store` rather than the checkout, which is what the after-accept hook runs in and `REPO_RUNS` path keys match.

Adopting is refused, with the reason on the row, when a run could lose your work or review something other than what it commits:
- a detached HEAD, the main checkout, a repository whose git folder isn't named `.git` (a bare `proj.git`, or `--separate-git-dir` to another name) or sets `core.worktree`, a default branch (`main`, `master`, `develop`, `dev` or the one origin names), or a branch with no commit in common with it;
- a merge, cherry-pick, revert or conflicts in progress;
- staged content that differs from the file on disk;
- local changes in files you told git to skip (`skip-worktree`, `assume-unchanged`), ignored files added by force, or a staged submodule change;
- an untracked symlink, or over 32 MiB of untracked files;
- a changed file whose filter Relevo can't run (any but Git LFS's, or Git LFS's without `git-lfs` on your login PATH): commit or undo it first. One changed during the run is refused on accept;
- a worktree another run has, or where a cancelled run's last attempt was never reconciled.

**Runs at a glance.** Each run is one row that answers three questions: what it is, what it is doing or wants **Now** ("3 results wait for your review", "stuck: the reviewer rejected it twice", "an agent is writing …", "needs a plan before agents start") and what it **Shipped** ("2 pull requests merged: #38, #42", "nothing yet"). Runs are grouped Needs me, In flight, Ready and Not started, with the counts as a legend and one action at the edge: **Review 3**, **See why**, **Open** or **Plan**. A click selects a run and shows **Edit**, **Close** and **Plan** (`e`, `c`, `p`); a second click or Enter opens it. A fix run sits under the deep review it came from, and a finished run says when it finished, newest first. Closed runs fold under "N older finished runs": **Archive** (`a`) or **Delete** one, or **Archive all**; runs closed over a week ago archive themselves, and **Saved setups** opens in place with one row per setup (name, repository, agents, attempts): **Start** fills a new task in the run window with it, and **×** removes it.

**A run opens in the panel.** Enter or a click shows its tasks under Needs me, Stuck and In flight, with the ones not started or done folded. A stuck task, selected, says **Why** in the reviewer's words. One whose writer is still its own offers **Try again**: one more try in the same worktree, with the findings you mark (all of them if you mark none) and a note. **Prepare a follow-up** starts a new task from the repository instead. Enter on a task shows the summary, each step with its check (who wrote it, the tests, who reviewed it, then you) and the decision, with one line on what accepting does. Esc goes back a level.

**What a run cost.** Under the summary of an open run, one line: agent minutes and tokens, each against the run's cap when it has one (a band that turns red at the cap; a cap never stops anything), attempts used, checks passed and pull requests shipped, with **Pause automation** or **Resume automation** at the edge. Tokens are counted for worktree runs, from the same report as the Tokens dialog.

**Attempts, side by side.** A selected task lists its attempts: who wrote it, who reviewed it, how long it took and how it ended. When a task was written more than once, **C** compares the attempts (the last three): what the reviewer said, tests, files changed, time, tokens and your note. **See what changed between them** lists the files that differ between the last two attempts.

![A run open in the panel, and one of its tasks with who did what and the decision](screenshots/runs.png)

**Accept several together.** In an open run, **x** selects a result that waits on you and **X** every result of the same repository. The bar at the foot says what holds for all of them ("all approved, all tests pass") or what does not; **Enter** accepts them at the revisions on screen and **Esc** cancels. Results of two repositories are never accepted together.

**Run it again.** An accepted or cancelled task offers **Re-run with changes…**, which opens a new task in the run window with its prompt, repository, agents and limits; nothing is sent until you start it.

The separate run window is for planning (prompt, repository, agents, plan) and for the deep views a task links to: **More** opens its full report, evidence and activity, where you can also defer or add a note.

**What accepting does.** In a worktree run, acceptance commits exactly the tree the reviewer saw to the run branch, with the hooks of the repository's hooks folder off. Anything changed after the review stays uncommitted. The button says **Accept and open draft PR**: it also pushes the run branch and opens a draft pull request whose description is the expected outcome, what the writer changed, the checks, the review and what nobody verified. A repository without an origin, or a failing `gh`, keeps the commit and says why; set `RUN_DRAFT_PR = false` in `config.js` to only commit. A run that fixes a pull request pushes onto it instead. These pushes leave that hooks folder off too, because agents can edit the hooks a repository keeps in its files. New Git LFS files need its `pre-push` hook, so a branch that has some is not pushed: Relevo says so and you push it yourself. **Remove worktree** keeps a branch that has commits. A cancelled run offers **Discard worktree**. Accepting never approves, merges or pushes anything by itself.

**Files a worktree needs.** A new worktree has only tracked files. List the ignored files a run needs, such as `.env`, in a `.worktreeinclude` at the repository root, in `.gitignore` syntax; they are copied into each run's worktree.

**What a run agent can touch.** Its worktree and its own report, nothing else. Codex runs with `workspace-write` and its own default model unless `RUN_CODEX_MODEL` is set in `config.js`. With `RUN_SANDBOX = true`, what Codex asks for goes to you, even if your own Codex config names another reviewer; `RUN_CODEX_APPROVAL = "approve-for-me"` lets Codex review it instead. Claude runs in auto mode, and with `RUN_SANDBOX = true` in `config.js` its Bash also stays in the OS sandbox with `allowNewRepositories` disabled (overriding user settings), where auto mode still reviews each command (Claude Code 2.1.345 and later), so a command it blocks fails the step as it would without the sandbox; its file tools cannot edit Relevo's state, mods or settings, and writing its progress and report never asks. A reviewer also can't read credentials such as `~/.ssh`, `~/.aws` or the `.env` in its checkout: Claude's reads nothing outside its checkout unless your own rules allow it, Codex's nothing else in your home folder, and Antigravity's is given rules that deny those credentials, Gemini's config files and the commonly named `.env` files at the root of its checkout (not nested ones), and asks before reading outside the checkout unless your own rules allow it; flags in your `agy` launcher, or hooks the repository defines, can get around those rules, and Relevo checks neither. Codex reviewers also force the checkout untrusted (`projects.<root>.trust_level="untrusted"`), so project-local `.codex/config.toml` (including repo-declared MCP servers and hooks) does not load while your user-level Codex settings stay intact. Relevo verifies both before opening or restarting a Codex reviewer — trying its file permissions on the checkout with `codex sandbox -P` and checking via `codex app-server` that the override took effect and no project config layer is active — and refuses to open one where either check fails or the Codex CLI does not support them. Nor does it open one when your Codex `launcher` has `--sandbox` (`-s`), `--yolo` or `--approve-for-me`, which don't go with those permissions; it can't see them inside an alias or a wrapper script. With `--add-dir` in that launcher, Codex itself refuses to start a reviewer. A `--profile` (`-p`) there stays, but the `codex app-server` check runs without it, as Codex takes none there: it doesn't see what the profile sets, such as its own MCP servers, though a profile can't make the checkout trusted again. One hidden in an alias or a wrapper script makes that check fail, so no reviewer opens. A Claude reviewer has no shell at all and starts without your hooks; a Codex reviewer never stops to ask, so what your hooks or instructions start outside its sandbox just fails.

**Starting a run.** A new worktree makes writers (and Claude or Antigravity reviewers) ask whether to trust it. Runs shows that under Needs me with **Trust and continue**, which answers yes in the agent's tab; nothing is trusted without that click. Codex reviewers keep the folder untrusted and open restricted automatically without changing saved trust, also when restarted after a reboot; Relevo tells you if a restarted one doesn't get past that, unless you closed it. If a reviewer still asks to be trusted while a run starts, **Trust and continue** first checks that the checkout has no Codex config that would load. A restarted reviewer's question doesn't show in Runs: you answer it in its tab, without that check. A reviewer that doesn't open leaves its task stuck under Needs me, with the reason and **Try again**. The terminal that opening left closes once the task moves on, unless it is in use.

**While it works and when it reports.** The writer says what it is doing, how far along it is and how long it thinks is left; the run shows that line. The reviewer lists its findings by level: blocker, major or minor. Only a finding at major or above sends the work back for another attempt; lower ones reach you as notes beside the result, with what the reviewer could not run or prove. Set `RUN_MUST_FIX` in `config.js` to `"blocker"` or `"minor"` to move that bar. What each agent is told lives in `mods/relevo/runtime/roles/executor.md` and `reviewer.md`.

**Limits.** Each run has a maximum number of attempts and minutes per attempt, and two runs work at a time. A message Relevo cannot confirm was delivered is never sent again: the run waits for you to look at the agent and reconcile it.

**More than one result.** **Review a batch** previews and accepts several results of one repository at once. **History** keeps finished tasks; **Archive older than 7 days** moves the ones the run no longer needs to `relevo-workflow/archive/`, which stays searchable in place under the **Archive** fold in Runs.

**Keys.** In Runs: **j/k** or **↑/↓** select, **Enter** opens the run or the task, **Esc** goes back, **N** starts a run, **G** goes to the next run, **W** opens the run window, **E** opens the run's details, **?** lists every shortcut. On a task: **A** then **Enter** accepts, **R** asks for changes (Command-Enter sends them), **D** opens the diff, **C** compares its attempts. In an open run: **x** and **X** select results, **Enter** accepts the selection, **Esc** cancels it. In the run window: **1–5** switch views, **N** starts a task, **P** opens the plan, and Command-Enter submits the prompt or a change request.

A run can also carry a plan of steps, an owner and a priority, and group the PRs and local changes that belong to it: **Edit**, then **Planning…**, shows them; a run that already has any of them shows them straight away. Saved setups and "Wait for earlier tasks" appear in the run window only once there is a setup or a task to use. Relevo counts on this machine how often each part of Runs is opened (`relevo.runs.uses` in its shared state: new runs, fixes, second opinions, Plan, Compare, batches, setups, planning), to keep what is used. See [how the coordinator works and its limits](docs/proposals/workflow-runtime.md), the [keyboard guide](docs/proposals/goal-ux.md) and [how to install and update](#update).

## Native Decision Inbox preview

Try the goal-aware Inbox inside the real Herdr app, in an isolated local profile with fictional data. See the [native preview instructions](docs/previews/native-decision-inbox.md). It keeps the existing Inbox and does not change your installed configuration or connect to real agents.

To inspect your actual saved workspace/tab metadata without connecting the preview to live agents, use the separate [local metadata snapshot](scripts/SNAPSHOT.md). It keeps real names and relationships, marks missing goals and states as unknown, and does not import accounts or credentials.

## What it does

### Every repo under its folder

Spaces groups your spaces by folder (one per account context, plus any you add with the folder button) and gives each
repo one row: its branch when it is not main, how far it is ahead or behind, how many files changed and whether an
agent there needs you. A worktree sits under its checkout. Drag a space onto a folder to keep it there. The list
order is the spaces' order, so Herdr's `⌃1`…`⌃9` go to the row you see. Spaces on another machine group under it,
with a server icon and a dot on each avatar in that machine's color; a machine Herdr can't reach says **offline** and
its rows dim. One waiting for a password says **needs login**, with **Log in** to type it in a new space here; once
its SSH key works, Relevo logs it in again by itself when it is back. A folder's `+` always opens on this computer. Now lists another machine's agent when it asks
you something, and Maintenance its terminals to tidy, each with that machine's dot.

Every space shows what runs in that repo: each command that runs, listens on a port or failed (Restart, Stop
and Close on hover; a resting shell stays out), and servers started in other apps ("vite in Ghostty :5173"). Agents and Claude sessions are listed in
Agents only. Nothing is folded until you fold it: a space's chevron closes it (its port then shows on its row), and
it stays closed. A repo with a terminal or server but no space is a "no space" row in its folder, with `+` to give it
one.

The Agents list has one section per state, **Needs me**, **Done**, **Working** and **Idle**, and shows every agent;
a section folds only when you click its header.

![Spaces by folder with what runs in the open repo, beside the Agents list](screenshots/spaces.png)

A repo's open PRs in Reviews show on its row, red when one needs you; a click opens Reviews showing only that repo.
Spaces with nothing going on for over a day go to the end of their folder under "3 quiet for over a day", which folds
them on a click and offers **close 3** (it asks once more). Nothing closes on its own.

### Answer agents without leaving your work

A waiting agent's question shows in Reviews with its choices, its preview and a note field. Click a choice and
the agent continues; multiple choice gets a Submit. Any other time, `⌥⌘S` sends a message or one of your saved
replies, like "commit and push". `⌥⌘E` finds a past Claude, Antigravity or Codex session of this repo and resumes it with its account. An Antigravity or Codex session a tab here has is left out, and one that another program may have says **may be open**.
When an agent rests with 150k tokens or more of context and its prompt cache is gone, `⌥⌘S` also offers **/clear first** and a new agent from a note.

![An agent's question answered from Reviews](screenshots/answer.png)

### See what happened while you were away

Back after ten minutes or more, a card at the top of Reviews lists which agents finished and what they said last,
which ones wait for you, what changed on your PRs and how much quota and agent time went. Click a row to go there.

![While you were away: a finished and a waiting agent, a PR and quota spent](screenshots/away.png)

### Review a whole PR, then hand the comments to its agent

Click a line or shift-click a range, comment, and **Send to agent** (or **Post draft review** to save them as a pending GitHub draft review on the commit you reviewed; commit and push the commented files first). Jump between hunks with `n`/`p`, search the diff with `/`, and switch files with `[`/`]`. Your PR cards open the PR against its base even
when the branch isn't checked out.

![The review pane with range and line comments](screenshots/review.png)

### Move work between your accounts

Each quota bar says when it runs out at the current pace. Click an agent's account chip, or press `⌥⌘A`, to continue a
conversation on another account you hold (for example, between personal and work accounts); an alert offers the same at 95% (while you wait for resets, it only says when the quota resets).
Between Claude accounts, the next one resumes a copy of the conversation; to or from Codex, it starts from a note with
the last screen and the working tree. The popup shows how much room each account has left and which of the two it will
do; a number key picks one. `⌥⌘N` starts a new agent on the Claude account with the most room left.

On your first Claude-to-Claude resume handoff, Relevo asks whether to **Let Claude ask** (leaving Claude Code's own
account-switch confirmation prompt enabled in the new tab; Relevo warns when the tab is waiting for your response or hasn't reported, also after **Pull here** or **Reply**) or
**Skip prompt** (opt-in `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` in the resumed process environment). Claude Code's
`--allow-account-switch` flag only works with `--print`, so interactive tabs use that environment variable when opted in.
Your choice is saved as `HANDOFF_ACCOUNT_DIALOG` (`"ask"` or `"skip"`) in `config.js` as you answer, even if that
handoff then fails, and can be changed any time in Settings. The popup closes, and a notice tells how the handoff ended.

![Account usage: one account about to fill, with Continue with…](screenshots/handoff.png)

### Accounts and provider terms

Relevo's multi-account support is for accounts you hold for separate purposes, such as personal and work accounts or
different providers. Follow each provider's current terms and usage policies for your accounts:

- Anthropic: [Consumer Terms](https://www.anthropic.com/legal/consumer-terms), [Commercial Terms](https://www.anthropic.com/legal/commercial-terms), [Acceptable Use Policy](https://www.anthropic.com/legal/aup)
- OpenAI: [Policies](https://openai.com/policies/)
- Google: [Terms of Service](https://policies.google.com/terms)

### See where your tokens go

`⌥⌘U`, the clock button in the bottom status bar, or **Usage** inside the Account usage popup opens **Tokens & Usage**: output and new context by surface (Claude Desktop, terminal, automatic sessions, Codex, Antigravity), project, subagent type and day. It reads the transcripts on your Mac and sends nothing anywhere.

![Tokens by surface, project, subagent and day](screenshots/tokens.png)

### Claude Desktop and other terminals too

Claude Desktop sessions and Claude Code background sessions (`claude --bg`, `/background`) that ask you something or wait for a review show in Reviews and in the Agents section of their state (see [how Relevo compares to `claude agents`](docs/comparison.md)),
and so does Claude Code started in Terminal, iTerm, VS Code or any terminal outside Herdr. Each says what it is
doing or asks, and a click opens its last message in place, with **Desktop** (opens it in Claude Desktop), **Open here** (which runs `claude attach` in a tab of its repo space), or **Show <app>**. With Herdr behind another app, alerts use native OS notifications when Herdr offers them, and a click lands on the agent. Otherwise they reach macOS through `terminal-notifier`, where a click lands on the agent too, or `osascript`.
While a tab is attached to a background job, Reviews leaves that job out. Switching sessions inside `claude attach` keeps
the first job hidden and can list the new one twice. Background jobs get no tab labels or permission-request notes.

A Desktop session whose transcript is in one of your Claude accounts can also go on in Herdr: **Pull here** opens it in a tab, **Reply** answers it from its card, and **Fork…** hands it to another Claude account. Each starts Claude with `--resume` and `--fork-session`, so it works on a copy and Desktop's session stays as it was. **Fork…** is refused when the other account's file for that session has turns this one lacks.

With an Antigravity account, the conversations you typed in with its CLI outside Herdr are listed in Agents too, with **Resume here** once their turn ends. Those of its IDE are not: its CLI can't resume them.

### In the Dock and the command palette

The Dock icon shows how many things need you in Reviews, with Herdr in front or not. The command palette (⌘⇧P) lists
Relevo under its own group: Reviews, Runs, New run, Review changes, Next waiting agent, Handoff, Quick replies, Find a
session, Open this branch's PR, Checkouts here, Find file, Tokens, Week and Settings. While the window can't be seen
(minimized, on another Space, covered or on a sleeping display), what only paints waits, and quotas and PRs, which feed
alerts, are read less often.

⌘-click on a GitHub pull request link in a terminal opens it in Review when its repository is cloned under your repos
root (as origin, or upstream in a fork); any other link opens as before. In Runs, the mouse's back button goes up from a
task to its run and to the list, and forward goes back in; in a Review opened from a decision, back returns to it. A new
run's **Attach files…** lists the files you pick under `Files:` in its prompt. A landed PR's worktree waits for its
space's programs to stop before it is removed.

### Other agent CLIs, found for you

Reviews looks for the agent CLIs Relevo knows (Claude Code, Codex, Antigravity CLI) on your login shell's PATH. One it
finds that is not in `config.js` shows in Now under **AGENT CLIS** with **Activate**, which adds its account, or **Ignore**.
One in use whose Herdr hook is outdated or missing offers **Update hook** (`herdr integration install`). An activated
CLI gets a chip, a tab from the accounts list and handoffs, and writes or reviews in Runs, Deep review and second
opinions. Antigravity writers run in auto mode, which approves edits and safe commands and asks for the rest; its reviewers get rules that let them write reports without asking and deny commands, MCP tools, URLs and writes to their checkout (limits under Runs), and none opens in a folder whose path has `(`, `)` or `*`. Its quota is agy's
own usage report, every five minutes: the sidebar shows a row for each model group (Gemini, Claude/GPT), and the group
of the model in its settings decides when the account is full. While one of its agents reports "quota reached", the
account counts as full until the reset time it gives. Settings turns each one on or off.

### Land a PR, and review only what changed

**Land** merges a ready PR at the commit you saw, follows the workflows the merge starts and removes its worktree
when nothing would be lost; the card reads "Landing…" from the confirming click and stays a minute once landed.

**Land N in order** shows above the ready PRs when a base branch has two or more: arrange them, leave some out, and
confirm once. Snoozed PRs, and those with an agent at work on them or on their base, aren't offered. Each merges at the
commit the list shows. From the second on, Relevo first updates the branch with GitHub's **Update branch** and waits for
the checks that had passed; the only new commit it accepts is that update, with the PR's change as you confirmed it. It
stops, and says why, at new commits, a conflict, a red check, an unresolved comment, a comment or review someone else left
since the PR you saw (an approval doesn't count), a confirmed check that doesn't run on the updated branch, or a base
with a merge queue, and when the computer sleeps for more than five minutes. It goes on with Reviews closed; **Stop** ends
it before the next merge. A train's PRs keep their worktrees. `t` on what landed tells the agent at rest in the clone.

The review pane colors code by language and, with nothing uncommitted, opens on the branch's changes. **Since I looked**
shows only what the agent changed after your last look, and **Viewed** marks files until they change.

![A selected PR names the check that failed, with Land on l](screenshots/land.png)

![Since I looked, with one file marked viewed](screenshots/since.png)

### Start one task in several repositories, and watch the agents

`⌥⌘K` opens **Dispatch**: pick repositories among this computer's spaces (`a` takes those with open PRs), an account, and
a skill you type often or a prompt of your own; `⌘↵` starts an agent in each, in background tabs. A repository where an agent
is working is left out. The CLIs take a first prompt only as an argument, which your other programs can read, so keep
secrets out of it. `⌥⌘O` opens **Fleet Wall**, up to four live terminals side by side (six in a wide window), those that
need you first.

### Deep review a pull request

**Deep review** on a PR of yours opens a dialog with one line per reviewer, up to six (two by default): its account, its
model (the ones it used here lately first) and its effort. "Remember for next time" keeps the choice, and Settings › Deep
review is the base. Each reviewer reads the whole PR against its base, in a worktree of its exact head, with the
repository's tests and the PR's checks on GitHub, and closes its tab once it reports. Their findings meet in Runs as one
page, merged where they agree ("Both"): **Post as draft review** leaves them on GitHub as a pending review for you to edit
and send, and **Fix with a run** starts a run at once that gives every finding a verdict (Fixed, False positive, Won't fix
or Needs your call). The fix sits under its review and reads against it: "1 of 2 majors handled · 1 left", what it handled
and the minor notes, with **Ask to fix** on what is left. Accepting it pushes to the PR's branch. A fix that runs out of
tries offers **Try again**, one more try in the same worktree with the findings you mark. The ▾ beside **Deep review**
runs the review skills you use most, such as `/code-review`, on the PR. Codex is offered only where it is installed and on.

**Claude Opus 5.6 and zero data retention.** Since Claude Code 2.1.354, `opus` is Opus 5.6 on most plans and providers. It
requires data retention unless [your organization is confirmed for zero data retention with it](https://claude.com/changelog/claude-opus-5-6-data-retention);
Free, Pro and Max plans see no change. To stay on Opus 5.5, use `claude-opus-5-5` as the reviewer's model, or set
`ANTHROPIC_DEFAULT_OPUS_MODEL` to it under `env` in that account's `settings.json`. Opus 5.6 and Sonnet 5.6 also start at
medium effort, and a level you saved for 5.5 doesn't carry over: choose one for each reviewer.

**Approved repository review rules (`REVIEW_RULES_SOURCE`).** Optionally set `REVIEW_RULES_SOURCE` in `config.js` to
load approved review rules from a local file (`"~/rules.md"` or `"/path/rules.json"`) or a GitHub repository
(`"owner/repo:path/to/rules.json"` or `{ repo, path, ref }`) into Deep review and Second opinion. When unset or `null`,
nothing is read. In a Markdown file every top-level bullet (`-`, `*`) or numbered item (`1.`, `1)`) is an approved rule.
It is sent as written, with everything under it up to a heading, the next item, or a blank line and unindented prose:
nested bullets, fenced examples, the text after them. Headings, prose, HTML comments and other fenced code are not
rules. A rule applies only where its scope says so, on the rule, its section or the file's front matter (`repo`,
`repos`, `scope`, `stacks`, `paths`): `global` or no scope applies everywhere, `owner/repo` only there, `repo` only when
the file belongs to the reviewed repository, and any other scope nowhere. From a Centinela `learnings` file only
`active` learnings count; stack and suppressed ones are left out. `paths` tell reviewers which changed files a rule is
for. A GitHub file is cached for 24 hours, and the old copy is used if GitHub can't be reached. The rules go to
reviewers fenced as read-only data, up to 6 KB, and one over 400 characters, or whose example has no clear end, is left
out, not cut. The review in Relevo lists the applied rules, how many were left out and why, and any error reading them;
**Settings → Health** shows the error too, and both say when a file gives no rules. Relevo does not add that list to the
draft it makes on GitHub and tells reviewers not to quote the rules, but the draft carries the reviewers' own words, so
read it before you send it if the rules are private. Close every code fence in a Markdown file: after one left open,
rules can be read as code, and the review says so.

![A deep review of a PR with two reviewers, and its fix with one major left and marked to fix](screenshots/deep-review.png)

### Resolve conflicts, and see what each turn cost

A PR with merge conflicts offers **resolve conflicts**: an agent in a worktree of its branch that merges the base
and pushes without `--force`, then watches CI until it passes. Past 90% of its quota, the repo's account hands the
skill to the one with the most left. When an agent's turn ends, a receipt says what it took and how much went to
subagents; a heavy one gets an alert.

### Edit files in the panel

Right-click in Files to create, rename, trash, reveal or copy a path. Edit a preview and save with ⌘S; a change on
disk while you edit asks **Reload** or **Keep mine**, so nothing is overwritten silently.

![The Files panel's menu and a file being edited](screenshots/files.png)

### Every checkout, one click away

The panel bar's selector lists every checkout of the repo with uncommitted files, ahead/behind and last use. Merged
worktrees that are safe to remove go in one Confirm. When your PR merges, the toast takes you to its worktree.

![Maintenance: what is safe to remove, what needs a look and what is old](screenshots/worktrees.png)

## Install

1. Install the community mod it uses, [issues](https://github.com/jankeesvw/herdr-issues) (from herdr.dev, or copy
   its folder into `~/.config/herdr-app/mods/`). `relevo install` and `relevo doctor` also print the command when it is missing.
2. Install Relevo into `~/.config/herdr-app` (needs Node.js >= 26.15.1, see `.nvmrc`). It copies the five mods and the
   layout, creates `mods/relevo/config.js`, and adds the keys you don't have to `keys.json`; a key you already use stays yours.
   It installs on Linux too, but Relevo's git needs macOS's `sandbox-exec`: there, Spaces, Files, Reviews, the review
   pane, Maintenance, Save patch and Runs don't run git.

   **Homebrew:**

   ```sh
   brew install johnny4young/tap/relevo
   relevo install --dry-run
   relevo install
   relevo doctor
   ```

   **Release installer (no clone, SHA-256 verified):**

   ```sh
   curl -fsSL https://github.com/johnny4young/herdr-relevo/releases/latest/download/install-release.sh -o install-release.sh
   sh install-release.sh --dry-run
   sh install-release.sh
   ```

   It adds no `relevo` command: pass `doctor`, `uninstall` or `--only` to it, as in `sh install-release.sh doctor`.

   **From a clone:**

   ```sh
   git clone https://github.com/johnny4young/herdr-relevo
   cd herdr-relevo
   ./install.sh --dry-run
   ./install.sh
   ```

3. Switch to the layout (`ctrl-shift-l`) and open **Settings** (the gear button in the bottom status bar, or inside the Account usage popup): your accounts, the GitHub
   orgs that use each one, and where your clones live. It writes `mods/relevo/config.js`, which you can also edit.
   Since Claude Code 2.1.347, an account with its own `CLAUDE_CONFIG_DIR` doesn't load `~/.claude/CLAUDE.md` or `~/.claude/rules`: **Health**, in Settings, shows it and offers **Share my instructions**.

Only want some of it? Settings → Panels turns Spaces, Agents, Tabs, Files, and Reviews and Runs on or off. A panel
turned off is hidden at once and its mod no longer starts at the next launch. `relevo install --only spaces,agents`
(or `./install.sh --only spaces,agents`) makes the same choice at install; later installs keep it, and `--only all` brings everything back.

### Requirements & Herdr compatibility

- **Herdr Desktop required:** Relevo requires **Herdr Desktop** (`herdr-app` + `herdr-core` / `hc` with `hc ls`, `hc get --json` exposing `state`/`status_ms`/`labels`, `hc read`, `hc run --bg`, and `hc send`). It does **not** work with standalone **Herdr TUI (`v0.9.x`)**, which does not load JS mods or layouts or share `herdr-core` agents.
- **Supported version:** **`herdr-app 0.1.19+`** is supported and recommended (verified on `herdr-app 0.1.21` / `hc 0.1.23` via `node scripts/relevo.mjs smoke`). Earlier Desktop builds (`0.1.12`–`0.1.18`) degrade some optional runtime calls, but are **untested and unsupported** (`mods/relevo/mod.json` declares `link_handlers` and `palette` from `0.1.18+`).
- **Herdr APIs by version (reference):**
  - `0.1.12+`: `terminal.pin`.
  - `0.1.13+`: `terminal.search` (`cmd-f`).
  - `0.1.18+`: command palette (`palette`), hidden-window throttling (`window().visible`), and `link_handlers`.
  - `0.1.19+`: native `AgentInfo.since`, `terminalRows` / `terminal.send_key`, `.blur()`, and **Settings › Look** layout options (`Compact sidebar`, `Fold sub-agents`, `Pane gaps`).
  - When Herdr offers it: native OS notifications (`systemNotify`). On macOS they need Herdr running as an app and allowed in System Settings › Notifications. Relevo can't tell when they aren't allowed, so if no alert arrives, choose `terminal-notifier` in Settings › Alerts (`ALERTS_VIA` in `config.js`). Without `terminal-notifier` installed, alerts then show through `osascript` and a click on one doesn't open the agent.
- **Node.js:** `26.15.1+`, which fixes CVE-2026-143945.
- **CLI tools:** `git`, the GitHub CLI (`gh auth login`), `claude`, and optionally `codex` on your `PATH`. Run `node scripts/relevo.mjs doctor` to check installed files, keys and required tools.

Waiting agents are answered from Reviews for Claude Code and Codex. Codex asks open questions only in Plan mode; in any
mode, it can also stop to ask for command approval depending on your approval settings (and `RUN_CODEX_APPROVAL` for
runs). Answering those from [Glance](docs/glance.md#optional-codex-command-approvals) is off by default; keep it off
while any Codex agent has network access.

## Update

Herdr doesn't update mods from others, and adding Relevo again installs a renamed second copy.

**Homebrew:**

```sh
brew upgrade johnny4young/tap/relevo
```

With Herdr open, Relevo installs that version into Herdr within a minute or so, and says so. It waits while a run is
active, a dialog is open, or a panel holds unsaved text or an action under way; **Settings › About** says which, with
**Update now**. If the install fails, it says why there, with **Retry**. `relevo install` does the same by hand; run it once after upgrading
from 0.32 or older.

**Release installer (no clone):**

```sh
curl -fsSL https://github.com/johnny4young/herdr-relevo/releases/latest/download/install-release.sh -o install-release.sh
sh install-release.sh
```

It downloads, SHA-256 verifies and installs the latest release (or `--version <X.Y.Z>`), then runs `doctor`.
`relevo update` does the same from Homebrew, and `node scripts/relevo.mjs update` from a clone.

**From a clone:**

```sh
git pull --ff-only
./install.sh
node scripts/relevo.mjs doctor
```

Settings › About shows the Relevo and Herdr versions installed, and says when a newer release is out (`relevo --version` prints the CLI's version).

After upgrading Node.js, run `relevo install` (`./install.sh`, or `sh install-release.sh`) again. If you use Glance, also stop and start it (`glance stop`, `glance start`)
and its forwarder (`glance forward stop`, `glance forward`): each keeps the Node it started with.

Mods reload by themselves. An update replaces only the files it installed and you left alone. A file you changed stays,
with the new one beside it as `<file>.new`; your `config.js` and your own icons are never touched. Whatever it replaces
goes to `~/.config/herdr-app/relevo-install/backups/`, which keeps the ten newest installs. The first run over files
you copied by hand replaces them, with that backup. `relevo uninstall` (or `node scripts/relevo.mjs uninstall`) removes what it installed and you didn't change.

`doctor` also says what is left for you: the hook, when an account's copy is missing or outdated (the warning gives the
command), and the space-folders mod, which Spaces replaces since 0.8.0 with the same folders. On an Intel Mac with
Codex on, it warns that OpenAI ends support for the Codex CLI there on 2027-01-15. For a bug report,
`node scripts/relevo.mjs doctor --json --redact` prints it as JSON with your folders and accounts hidden
([docs/doctor.md](docs/doctor.md)). This is the way to update
any earlier install, including one made with `scripts/live-relevo.mjs`, which installs only `mods/relevo`.

### After Herdr updates

Herdr's mod API and `hc` still change between releases. A minute after the window opens on a new herdr-app or hc
version, Relevo loads each of its installed mods with `herdr-app check` and tries the read-only `hc` calls it relies
on (`ls`, `get`, `read`). It stays quiet when that passes and shows an error naming the first problem when it doesn't.
It runs once per version pair; `node scripts/relevo.mjs smoke` runs it by hand, and `doctor` warns while the
installed versions are untested. It catches mods that no longer load and changed JSON, not changes in behavior.

Relevo's keys live in a `layout:relevo` section; if yours are under `global`, move them so they only act while Relevo
shows.

## What it reads and runs

- Spaces runs `git rev-parse` once on discovery and `git status --porcelain=v2 --branch` on refresh in each space's folder, with optional locks
  off so it never holds `index.lock` while an agent commits.
- The panels' git (Spaces, Files, Reviews, the review pane, Maintenance and Save patch) runs in macOS's `sandbox-exec`:
  it can start only git's own programs, reach no network and write only the files that action needs, so a folder an agent
  changed can't make it run anything. They need git 2.40 or later (the Command Line Tools for macOS 14 ship 2.39) and show
  "git not run" without it or without `sandbox-exec`. Attributes are off in these reads, so
  files that Git LFS, nbstripout or another filter changes on checkout may show as modified there.
  A pull request session's worktree is checked out the same way, without filters or the config's hooks: Git LFS files
  arrive as pointers until `git lfs pull`.
- A run's git runs in the same sandbox, from making its worktree to removing it, with no hook. The worktree's attributes
  still apply, but the only filter that runs is Git LFS's. A run that changes a file another filter handles (git-crypt,
  nbstripout) isn't committed for you: Relevo says which file. Git and git-lfs are the ones your login shell finds, from
  its absolute folders; while git-lfs isn't there, a run that changes a Git LFS file is refused. A run's new worktree gets Git LFS files whose objects are
  already in the repository; the others arrive as pointers until `git lfs pull`. Fetch and push run outside the
  sandbox, from the base repository, over https, ssh or a local path only, without submodules. Maintenance's **Push
  backup** pushes the same way, with no hook, and reads the remote it names from there: a backup whose commits add Git
  LFS files isn't pushed, and Relevo gives you the command to push it yourself. Restacking a pull
  request rebases outside the sandbox too, with no hook and only your global or system config's programs, so that it
  merges by the attributes and signs as you do; it stops rather than drop a commit's signature. In-place runs and
  second opinions work in a checkout with its own `.git` folder, a worktree or a submodule; a separate git folder, a
  `.git` link or a nested submodule isn't supported. A second opinion can't run while a file another filter handles
  looks changed or is new, and isn't committed for you: Relevo names the files before it reads any of them into the
  repository. Deleting one needs no filter and goes through.
- Every 30 seconds while the window is in front it runs `netstat -anv -p tcp` (`lsof -iTCP -sTCP:LISTEN` where that
  can't name each port's process), `ps -ax -o pid,ppid,comm` and `lsof -d cwd` for the listening processes, to show each
  terminal's ports and servers started in other apps under your home folder. For a shell an ended Claude session left it
  also asks `ps`, `stat` and `pgrep` if anyone typed in it later than 5 seconds after that or something runs in it, again when you press **Tidy**.
  Nothing is written. On Linux, input typed within about 8 seconds of the last read may not be recorded, so **Tidy** can offer
  a shell you just typed in; a shell with a command still running is never closed.
- Every 45 seconds while the window can be seen it reads CPU load, memory and disk for the pressure pill with `sysctl`
  (`vm_stat` without a memory level) and `df`, or `/proc` and `df` on Linux.
- When the Sidebar opens, and after its three-second tick comes over ten seconds late, it runs
  `sysctl -n kern.sleeptime kern.waketime kern.boottime`, and `/usr/bin/perl` to compare the system clock that counts
  sleep with the one that doesn't. That tells the Mac's sleep, however many times it woke, from a closed Sidebar, so
  a sleep of over two minutes doesn't count as agent time.
- Once when Reviews opens, and on its refresh, runs `command -v` for each known agent CLI and `herdr integration status` in your
  login shell; **Update hook** runs `herdr integration install <cli>`.
- When Settings opens, and on Health's **Refresh**, runs your Codex `launcher` with `--version` and, once per version, `codex features list` with the arguments Relevo gives a writer and a reviewer. That opens no session and sends no prompt. **Health** says if Codex refuses one of them or calls it deprecated; what Codex checks only as its screen opens is not covered.
- When Settings opens, and on Health's **Refresh**, reads the `CLAUDE.md` (and the files it imports) and `rules` of `~/.claude` and of each other Claude account's folder. It changes them only when you click **Apply** in **Share my instructions**: it adds `@~/.claude/CLAUDE.md` at the top of the account's `CLAUDE.md`, with a `CLAUDE.md.relevo-backup-<time>` beside it, and links `rules`. A `rules` folder or a `CLAUDE.md` that is a link stays as it is. Dismissed accounts are kept in `~/.local/state/relevo/claude-instructions.json`.
- Before each Codex session it opens, runs your Codex `launcher` with `--no-daemon --remote ws://127.0.0.1:1 --version`, which connects to nothing and opens no session. If that works, the session starts with `--no-daemon`, so its commands run in its own terminal and not in Codex's shared background server. If not, the session starts as the launcher is written. Then a line in the terminal says so, unless a second try (`resume` with the same options and `--help`) shows that the launcher already passes `--no-daemon` or `--remote`. Codex before 0.156 and a launcher that ends in a `#` comment get that line. A launcher that does more than start Codex does it on each try too; with `op run`, 1Password can ask at the first try.
- A `--profile` (`-p`) in your Codex `launcher` is left out where Relevo asks `codex app-server`, which refuses it: the reviewer's config check and the quota read. That needs `codex` or `codex@version` as the command (a path to it works too), alone or after `VAR=value`, `command`, `exec`, `nohup`, `noglob`, `nocorrect`, `time`, `env` (`-i`, `-u NAME`), `nice` (`-n N`), `caffeinate` (`-dimsu`), `npx` (`-y`, `--yes`), `bunx`, `mise exec --` or `op run --`, and `-p` needs its value right after it. Written another way, such as `codex-nightly`, `npx -p` or a wrapper that passes `-p` on, those reads fail and the Codex reviewer doesn't open.
- Runs `git`, `gh`, `hc`, `node` (for `codex app-server` quota reads and the Runs coordinator), `cat` (the hook's notes of a permission the screen cuts), `find` (to look for repos in a worktree's ignored folders) and the launchers in `config.js`; Files runs `/usr/bin/trash`, `open -R`, `mv -n` and `mkdir`. Links, folders and files open with `open`. On Linux, `xdg-open` takes the place of `open`, and `gio trash` or `trash-put` that of `/usr/bin/trash`. When the optional `relevo-labels.sh` hook is installed alongside `relevo-ask.sh` and Reviews is open, `PermissionRequest` approvals can be answered directly via the hook's official decision JSON instead of terminal keypresses. Run and Deep review agents start with a small `PATH` guard (`relevo-workflow/guard/bin`) that prevents accidental `hc server stop|restart|update` or `pkill herdr-core` calls from terminating the live Herdr session.
- **Multiple Codex accounts (`CODEX_ACCOUNTS` and `CONTEXTS[].codexAccount`):** When you hold separate Codex accounts for different purposes (such as personal and work, not for quota pooling), configure `CODEX_ACCOUNTS` in `config.js` or **Settings › Codex** with each account's `launcher` and `home` (relative to `$HOME`, default `".codex"`). If a launcher is a shell alias, function, or wrapper script, or sets `CODEX_HOME` to an absolute path, declare its `home` explicitly so quota reads, session lookup, token accounting, live terminal labeling, and reviewer credential deny rules (`<home>/auth.json`) stay aligned. A listed account whose launcher and `home` name different folders does not start, and no run or reviewer starts until that is fixed. Relevo exports `CODEX_HOME` for non-default homes, unsets it for `.codex` when `CODEX_ACCOUNTS` is configured so `.zshrc` cannot hijack it, keeps `FALLBACK` Claude-only, and uses a handoff note between Codex accounts. `CONTEXTS[].codexAccount` is the only Codex account that Runs and Second opinion pick for that context without a click, and what the Agents sidebar compares to call an account borrowed. A repository's context comes from its `origin`; when git can't say, from its space folder or its parent folder's name. Work saved for an account that no longer exists does not start on another one.
- Quotas (`QUOTA_POLLING` and `QUOTA_STRATEGY` in `config.js` / Settings):
  - **`"passive"`** (default for all configs, including configs without `QUOTA_POLLING`): Relevo itself never reads macOS Keychain, `<claudeDir>/.credentials.json`, or `~/.codex/auth.json`; it reads local statusline snapshots (`~/.cache/herdr-relevo/quota-<account>.json` — see [Claude statusline snapshots](#claude-statusline-snapshots)), live terminal reports, and official CLI usage (`agy -p /usage --output-format json` for Antigravity and `codex app-server` `account/rateLimits/read` for Codex, when enabled and installed, at most every five minutes; Codex only once Reviews has found its CLI). Codex runs through its launcher in your login shell, from `/` so no project's `.codex` or `.env` applies. **Codex may refresh its own login during a read**, as it does whenever it runs, and then rewrites it wherever it keeps it; a read that takes over 25 s is given up, but Codex gets 30 s more to finish before it is stopped.
  - **`"direct"`** (opt-in): additionally polls Anthropic's usage endpoint using each Claude account's OAuth token (read-only from macOS Keychain on macOS or `<claudeDir>/.credentials.json` on Linux; Relevo never refreshes or writes it), and falls back to ChatGPT's usage endpoint using `~/.codex/auth.json` (read-only) when `codex app-server` is unavailable. That happens only when Relevo can tell the login is the launcher's own: the launcher is `codex`, your login shell finds it as the binary OpenAI signed (macOS) or its npm package's entry point (not an alias, a function, a wrapper or a version manager's shim; on Linux only the npm entry point counts, and a standalone binary is refused) and `CODEX_HOME` is unset or `~/.codex`. Otherwise the quota shows as unavailable, with the reason, never another account's. Switching to Direct in Settings requires confirming what it reads and that providers may restrict third-party use of login tokens. Existing configs with `QUOTA_POLLING = "direct"` stay untouched, and saving unrelated settings on an unset config keeps `QUOTA_POLLING` omitted (meaning `"passive"`).
  - To check whether Passive snapshots are set up, Relevo reads each Claude account's `<claudeDir>/settings.json` only to check whether `statusLine` is configured (no values or commands are stored, logged, or rendered), and writes `~/.config/herdr-app/relevo-install/quota-notice.json` to record the one-time upgrade notice and Direct opt-in confirmation.
  - **Quota routing (`QUOTA_STRATEGY`)**: `"least-used"` (default) picks the alternate with the most quota left; `"expiring-first"` prefers the alternate whose weekly quota resets soonest when rerouting or picking the best account (showing its reset hint in handoffs and alerts); `"wait-for-reset"` keeps new launches on the repository's own account unless it is blocked, which no reset ends, and makes **Wait** the primary action on Account usage and rate-limited cards (with manual **Continue with…** and explicit account **Pause** still available). Its 95% alert only says when the quota resets, and a click opens Account usage; the alert comes again with **Wait** once the limit stops an agent. A Deep review with a reviewer at its limit does not start, and says until when. Even under `"least-used"` or `"expiring-first"`, **Wait** is offered alongside **Continue with…** on rate-limited cards and becomes primary when the limit resets within 30 minutes. It marks every agent the limit stopped, is offered while a reset time ahead is known, and needs the Claude hook, which says when an agent stopped. A run's time limit pauses at a plan limit only with a reading from Relevo's status line or a stop message that names the limit; Direct polling alone does not pause it. Switching to `"expiring-first"` in Settings shows a one-time reminder to check each provider's terms. Any Claude account can also be temporarily paused from automatic routing (including runs and Deep review defaults) in the accounts menu or Account usage popup until Herdr restarts or you resume it, without editing `config.js`.
  - **Account prompt (`HANDOFF_ACCOUNT_DIALOG`)**: unset until you choose on your first Claude-to-Claude resume handoff or in Settings. `"ask"` (and unset) never sets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`, and Relevo clears one it inherited, so Claude Code can prompt in the new tab; a handoff, **Pull here** or **Reply** whose tab is waiting or hasn't reported says so, and the last two leave the Desktop session in the list. `"skip"` opts into passing `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` for resumed Claude handoffs and copies of Desktop sessions.
  - **Fable's own weekly limit**: no reading reports it, so Relevo learns it from a Claude session with the hook that stops on a message that names it ("Fable limit reached"), and from the transcript of a Claude reviewer that Relevo opened, which runs without hooks, while its task is followed. An account whose `projects` folder is a symlink is skipped there. A stop that names no limit marks nothing. The reset time is a guess: the account's weekly one. Until then, or until Fable answers there again, Deep review and **Continue with…** keep Fable off that account; **Clear** in either place removes the mark. Restarting Herdr forgets it, unless the stopped session is still open.
- Reads each Claude account's `history.jsonl` to rank the skills a PR's menu and Dispatch offer (counts only), its short
  one-line prompts to suggest quick replies you keep typing, and its sessions for `⌥⌘E`, with the title, branch and
  PR from the end of each session file (in memory, never written anywhere). `⌥⌘E` also reads the first line of Codex's sessions of the last 30 days across every configured Codex home, archived ones aside,
  and the names in each home's `session_index.jsonl`.
- When an Antigravity account is on, reads `~/.gemini/antigravity-cli/history.jsonl` (what you typed, and in which folder) and the end of
  those conversations' transcripts under `~/.gemini/antigravity-cli/brain/`, for what each does, asks and last said. Kept in memory only.
- Reads the end of each working Claude agent's transcript for what it is doing, and its screen when the transcript stands still for a minute.
- Reads every Claude account's `projects/` transcripts, each configured Codex home's `sessions/` and `archived_sessions/`, and (when an Antigravity account is configured) `~/.gemini/antigravity/brain/` and `~/.gemini/antigravity-cli/brain/` for token counts (message
  ids, models, token numbers, folders, session titles), and Claude Desktop's session files in
  `~/Library/Application Support/Claude/claude-code-sessions` (title, folder, and whether a session asks or waits for
  a review). Keeps the counts in `~/.local/state/relevo/usage/` and snoozed items in `~/.local/state/relevo/snoozed.json`.
- Merges, updates and marks PRs ready only when you click (`gh pr merge`, `gh pr update-branch`, `gh pr ready`). A Land Train merges and updates after your one confirmation,
  for the PRs you confirmed, in a `node` process of its own that ends with the train; it keeps their titles, commits and state in
  `~/.config/herdr-app/relevo-workflow/trains.json`. While a PR waits to merge, `gh event listen`, where your `gh` has it, says when it or its checks change, which adds a
  subscription to your GitHub account for 24 hours; without it Relevo asks every 20 seconds or so. Relevo
  re-runs failed jobs with `gh run rerun --failed`. **Save checkpoint** stores a git tree under `refs/relevo/seen/` for **Since I looked**. **Mark file viewed** and **Mark all viewed** track reviewed file contents separately.
- The installer (`install.sh`, `scripts/relevo.mjs`) writes only inside the Herdr app folder: the mods, the layout, the
  keys it adds to `keys.json`, and `relevo-install/` (a sha256 of each file it installed, and backups of what it replaced). After `brew upgrade`, Relevo
  runs that installer itself from Homebrew's folder, and keeps what it printed in `relevo-install/brew-update`.
- Runs keep their state in `~/.config/herdr-app/relevo-workflow/` (tasks, attempts, agent reports and status lines, evidence up to 100 MB, the archive, the command of a handoff or late reviewer tab, with its opening prompt, until about an hour after that terminal ends while Relevo is open, and briefly how a handoff ended) and run metadata in `~/.config/herdr-app/relevo-goals.json`. While a run is working, a coordinator (`node`, started with `hc run --bg`) sends each agent its task with `hc send`, runs the checks you configured in the run's checkout with your login shell's PATH (read once from your login shell: `zsh` on macOS; on Linux `$SHELL` when it is `zsh` or `bash`, else `zsh` or `bash`), and exits after ten minutes with nothing left to do. A worktree run adds a worktree under `~/.herdr/worktrees/` and a `run/…` branch; it commits to that branch only when you accept, and pushes it and runs `gh pr create --draft` only when you click **Open draft PR**.
- Shows OS notifications through Herdr when it offers them (`systemNotify`), else on macOS with `terminal-notifier` when installed, else `osascript`, and on Linux with `notify-send`. Settings › Alerts can skip Herdr's.
- Optional companion & resilience features (all opt-in or strictly scoped):
  - **Machine health guardrails (`MACHINE_LIMITS`)**: holds new run dispatches while CPU load, RAM, or disk exceeds thresholds and shows a quiet pressure pill in Spaces only when stressed.
  - **Secrets CLI (`node scripts/relevo-secret.mjs`)**: stores secrets in macOS Keychain (up to about 2.7 KB each; for a longer one, save its `op://` reference), runs subprocesses with streaming stdout/stderr redaction, and lets agents request missing secrets via a masked card in Reviews without ever putting values in chat. An agent gets its own repository's secrets, and a run's check gets those of the run's repository (none for a fork's pull request), noted while it runs in `~/.local/state/relevo/secrets/checks/`. Which scopes a repository reads is in `~/.local/state/relevo/secrets/links.json`, so two folders with the same name don't share secrets: a save in Reviews links its repository to its GitHub name, or to a scope of its own, and `link --scope repo:<name>`, run by a person in the repository, adds one (`unlink` takes it away, also with `--from-cwd` for a folder that is gone). A link is for that folder and the GitHub name `origin` had. An agent or a check that asks for a secret in a scope that could be its repository's and isn't linked is refused, with the command to run, even when the machine or every repository has one with that name. This is a guardrail, not a boundary: one with an unrestricted shell can get around it.
  - **Stacked PR restack**: detects PRs whose base branch already merged and offers a 2-step **Restack** action that rebases inside a temporary detached worktree, pushes with `--force-with-lease`, and retargets the PR base.
  - **Post-reboot revive**: records active agent sessions against the host boot ID and offers one-click **Restart all** / **Dismiss** in Reviews after a machine restart.
  - **MCP server (`node scripts/relevo.mjs mcp`)**: runs only while an MCP client you set up starts it, for example `claude mcp add relevo -- node <this folder>/scripts/relevo.mjs mcp`. It talks over stdio, opens no port and changes nothing. It reads the quota snapshots, the runs and the Land Trains, and answers with percentages and reset times, the titles you gave runs and tasks, their states and branches, account names, PR links and titles and why a train stopped, in Relevo's words. The client sends those to its model's provider, for all your accounts alike. Prompts, commands, session titles and paths are left out: a run you didn't title is named by its prompt, so it and its tasks appear by id, without their branch, and so do runs saved before Relevo noted who named them. See [docs/mcp.md](docs/mcp.md) for `--root`/`--home` flags, Claude Code/Codex setup, and Janusly stdio integration.
  - **Opt-in Glance SSE feed (`GLANCE_ENABLED = true`)**: exports a compact (≤15 KB) status snapshot of Relevo's PR queue, Runs, quotas, and machine health to `~/.local/state/relevo/glance/snapshot.json` and pairs with `node scripts/relevo.mjs glance start` (`127.0.0.1:7790`, `0600` Bearer token, optional `--tailscale` pinning) for menu bars, Raycast, Shortcuts, or scripts. Remote single-turn Allow/Deny works for Claude Code `PermissionRequest` hooks (`answer`) and, only with `GLANCE_CODEX_APPROVALS = true` (off by default, because the command goes to every Glance client), Codex command approvals (`screen-answer`, which re-verifies the live screen's prompt hash before pressing any key and discards stale answers without sending keys); Antigravity waits, truncated commands (>240 chars) and multi-line Codex commands stay read-only. See [docs/glance.md](docs/glance.md) for setup, schema, `curl` examples, and how it compares to Herdr's official mobile app.
- Writes `~/relevo-backups/deletions.log` (each worktree it removes: time, repo, path, branch, commit, and any ignored files you confirmed deleting; a line that can't be added stays beside it as `deletions.log.*`),
  `~/.local/state/relevo/ledger.jsonl` (agent time), `~/.local/state/relevo/replies.json` (how often you send
  each saved quick reply), `~/.local/state/relevo/addressed.json` (PRs marked
  addressed) and `~/.local/state/relevo/handoff/` (handoff notes). A reply to a Desktop session, or one sent after `/clear`, waits in a private file in
  `~/.local/state/relevo/prompts/` until it is sent. One that fails, or whose new tab is waiting or hasn't reported, is kept there for a day, and its notice copies it to the clipboard; a PR session adds a worktree under
  `~/.herdr/worktrees/`;
  a handoff between Claude accounts copies the session file into the next account's `projects/` folder, with its size in `.relevo-copy.<session>` beside it,
  and never over a file with turns the source lacks;
  the folders in `~/.config/herdr-space-folders.json`, and files you create, rename or save in Files.
- Sets `relevo.addressed` on local work you mark addressed, and `relevo.wait-reset` on agents you choose to wait for a quota reset (never typing into terminals); watches the git folders of repos
  with a resting agent. Its repeated git reads write nothing there.
- Optional: sounds at `~/.config/herdr-app/sounds/{quota,review,bg-done}.mp3`; quota snapshots a Claude
  statusline writes to `~/.cache/herdr-relevo/quota-<account>.json` (only when the values change, or an idle session's
  old values look new); `agent.account`, `agent.jira` and
  `agent.transcript` terminal labels from a Claude hook, for account chips, per-ticket time and resumed handoffs.
- That hook is one optional Claude hook on seven events (SessionStart, Stop, StopFailure, SessionEnd, Notification,
  UserPromptSubmit, PermissionRequest), in bash with `jq`. On all but the last it sets terminal labels: account, ticket,
  session file, background tasks, model and why a turn stopped. On a
  permission request it writes what the agent asks (the tool and its whole input, such as a command) to
  a file per request under `~/.local/state/relevo/asks/<terminal>/`, readable only by you, removed after a minute or when the turn ends, and keeps the question a turn ended with in `~/.local/state/relevo/questions/<terminal>` until you answer; it never answers
  the request. Without it Relevo still runs; you lose account chips, resumed handoffs (handoffs use the note) and the
  background-task marker, ticket time falls back to the ticket in the branch name, and a command or plan longer than the
  agent's screen shows as "Can't read all of what this asks" instead of whole. The card only uses a note when it is the one request noted as the wait began and its end is
  exactly what the screen still shows. To set it up, tell your agent: `Read ~/.config/herdr-app/mods/relevo/hooks/HOOK.md and follow it.`
- **Local-only, no telemetry, not workplace monitoring**: Relevo runs on your own computer, for your own work, with no telemetry and no hosted service. What it reads of your Claude Code, Codex, Antigravity and Claude Desktop sessions leaves your Mac only through what you use: the agents and reviewers it starts for you (and so their model providers), GitHub when you open a draft pull request or post a draft review (with the run's prompt, the agent's summary or the review), and the MCP clients, Glance feeds and webhooks you set up. It is a personal developer tool for your own work, not for monitoring other people.

### Claude statusline snapshots

In Passive mode, Claude usage bars read `~/.cache/herdr-relevo/quota-<key>.json`, where `<key>` is the account's `key` in `config.js` (also in the account chip tooltip in Settings). The installed `relevo-statusline.sh` (needs `jq`) writes it from the `rate_limits` Claude Code passes to its `statusLine` command. Each session's last numbers are kept in `~/.cache/herdr-relevo/sessions-<key>/`, in a private file named after its id and deleted after about a week, so a new login or a lower reading counts at once and an idle session's old one doesn't. Add it to each Claude account's `<claudeDir>/settings.json`, for example `~/.claude/settings.json` with key `personal`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "sh ~/.config/herdr-app/mods/relevo/hooks/relevo-statusline.sh personal"
  }
}
```

If you already have a statusline command, give both the same input: `input=$(cat); printf '%s' "$input" | sh ~/.config/herdr-app/mods/relevo/hooks/relevo-statusline.sh personal; printf '%s' "$input" | your-statusline`.

## Website

`site/` is the landing page, published at <https://johnny4young.github.io/herdr-relevo/> on every push to `main` that changes it: static HTML, CSS and scripts, with no build step and nothing loaded from another host. Open `site/index.html`, or serve the folder. `node scripts/shots/site.mjs` redraws its pictures from the mods.

## Tests

`node --test 'test/*.test.mjs'` from `mods/relevo`, `mods/relevo-files`, `mods/relevo-agents`, `mods/relevo-spaces` and `mods/relevo-tabs`, `node --test 'scripts/tests/*.test.mjs'` from the root (the installer, into throwaway folders), and `npx eslint@10.17.0 mods scripts site` from the root for undefined names (Node from `.nvmrc`). CI runs all of them on every push.

## License

Apache 2.0. See NOTICE for the parts derived from Herdr.
