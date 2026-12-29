# Changelog

## Unreleased

- **Antigravity CLI sessions count in Tokens & Usage.** Gemini 4 context bars measure against its 512K window, and switching a Deep review reviewer to Antigravity picks one of its models instead of `sonnet`.
- **Maintenance's Remove refuses a worktree where an agent is waiting for your answer**, as Land does.
- **Linux fixes.** **Tidy N** finds ended shells, background sessions are noticed when they change, and a run's commits no longer fail where `/bin/sh` is an older dash. A kept question that was never answered is deleted after a week, and a failing `ps` no longer leaves a Codex server running.

## 0.30.0 · 2026-12-25

- **Several ready pull requests of a repository can land in order.** With two or more on the same base, Reviews offers **Land 3 in order**: arrange them, confirm once, and Relevo merges each at the commit you saw, after updating its branch and waiting for the checks it had. It goes on with Reviews closed, and stops at new commits, a conflict, a red check, someone's new comment, a base with a merge queue, or when the computer sleeps. **Stop** ends it before the next merge.
- **A landed pull request can be told to the agent in its clone.** `t` on a landed PR or a finished train sends the agent at rest there one line saying what merged.
- **Claude Desktop sessions can go on in Herdr.** In Reviews, **Pull here** (`p`) continues one in a tab, **Reply** (`r`) answers it from the card, and **Fork…** (`h`) continues it with another Claude account; **Pull here** is in Agents too. Each works on a copy, so Desktop keeps its own, and no copy replaces turns the other account already has.
- **Antigravity agents say what they do.** In Agents a live one shows its model, its context and what it is running, and a question it ends with shows in **Needs me**. A conversation you started in another terminal is listed too, with **Resume here** once its turn ends. When two conversations of a folder moved since the agent started, Relevo can't tell which is the agent's and shows neither. Its conversations are read only when an Antigravity account is on, and Antigravity can now run the skills of a PR.
- **A working agent says what it is doing, and when it went quiet.** Its row shows the last tool call, like "editing auth.js". When its screen and its transcript have not changed for 5 minutes, a yellow **quiet 6m** opens a peek at its terminal.
- **One skill or prompt can start in several repositories.** `⌥⌘K` lists the spaces of this computer: pick them (`a` takes those with open PRs), an account, and one of the skills you type most or your own prompt. Each gets an agent in a background tab, except where one is already working.
- **The live agents fit side by side in one window.** `⌥⌘O` shows up to four terminals, six in a wide window, those that need you first. A header on each pins it, shows another agent in its place or goes to its tab.
- **Relevo warns before a large prompt cache expires.** An agent at rest with 150k tokens or more gets one alert in the last 10 minutes of a one-hour cache. After that, Quick replies offers **/clear first**, which clears the agent and then sends your message, and **Continue in new…**, which starts a new agent from a note. You can close the panel while a message goes: a notice says how it ended, or that delivery was not confirmed, and can copy the message again.
- **Past sessions include Antigravity and Codex.** `⌥⌘E` lists them beside Claude's, and `⇧Tab` filters by CLI. Sessions a script started stay out, and so do the ones a tab here has; one that may be open in another program says so.
- **A green pull request that its branch's rules still block is no longer called ready.** It said "ready to merge" while GitHub wanted a review or another check. It now waits under **waiting on others**, says which, and keeps **Land when ready**.
- **A sandboxed Codex writer asks you again.** With `RUN_SANDBOX = true`, Codex CLI 0.180.0 started to answer its own approval requests, so they no longer reached **Needs me** although `RUN_CODEX_APPROVAL` was off. Relevo now names you as the reviewer, also over an `approvals_reviewer` in your own Codex config. To let Codex review them, set `RUN_CODEX_APPROVAL = "approve-for-me"`. A writer that was already open keeps how it started.
- **Lists show their shape while they load, and a chart you can read.** Pull requests, the session and file finders, the week, a run's archive and Tokens & Usage draw grey bars that breathe where their rows will be, instead of a spinner or a line of text, and say what is missing in one place when there is nothing. Tokens & Usage's chart has a scale and named days, and reads out the day under the pointer at once. A row has one filled button, its main action; in a task, Send takes it from Accept once you mark something to fix. The review pane's Viewed is a checkbox: Space toggles it and a screen reader hears its state.
- **Menus take the arrow keys, and a PR, an agent and an account show a card.** Every popup menu (files, folders, sort, checkouts, skills) opens with the keyboard on it: ↑ and ↓ move, Enter runs. A row shows its key at the far edge, and a tooltip names the key that does the same. Resting the pointer on a PR in Reviews, on an agent or on an account in the folded sidebar opens a card beside it with what the row has no room for, where a one-line tooltip used to be.
- **Shells left by an ended Claude session can be closed together.** Their tabs dim, and **Tidy N** in Spaces closes them when pressed twice. It leaves alone the one you are in, any you typed in later than 5 seconds after Claude ended, and any with a command or a server still running. Spaces also marks a second space for the same folder with `dup`, which takes you to the first. Maintenance no longer lists the temporary worktrees of Claude Code and Antigravity.
- **Relevo answers other agents over MCP.** `node scripts/relevo.mjs mcp` gives an MCP client, read-only and over stdio, your accounts' quotas, your runs and the PRs being landed. Prompts, session titles and paths stay out, and a run you didn't title appears by its id.
- **More of Relevo works from the keyboard.** Settings saves with `⌘S`, and finishes even if you close it first. Usage changes its range with `1` to `4` and reads again with `r`, and `g` goes to the top of a diff.
- **A row's reason uses the panel's whole width.** Its age and button moved up beside the title, so in a narrow panel the reason below them is no longer cut short. A pull request's full title shows when its row opens, and the keys at the foot of each list read `⌘K` instead of `cmd-k`.
- **The Agents list says more with less.** An idle agent has a dim dot instead of the check of a finished one, Codex and Antigravity show their account chip without a label, and the context bar measures against the 1M window of the models that have one. A session from Claude Desktop or another terminal has **Settle**, which hides it until it does something new.
- **Account rings name each model group and drop less when space is short.** Antigravity's rings carry the initial of Gemini or Claude, and a group past 80% now warns even when the other is low. In a narrow bar the repository's account name goes first, before any percentage.
- **Health tells you when Codex no longer takes Relevo's arguments.** A Codex update could close every run or reviewer as it started, with no warning. Settings › Health now has a **Codex CLI** row with the installed version. It tries the arguments Relevo gives a writer and a reviewer, without opening a session, and shows what Codex refused or calls deprecated. What Codex checks only as its screen opens is not covered.
- **Controls answer the pointer, and changes are eased.** Buttons, menu rows and list rows show when they are pressed, and a row in Reviews or Runs highlights under the pointer. The underline slides between **Now** and **Maintenance**, a usage bar slides to its new reading, and a fold's rows and a selected row's details fade in. Herdr runs all of it natively and skips it when the system asks for reduced motion.
- **Menus and dialogs share one set of sizes.** Each one drew its own frame: seven different paddings, rows of 28 to 32 px and titles the size of body text. Relevo's menus now measure like Herdr's own (31 px rows), every dialog has the same padding and a 15 px title, text fields and buttons are the same height everywhere, and a menu row can be reached with Tab. The Account usage popup is 20 px wider so the age of its reading fits.
- **Quiet text is readable in every theme.** Ages, section names, branches and other secondary text took the theme's quietest colors as they came: in Tokyo Night Moon they had 2.3:1 contrast, and 1.9:1 on a selected row. Every panel now raises them toward the text color until they reach at least 4.5:1 on any row. Your theme file and Herdr's own screens don't change.
- **Tokens & Usage no longer cuts the last line of a surface's card.** The cards are tall enough for their three lines, and the peak day's bar reaches the top of the scale.
- **Panels open sooner and do less while hidden.** Past sessions show their first 25 rows at once, the saved token scan loads in parallel, and Spaces, Runs and the panel bar read less often while nobody can see them.
- **Relevo runs far fewer programs in the background.** Listening ports come from `netstat` instead of `lsof`, every 30 seconds instead of 10. The machine's load, memory and disk are read without starting Node.js. While a Claude permission waits for you, its hook starts about half as many programs. Maintenance skips repos with a single checkout, and an account with no background sessions no longer starts Claude just to say so.
- **Relevo starts Claude far less often in the background.** To list background sessions (`claude --bg`) it opened a login shell and ran `claude agents` for each account every 30 seconds, even with nothing new. It now looks at when their job files last changed, and asks only the accounts with news. An account with sessions is still asked every 10 minutes, or every 2 while one of them works or waits for you.
- **Relevo has a landing page.** `site/` is a static page with pictures drawn from the mods by `node scripts/shots/site.mjs`. It loads nothing from another host and is published at <https://johnny4young.github.io/herdr-relevo/>.

## 0.29.0 · 2026-12-24

- **An agent that ends its turn with a question now waits in Needs me.** Claude often finishes with "Should I merge it?" in plain text instead of a dialog, so nothing told you it was waiting. Its row shows the question, **Reply** (`r`) answers it, and `a` hides it until the agent works again. The next-waiting shortcut stops there too, and the Mac banner says it needs you. It needs Relevo's Claude Code hook; Codex and Antigravity questions in plain text still don't show.
- **Pull request rows say more and offer the right action.** Each row shows the PR's title beside its number. One behind its base leads with **Update branch**, and one with cancelled CI with **Retry CI**, instead of **Review** or **Land when ready**. Enter runs that action, so on a PR behind its base it updates the branch on GitHub without asking again.
- **Reviews knows when another agent is already on a pull request.** A PR whose branch or commit an agent you started yourself is working on moves to In flight. When an agent is working on the PR's base branch, as one that merges several PRs does, the row says so and leads with **Agent** instead of **Land**; `l` still lands it.
- **Reviews reads your pull requests in about half the time, and as soon as an agent finishes.** A scan used to ask GitHub for every open PR in full, about 9 seconds for a dozen. It now asks first what each one is at, and reads in full only those that changed, are running checks or were last read 10 minutes ago: about 4 seconds when nothing changed. It also reads them a few seconds after an agent in a GitHub repository ends its turn, so a PR it pushed, opened or merged shows without waiting for the 3-minute scan. The refresh button still reads everything.
- **Typing no longer freezes while a reviewer opens or when you hand off a session.** 0.28.1 fixed this in Reviews; the helpers that open a reviewer and write a handoff note still asked Herdr for the lines above a full-screen agent's screen, which holds your keys for about a second. They now read the screen alone. A handoff note keeps up to 160 lines when Herdr shows the agent on a normal screen, and otherwise has only what was on its screen.
- **Quick replies suggest short answers you repeat, such as "yes".** Anything under six letters was left out.
- **The Runs tab hides while you have no runs.** It comes back with your first run. **New run** (`n` in Reviews) and the Runs shortcut (`⌥⌘4`) work as before, and that shortcut also brings back the tab, with its archive, while Runs is open.

## 0.28.1 · 2026-12-24

- **Typing no longer freezes for a second in a Claude session.** To show an agent's last words, Reviews asked Herdr for the lines above its screen. For a full-screen agent, Herdr gets them by turning the mouse wheel in it, and held your keys for about a second meanwhile. It happened soon after opening a session, and could happen again while the agent rested. Relevo now reads those lines only when Herdr has a view attached to the terminal and it is not full-screen. Otherwise it reads the screen alone, also for a normal-screen agent with no view, because Herdr doesn't say which of the two it is. A card or the away summary can then leave out a message that starts above the screen.
- **Land keeps a worktree that has git-ignored files worth keeping.** Merging a PR with **Land** used to remove its clean worktree even when it held local ignored files such as `.env.local` or a database file, after closing its space and resting agent panes. Land now checks first, keeps the worktree and leaves its space and panes open while listing the files on the Landed card, and checks again once programs stop before removing a clean worktree. It also keeps a worktree where an agent is waiting for your answer, instead of closing that agent. Maintenance's **Remove** and **Delete forever** now record the confirmed ignored file paths in `deletions.log`.

## 0.28.0 · 2026-12-22

- **Before you update: Herdr Desktop 0.1.19 or later.** Earlier builds are no longer tested or supported.
- **A secret too long for the macOS Keychain is refused.** `security` takes about 2.7 KB per secret. A longer one was cut, probably replacing the one already saved under that name, and the error could show part of it in base64. Relevo now checks the length first, leaves the saved one as it is and says what fits; keep a longer one in 1Password and save its `op://` reference. Any other Keychain failure shows only its exit code. If saving a long secret failed before, its cut value may still be there and reach your commands: save its `op://` reference under the same name and scope, or remove it with `relevo-secret rm NAME` (add `--repo SLUG` if you saved it from a repository's card in Reviews).
- **1Password references can have spaces.** `op://Private/My Login/password` was handed to the command as if it were the secret. It is resolved now, and a value that starts like a reference but can't be read as one, such as one in quotes, is refused when you save it and when a command asks for it.
- **A secret you save leaves no file behind when its panel closes.** Reviews hands the value to the process that stores it through a private file, and closing the panel at the wrong moment could leave that file in `~/.local/state/relevo/secrets/drop/`. That process now starts first and removes the file however the save ends. Files left by an earlier version, or by a process that was killed, go when Relevo loads or within about an hour.
- **What you started finishes when its panel closes.** Accepting a pull request fix and pushing it, a handoff, and opening a run's reviewer each run in one process now, so closing the panel or popup midway no longer cuts them in half. A push that was refused stays in the task as **Not pushed**, a reviewer that did not open waits under **Needs me**, and a handoff whose popup closed is told by a notice. Two panels open one reviewer, not two.
- **A run says why its reviewer didn't open.** It used to stay on "Opening its reviewer" and open one again, unasked, when any run changed. Now it waits under **Needs me** as stuck, with the reason and **Try again**. The terminal that opening left closes once the task moves on, unless it is in use.
- **Trust and continue checks a Codex reviewer's checkout again.** A writer can add Codex config to the checkout between the reviewer's launch and your click. Relevo now tries the reviewer's permissions and reads its config as they would be with the folder trusted, and answers only if they hold and no `.codex/config.toml`, `.codex/hooks.json` or symlinked `.codex` would load; otherwise Runs says why. A Reviews card no longer offers Codex's trust question as a choice, which skipped that check: answer it from Runs or in its tab. The question also shows in a run that already has tasks, as when a reviewer opens after its writer. A reviewer restarted after a reboot doesn't show it in Runs: you answer it in its tab, without that check.
- **Codex reviewers ignore a checkout's `.codex/config.toml` and repo-declared MCP servers.** Codex reviewers now launch and resume with `-c projects={<realRoot>={trust_level="untrusted"}}` so project-local MCP servers, hooks, and exec policies stay disabled even in trusted repositories or worktrees of trusted repositories while user-level Codex settings remain intact. Relevo verifies via `codex app-server` before opening or restarting a reviewer that the checkout stayed untrusted with no active project config layer (failing closed otherwise), and confirms Codex's safe **Open restricted** prompt when it opens or restarts a reviewer, without trusting the folder. A restarted reviewer's tab is named after its session, and a notice says so if it doesn't start; renaming the tab keeps that watch on it, and closing it ends the watch. A broken `.codex/config.toml` in the checkout no longer keeps its reviewer from opening. `codex app-server` takes no profile, so that check doesn't see what a `--profile` (`-p`) in your Codex `launcher` sets; the reviewer still opens with it, and a profile can't trust the checkout again.
- **Codex quota reads with a profile.** `codex app-server` refuses `--profile` (`-p`), so with one in your Codex `launcher` the quota read failed. Relevo now leaves it out of that read and of the reviewer's config check where the launcher runs `codex` or `codex@version` itself, alone or after `VAR=value`, `command`, `exec`, `nohup`, `noglob`, `nocorrect`, `time`, `env` (`-i`, `-u NAME`), `nice` (`-n N`), `caffeinate`, `npx`, `bunx`, `mise exec --` or `op run --`; the quota comes from the login the launcher picks, without what the profile sets. Written another way, such as `codex-nightly` or a wrapper that passes `-p` on, the profile stays and no reviewer opens.
- **Codex reviewers open on Codex CLI 0.179.0.** It refuses `--add-dir` where the checkout is read-only, so a reviewer closed as it started. Reviewers no longer pass it: their permissions already let them write their report. Resuming an older reviewer drops it too.
- **A checkout can't widen its Codex reviewer's permissions.** The Codex config of a repository you trust could add to a reviewer's permissions, such as reading `~/.ssh` or using the network. Each launch now names them its own way, and Relevo tries its file permissions on the checkout with `codex sandbox` before the reviewer opens or restarts; if they don't hold, or the Codex launcher sets its own sandbox (`--sandbox`, `--yolo`, `--approve-for-me`), it doesn't open. Resuming a Codex reviewer without its options keeps its sandbox. A deep review tries every reviewer before it opens the first, and removes the worktrees it made if one is refused.
- **Claude CLI background sessions in Reviews and Agents.** Background sessions (`claude --bg`, `/background`) now appear in Reviews (**Needs me** when blocked or failed, **Ready** when done or stopped) and in Agents, with **Open here** running `claude attach` inside a tab of the repo's space and **Addressed** hiding them until something new happens. Run `bash ~/.config/herdr-app/mods/relevo/hooks/relevo-labels.sh --install` to add the `agent_needs_input` and `agent_completed` refresh hooks.
- **Three options in Settings › Look.** **Compact sidebar**, **Fold sub-agents** (one that is blocked still shows) and **Pane gaps** (0, 4, 8 or 12). The defaults keep the current look.
- **Agents folder-rule parity with Spaces.** `relevo-agents` now expands `~` in folder match rules only at a path boundary (`~` or `~/…`), matching `relevo-spaces` so a rule like `~foo` no longer expands to `$HOME`.

## 0.27.0 · 2026-12-15

- **Before you update: git 2.40 or later.** Relevo's panels and runs now need it, plus macOS's `sandbox-exec`; without them the panels show "git not run". The Command Line Tools for macOS 14 ship 2.39. After updating, restart Herdr once, and Glance with `glance stop` and `glance start` if you use it.
- **Relevo's git runs in a sandbox.** The panels' and runs' local git works inside macOS's sandbox, without network or hooks, and the only file filter it runs is Git LFS's. Push, **Push backup** and **Restack** stay outside the sandbox, and run no hooks either. A run that changes a file another filter handles (git-crypt, nbstripout) isn't committed for you, and a branch that adds Git LFS files isn't pushed for you: Relevo says why.
- **Adopt a worktree as a run.** Maintenance's **Adopt as run** hands a linked worktree you already started to a run, with its commits and uncommitted work. Relevo never moves or deletes that worktree or its branch, and refuses with the reason when a run could lose work.
- **Accept commits exactly what was reviewed.** Later edits stay uncommitted, and a push never overwrites commits made after the review. The reviewer is told which files a diff leaves out.
- **Stopping a run stops its checks.** A stopped run keeps its checkout until you resume or cancel it, and a run waiting for it says which one it waits for.
- **Codex quota from Codex itself.** Relevo asks `codex app-server` at most every five minutes, so **Passive** shows Codex quota too, without reading `~/.codex/auth.json`. Codex may refresh its own login during a read. When Relevo can't tell which account a launcher uses, **Direct** shows the quota as unavailable instead of another account's.
- **Choose how accounts are picked.** `QUOTA_STRATEGY = "expiring-first"` uses the weekly quota that resets soonest first, and a Claude account can be paused from automatic routing until Herdr restarts.
- **Your own review rules.** `REVIEW_RULES_SOURCE` gives Deep review and Second opinion the approved rules in a local file or a GitHub repository. The review lists the rules it applied and how many it left out.
- **Glance: webhooks and Codex approvals.** `relevo.mjs glance forward` sends alerts to an HTTPS webhook, without commands, prompts or screen text. `GLANCE_CODEX_APPROVALS` (off by default) lets Glance answer a Codex command; keep it off while any Codex agent has network access, because that agent could approve its own commands.
- **Limits and MCP questions are labelled.** The Claude Code hook now notes when a session stops on an error such as a usage limit, and when an MCP server waits for an answer. Run `bash ~/.config/herdr-app/mods/relevo/hooks/relevo-labels.sh --install` and restart open agents: until then the hook reads as outdated.
- **Fix with a run asks first when another agent is on it.** A pull request with the `claude-pr-steward-watching` label, or one from `FIX_AGENT_LABELS`, needs a confirmation.
- **`REPO_RUNS` commands need an exact key.** `setupCommand` and `acceptCommand` run only for `owner/repo` or an absolute path, no longer for `*` or a folder name. Check your `config.js` if you use them.

## 0.26.0 · 2026-12-14

- **Second opinions work on a copy.** The reviewer and the tests run in a snapshot of the agent's uncommitted work, with its installed dependencies, so the agent can go on working. Reviewers of every provider write only their report.
- **Reviewers stay away from your credentials.** They can't read known credential folders (`~/.ssh`, `~/.aws` and others) or the `.env` in their checkout. Claude's reads nothing outside its checkout unless your own rules allow it, and Codex's nothing else in your home folder except where Codex may be installed. Opening a review no longer runs git hooks, which could come from the pull request itself.
- **Ten minutes to answer from Reviews.** A Claude Code permission request can be answered from Reviews or Glance for almost ten minutes instead of 55 seconds. After updating, run `bash ~/.config/herdr-app/mods/relevo/hooks/relevo-labels.sh --install` and restart open agents: until then the hook reads as outdated.
- **Sessions come back as they were after a restart.** **Restart all** resumes each session on its own account, with its options and its Codex home. The card shows the command it will run, with values that may be secret hidden, and offers **Resume without options**.
- **`relevo.mjs stats`.** `node scripts/relevo.mjs stats` shows the prompt-cache hit ratio by harness and project, and why runs got stuck or were sent back, by cause and repository (`--days`, `--account`, `--json`). Tokens & Usage shows each harness's hit ratio too.
- **No lost work.** **Restack** refuses a branch with commits you haven't pushed and leaves one checked out elsewhere alone. A run's worktree isn't removed while it has commits on no branch. Snoozes and secrets saved at the same time no longer overwrite each other.
- **A failed check is never hidden by its namesake.** Two workflows with a job of the same name each count, so a pull request with one failing no longer reads as ready.
- **Fixes.** Continuing on another Claude account no longer stops at the account dialog, and Relevo says when the new agent waits for an answer. Saving Settings no longer sets **Quota source** to Direct for you. With `RUN_SANDBOX` on, the docs now say that auto mode still reviews each command.

## 0.25.0 · 2026-11-30

- **Deterministic `PermissionRequest` hook responder, passive quota mode and Run `PATH` guard.** With `relevo-labels.sh` + `relevo-ask.sh` installed and Reviews open, Claude Code single-turn permission approvals answer directly through the hook's official decision JSON (`~/.local/state/relevo/ask-hook/`) instead of simulated keypresses, bound to the visible prompt and live responder PID. `QUOTA_POLLING` adds a **Quota source** toggle in Settings (`Passive (local)` default for new installs; existing configs keep `Direct (opt-in)`). Run and Deep review agents start with `relevo-workflow/guard/bin` on `PATH` so accidental `hc server stop|restart|update` or `pkill herdr-core` calls cannot take down the live Herdr session.
- **Machine health guardrails, Memory Guard and Systemic CI holds.** New run dispatches wait (`Machine busy: …`) while CPU load, RAM or disk exceeds `MACHINE_LIMITS`, retry automatically as the host recovers, and reap idle finished-run terminals under memory pressure with hysteresis; Spaces shows a quiet-by-default pressure pill only when stressed. When a repository's base branch is already failing the same CI check (or a GitHub Merge Queue collateral failure occurs), Reviews holds affected PRs in *In flight* and groups them under one summary card in *Needs me* with a 6-hour sticky TTL.
- **Per-repo Run hooks, provider service tiers, `decidedOnMyOwn` and safe Markdown preview.** Local `REPO_RUNS` config supports `branchPattern`, process-group-timed `setupCommand` and detached `acceptCommand` (never executing commands from cloned repositories). Deep review adds per-provider `speed` tiers (`standard`, `fast`, `ultrafast`), Codex executors support opt-in `RUN_CODEX_APPROVAL = "approve-for-me"`, agent reports surface autonomous decisions in `decidedOnMyOwn`, and docs-only runs preview Markdown directly from the reviewed git tree (`task-file`, blocking symlinks).
- **Secrets CLI (`relevo-secret`), Stacked PR restack and Post-Reboot Session Revive.** Pure-JS `scripts/relevo-secret.mjs` stores secrets in macOS Keychain (`relevo:b64:` via stdin) or `op://` references, redacts stdout/stderr in streaming `run`, and pairs with a masked **Secret request** card in Reviews so secrets never enter chat or `argv`. Stacked PRs whose base merged offer a 2-step **Restack** action that rebases inside a temporary detached worktree, pushes with `--force-with-lease`, and retargets the PR base. Active agent sessions track host boot ID to offer one-click **Restart all** / **Dismiss** after a reboot, and failed runs classify `stoppedBy` causes (`rate-limit`, `auth`, `timeout`, `oom`, `context`).
- **Opt-in Glance Feed SSE daemon (`docs/glance.md`).** Setting `GLANCE_ENABLED = true` exports a compact (`<= 15 KiB`) snapshot of Relevo's PR queue, Runs, quotas and machine health for `node scripts/relevo.mjs glance start` (strictly bound to `127.0.0.1:7790`, `0600` Bearer token, DNS-rebinding `Host` guard, optional `--tailscale --tailscale-user` pinning, immediate urgent SSE pushes, 60 s routine throttle, desktop-visibility alert suppression, and `POST /api/action` restricted to single-turn `answer` and bounded `snooze`).
- **Land fixes.** Settled post-merge CI cancelled by a newer push, rechecked failed landings and allowed landing merged PRs in repositories without workflows.

## 0.24.0 · 2026-11-26

- **Faster Reviews triage: two-line reasons, Snooze, Action Panel and auto-advance.** *Needs me* and Maintenance rows put their reason on a dedicated second line so it no longer clips at 380 px. `h` snoozes a row for 30 min, 2 h, until tomorrow or until CI turns green (waking on a timer and reversible with `u` or **Wake** in Maintenance). `⌘K` opens a searchable Action Panel for every action, while `⋯` lists only overflow actions without repeating card buttons (`Deep review ▾` and skill/account pickers stay one click away on PR cards). Acting on a row auto-advances selection within the same list, and `Runs` carries its own badge and in-flight dot.
- **One-step Runs and From issue.** **New run** (`n`) starts immediately with prefilled repo/worktree/account defaults via **Start run**, or imports a GitHub issue (`#123`, `owner/repo#123`, or URL) with **From issue…** wrapped in untrusted-data delimiters (asking first before importing another repository's issue).
- **Smart pre-flight quota routing and 1-key Handoff.** PR skills, Runs and Deep review detect accounts that are full, at 90%+, or projected to fill within 15 minutes at current pace. Deep review offers a one-click **Switch** to move tight reviewers to distinct accounts with room; 95% quota alerts name the roomiest alternate account, and `Enter` in Handoff (`⌥⌘A`) continues on it directly.
- **Review pane: hunks, diff search and GitHub draft reviews.** `n` and `p` jump between hunks, `/` searches within the open diff with match highlights, and **Post draft review** saves PR comments as a pending GitHub draft review anchored to the reviewed commit (never submitting, refusing dirty commented files, and falling back to the body only when lines fall outside the diff).
- **Searchable Runs Archive and live Settings Health.** Runs adds an on-demand searchable **Archive** fold reading monthly `relevo-workflow/archive/*.jsonl` files in bounded chunks. Settings adds a live **HEALTH** section checking `git`, `gh auth`, `hc`, Claude hook status per account, Runs runtime state and account quota readings, and the bottom status bar exposes direct **Tokens & Usage** (`⌥⌘U`) and **Settings** buttons (with Antigravity transcript token counting when an Antigravity account is configured).
- **Lower CPU, fewer forks and leak fixes.** Spaces uses a single `git status --porcelain=v2 --branch` per refresh (cutting 80% of git forks); Files pauses its folder watch when hidden and cancels handles cleanly; Review caches *Since I looked* snapshots safely across tracked and untracked edits; Workflow drops its permanent 10 Hz timer; and background render storms and unbounded caches are closed.
- **Security, correctness and stability hardening.** Hardened `osascript`/`terminal-notifier`, fork PR deep reviews, prompt-injection boundaries, `sessionId` UUID validation, `nestedRepo` with `-z`, atomic state writes and coordinator lock reclaim; fixed `Land` on failing CI, `ciOf()` reruns, held `Enter` on armed confirms, `handoff` keycaps, `deep-review` with 4–6 reviewers, `ledger` weekly reads across rotation, and isolated the test suite from host git config and `~/.config/herdr-app`.

## 0.23.0 · 2026-11-25

- **PR links open in Review.** ⌘-click on a GitHub pull request link in a terminal opens it in Review when its repository is cloned under your repos root (as origin, or upstream in a fork); any other link opens as before.
- **Mouse back and forward.** In Runs, the mouse's back button goes up from a comparison to its task, its run and the list, and forward goes back in. In a Review opened from a decision, back returns to it.
- **Attach files to a run.** A new run's **Attach files…** lists the files you pick under `Files:` in its prompt, for the agents to read.
- **A landed worktree waits for its programs.** After a merge, its space's programs stop before the folder is removed, so a dev server can't leave a half-deleted checkout; if they don't stop, the worktree stays and says why.

## 0.22.0 · 2026-11-25

- **Needs me on the Dock icon.** Herdr's Dock icon shows how many things need you in Reviews, with Herdr in front or not, and clears at zero.
- **Relevo in the command palette.** ⌘⇧P lists Relevo's commands under their own group: Reviews, Runs, New run, Review changes, Next waiting agent, Handoff, Quick replies, Find a session, Open this branch's PR, Checkouts here, Find file, Tokens, Week and Settings.
- **Lighter while the window can't be seen.** Minimized, on another Space, covered or on a sleeping display, Relevo stops what only paints (token scan, folder sync, panel bar, Runs window) and reads quotas and PRs, which feed alerts, less often. Needs herdr-app 0.1.18.

## 0.21.1 · 2026-11-25

- **Every account fits the status bar.** With two accounts nearly full and showing their resets, the others were cut off at the edge. The status bar now gives up resets, then numbers, before any account, so every chip and ring stays in sight.
- **Antigravity's two quotas in the status bar.** It shows a ring for each of its quota groups (Gemini, Claude/GPT), and its popup lists each group's 5-hour and weekly windows, as the sidebar already did.

## 0.21.0 · 2026-11-25

- **Antigravity's two quotas side by side.** Its Gemini and Claude/GPT models draw on separate quotas, so the sidebar shows a row for each, with its own 5-hour and weekly bars. The group of the model in agy's settings still decides when the account is full.
- **Antigravity's waits read right.** Its trust question reads **Trust this folder?** instead of "Signed out", and only Runs' Trust and continue answers it. Its command requests read as `Run: <command>`.

## 0.20.0 · 2026-11-25

- **Antigravity CLI writes and reviews.** Once activated, Runs, Deep review and second opinions offer it. It runs in auto mode, which approves edits and safe commands and asks for the rest, with the run's reports folder added. Deep review lists the main Gemini models and takes their effort, and **Trust and continue** answers its trust question.
- **Antigravity's quota in the sidebar.** Relevo reads agy's own usage report every five minutes for the model group of the model in its settings (Gemini, or Claude and GPT): a 5-hour and a weekly window, like the other accounts. While one of its agents reports "quota reached", the account counts as full until the reset it names. Second opinions try accounts whose quota is known first.

## 0.19.0 · 2026-11-24

- **Reviews finds your agent CLIs.** Relevo looks for Claude Code, Codex and Antigravity CLI on your login shell's PATH. One it finds that isn't in `config.js` shows in Now under **AGENT CLIS** with **Activate**, which adds its account, or **Ignore**. A CLI in use whose Herdr hook is outdated or missing offers **Update hook**.
- **Other one-login CLIs in `config.js`.** `OTHER_CLIS` holds them (`on: false` turns one off) and `IGNORED_CLIS` the ones you turned down; Settings has an OTHER CLIS section to edit both. Nothing changes for an existing config.
- **Antigravity CLI as an account.** Once activated it gets a chip, opens in a tab from the accounts list and takes handoffs. Runs, Deep review and second opinions still offer only Claude and Codex, the CLIs Relevo can run unattended.

## 0.18.0 · 2026-11-24

- **A contributor's PR you answered waits on its author.** A comment in the PR's conversation after its last push now counts as answering it, as a review does. Answered PRs no longer vanish from Now: they sit under **Waiting on others** as "changes requested · waiting on <author>" (or "approved", "you commented"), and the author's next push brings them back to Needs me.
- **Every feature asks the account's provider.** Runs, second opinions, Deep review, the account menu, quotas, the token scan and Agents read what each CLI can do from `lib/providers.js` instead of naming Codex. Nothing changes for an existing config; the sidebar now launches Codex with its configured launcher, and Deep review's default Codex model shows its name.

## 0.17.0 · 2026-11-24

- **Agents shows what every agent runs.** The line with its folder, PR, model, context and cache is on every row, not only the focused one, so you see which project and model each agent is on without moving between them. A row waiting on you keeps its first line for the reason and puts its age, ticket and branch on that line.
- **Review on an agent's branch starts on its PR.** When the branch has an open PR, Review opens on **PR #N**: the branch's commits against the PR's base, without uncommitted or untracked files. Uncommitted still lists files never committed, tagged **untracked**, with a note that the PR doesn't carry them.
- **Accounts know their CLI.** An account can name its `provider` (`claude` when unset, `codex`); Deep review, handoffs and Settings ask the provider what it can do. Nothing changes for an existing config. It is the groundwork for more agent CLIs.
- The docs and the preview panels say **Reviews**, the panel's name, instead of Inbox.

## 0.16.0 · 2026-11-22

- **Settings › About shows the version.** The Relevo and Herdr versions installed, and the newer release when GitHub has one, with how to update.
- **PRs sent from a fork leave Maintenance once merged.** In a clone of your fork, Relevo also asks the `upstream` remote for merged PRs, so a worktree whose PR merged in the original repo reads as merged. A worktree whose folder is gone no longer shows the in-flight spinner: it shows its group's glyph and offers Forget.

## 0.15.2 · 2026-11-22

- **A rerun doesn't read as cancelled CI.** GitHub keeps every run of a check on the commit, so the runs a newer one cancelled (a title edit re-triggering a workflow, for example) made a green PR say **CI cancelled** in Now. Relevo now keeps only the newest run of each check, as GitHub's PR page does.

## 0.15.1 · 2026-11-21

- **A machine that drops doesn't fail the smoke test.** An error from another machine Herdr can't reach ("layout <machine>: cannot reach") now warns in `doctor`, `smoke` and the check after a Herdr update, instead of failing Relevo for a network drop. The window's other errors still fail.

## 0.15.0 · 2026-11-21

- **A machine back online logs in again.** Herdr waits at "needs login" after a machine drops. Once its SSH key works, Relevo logs it in again by itself when it is back. Without a key, Spaces and Agents say **needs login** instead of offline, and **Log in** opens a space on this computer to type the password. Why a machine can't be reached shows in its group's tooltip.
- **Maintenance and Now tell machines apart.** Terminals to tidy and Needs me give another machine's rows its dot. A remote agent that asks you something now reaches Needs me. A machine Herdr can't reach keeps its terminals out of Maintenance, since Close can't reach them, and a close that leaves a terminal running says so.
- **Runs stays on this computer.** A run's new agent is never taken for another machine's tab with the same name.

## 0.14.0 · 2026-11-21

- **Local and remote at a glance.** Each other machine gets its own color: its group in Spaces has a server icon in it, and its spaces and agents a dot, in the narrow rail too. Local spaces and agents look as before. A machine Herdr can't reach says **offline**, its rows dim, and its agents offer no quick reply.
- **Local folders open here.** A folder's `+`, a "no space" row's `+` and the spaces Relevo opens for a local repo start on this computer, even with a remote space focused; they used to fail with "cannot reach". **New space** opens here when the focused space's machine can't be reached.
- **A machine's group folds.** Its header folds it like a folder, and it stays folded.

## 0.13.0 · 2026-11-21

- **Review opens a PR on its description.** A PR review lists **Description** above the files and starts there, with the PR's title and body as markdown, so the reason comes before the diff. `]` goes to the files and `[` on the first file comes back. Others' PRs show without HTML or images, and their links are plain text.
- **Turn panels on or off.** Settings › Panels shows or hides Spaces, Agents, Tabs, Files, and Reviews and Runs. A panel turned off is hidden at once and its mod no longer starts at the next launch. `./install.sh --only spaces,agents` makes the same choice at install, later installs keep it, and `--only all` brings everything back.
- **Relevo checks itself after Herdr updates.** A minute after the window opens on a new herdr-app or hc, Relevo loads each of its mods and tries the `hc` calls it reads, once per version, and shows an error only when something no longer works. `node scripts/relevo.mjs smoke` runs it by hand, and `doctor` warns while the installed versions are untested.

## 0.12.0 · 2026-11-21

- **While you were away says when.** Each PR change shows its age at the row's edge, `25m` or `1h`, and the list puts the newest first; it used to run oldest first. A merge takes GitHub's merge time, other changes the time Relevo saw them.

## 0.11.1 · 2026-11-20

- **Big worktrees come off.** Remove and Delete forever give git up to 10 minutes, so a checkout with a build folder of several GB is deleted instead of failing after 30 seconds. Xcode's `SourcePackages` counts as a rebuilt folder, so its package clones no longer stop a removal with "holds a repo".
- **A pushed worktree is checked fairly.** A commit that sits under a newer branch tip on GitHub counts as pushed, so its worktree no longer says "not on GitHub anymore".
- **Confirm stays where you clicked.** Remove and Delete forever turn into Confirm in place, and the row's path tooltip no longer covers its note.
- **An unmerged branch can go, after a Confirm.** **Delete branch** on a branch git calls not fully merged says what deleting would lose, "its commits are already in main" or "3 commits only on this branch", and turns into **Confirm**, which deletes it only if it hasn't moved and writes its commit to `deletions.log`. Other refusals show git's first line.
- **Trashed worktrees can be forgotten.** A worktree moved to the Trash, which macOS keeps unreadable, or whose folder is gone, sat in "recent" forever. It now shows "in the Trash" or "folder is gone" in Safe to remove, with **Forget**, which drops git's record of it and its merged branch and leaves the files where they are.

## 0.11.0 · 2026-11-20

- **Contributors' PRs show in Reviews.** A collaborator's PR on your repos rarely asks for your review, so it never showed. Reviews now lists people's open PRs on your repos as "<author> opened a PR", with a "New pull request" alert, until you review their last push; a new push brings it back. Bots and drafts stay out, and a PR from a fork stays untrusted.
- **Choose whose repos Reviews watches.** Settings › Reviews (`REVIEW_OWNERS`) takes GitHub users and orgs: `@me`, the default, is whoever runs Relevo, an org adds its repos, and an empty list keeps only review requests.

## 0.10.0 · 2026-11-17

- **Accepting the last task of a run goes back to Runs.** Once nothing else in the run waits, the panel returns to the list on that run, with what happened ("Pushed to feat/x…") still shown. A fix of a pull request goes back once its push lands, and a run that opens a draft PR goes back once the PR is open.
- **A stuck run can try again in place.** A run that used its tries and still has its writer offers **Try again**: its findings show as cards to mark, and one more try goes to the same writer, in the same worktree, with the same reviewer and pull request, carrying the marked findings (all of them if none is marked) and your note. **Prepare a follow-up** of a worktree run now starts from the repository instead of a worktree inside the run's worktree, which started without the run's work, and a fix of a pull request still pushes to it.
- **A run that does not start says why.** When the coordinator refuses a start, the run window shows why with **Start again** and **Cancel start**, and a toast says it wherever you are. **Cancel start** also closes the tab it opened. A prompt or a request for changes holds 16,000 characters instead of 4,000, so a long follow-up or a deep review's findings no longer go over.
- **A run opens one tab until it needs two.** A run opens its writer only, whether it starts from the run window or as a fix from Runs; its reviewer opens when the writing is done and checked, and a trust question it asks then shows in Runs. Run tabs name their role first ("Writer · fix-138-deep-review", "Reviewer · …"), so a cut name still tells them apart.
- **Runs keep their family together.** A fix run started from a deep review sits under it in Runs, indented, and the review lists every run it handed its findings to; older fixes are matched by their pull request. A finished run says when ("3h ago · Nov 17, 16:45") and finished runs read newest first.
- **A start that stalls says why.** While a run starts, the run window shows its steps instead of the form: the one waiting says what on (a trust question, a question in its tab, or not opened yet), with **Open its tab**, **Trust and continue**, **Keep waiting** and **Cancel start**, which removes the empty worktree and its branch.
- **The deep review dialog offers what this machine runs.** Each account's model menu lists the models it used here lately, newest first, then the names its CLI takes; Codex installed but off in Settings shows dimmed with the way to turn it on.
- **Run agents start on new Claude Code.** It asks before adding a folder given with `--add-dir`, and a run's agents are given Relevo's reports folder, so they waited on "Adding a new directory" and the start stalled. Relevo answers that question for its own reports folder only; any other folder still waits for you.
- **Fix with a run starts at once.** From a deep review it no longer opens the run form: the run starts with your usual writer and reviewer and the tests the repository declares, and Runs shows it starting; **Adjust…** opens the form when you want to choose. A run starting reads as steps (worktree, writer, reviewer, tests), each done, going or waiting, and one stopped on a question turns red with **Trust and continue**. The run form is tighter: the repository on one line, accounts as their colored letters with their quota, and Start on the right.
- **The run window keeps drawing when a run is opened in it again**, instead of stopping on "FocusHandle.focus() cannot run during render". **Fix with a run** from the run window closes the deep review before it opens the fix, so the review leaves Needs me.
- **Choose a deep review's reviewers.** **Deep review** opens a dialog with one line per reviewer, up to six (two by default): its account, with its color and a bar of how full its quota is, its model and its effort, each a menu. **+** adds a reviewer, digits set the count, Enter starts, Esc cancels, and "Remember for next time" keeps your choice. Settings › Deep review stays the base default.
- **Codex only where it is installed.** A machine without the `codex` command never offers Codex, whatever `USE_CODEX` says, so a setup with only Claude Code works out of the box.
- **An accepted run commits like you would.** Its commit takes the writer's message, which it now writes in the repository's style (conventional commits like `fix(scope): …` when the repository uses them), or a subject from its summary with its details as the body. It was the run's title with the whole prompt as the body.
- **A task reads at a glance.** Its detail opens on one line of where it stands ("Ready to accept · make test passed · Codex approved"), which for a fix of a deep review also says "· 1 major from the deep review left", in amber, when one is. Then the writer's summary and, for such a fix, "3 of 4 majors handled · 1 left", the ones left, what it handled and the minor notes, one line each. What it changed and who did what are always in view: the files with **Review** (`d`), which opens the change in the review pane, then one line per step. Anything still open, a finding left by the deep review or one the run's reviewer found, has **Ask to fix**, which marks it "✓ To fix" (a second click unmarks it), and **Ask to fix all (N)** marks every one of its section. Marked findings show as "3 to fix" with an optional note, **Send feedback** and **Clear**; only Send writes the request, with each finding's file, problem, fix, proof and who found it, to the writer as another try, or as a follow-up when no tries are left. A deep review shows its majors and folds its minor notes. A fix of a pull request is accepted and pushed in one click. Two deep reviews of one PR name the commit each read.
- **Runs you can tidy.** A click on a run selects it and shows Edit, Close and Plan (`e`, `c`, `p`); a second click or Enter opens it. A closed run offers **Archive** (`a`) and **Delete**, which also removes its worktrees unless one has uncommitted work, and older finished runs offer **Archive all**. Runs closed over a week ago archive themselves.
- **A fix reads against its deep review.** A run started from a deep review shows, per finding, what it did: its writer's verdict, or Changed when its report or its diff touched that finding's file, or Not touched. The deep review links to its fix run and marks each card with that outcome. **Fix with a run** and **Post as draft review** close the deep review, so it leaves Needs me. A finished run offers **Close** on its row, which files it under older finished runs, and try lines read "1st try".
- **A run's agents build what they change.** They start in Claude Code's auto mode, in their own worktree, without the OS sandbox, which blocked builds that need the network or a cache outside the checkout (SwiftPM, a first `npm install`). `RUN_SANDBOX = true` in `config.js` turns the sandbox back on. A writer that changed the code but could not run its tests no longer stops the run: the coordinator runs the tests and the reviewer reviews.
- **Codex can be off.** Settings › Codex › Off (`USE_CODEX = false`) keeps Codex out of every account list and every default: runs, second opinions, deep reviews, handoffs, the status bar and the sidebar. A run that last used Codex picks a Claude account instead.
- **Agents go when their part is over.** A deep review's reviewers close their tabs once they report, and **Done** removes the review's worktrees. A run in its own worktree closes its writer and reviewer once it is accepted or cancelled. An agent that is working stays, and so do agents a run borrowed from your sessions.
- **A fix run answers every finding.** A run started with **Fix with a run** from a deep review gives each finding a verdict, Fixed, False positive (with the code that shows it), Won't fix (with why) or Needs your call, and its summary groups them with what needs you first.
- **Runs read like a report.** Before you accept shows the reviewer's findings as cards (level, file, problem, fix), then what nobody checked, folded and once each; a writer's note that a passing check disproved and a review older than the latest writing are left out. A stuck task opens on why and its way on, the run window's next step names the buttons it shows, and an error is one line with the rest on hover. Chips read "2nd try (last)" and "3 attachments", Activity and the log show agents by name and times as "3m ago", test output is a monospace block ending where it failed, and test commands are typed as `npm test; make lint` instead of JSON.
- **Deep review a pull request.** A PR of yours offers **Deep review**: the reviewers in Settings › Deep review (by default two Claude Code sessions on the repo's account: Opus and Sonnet, both at high effort; Codex is one choice among the accounts) each review the whole PR against its base in a worktree of its exact head. The repository's tests run once and every reviewer gets their results and the PR's checks on GitHub; missing evidence goes in their notes instead of stopping them. In Runs a deep review is one row and one page: each reviewer's verdict, a line on what to do next, then the findings by level with their file and line (a click opens it) and the fix. What both reviewers found, on the same or a nearby line of a file or in much the same words, is one finding marked "Both". What nobody checked stays folded, and **Done** closes every reviewer's part. **Post as draft review** puts them on GitHub as a pending review with a comment on each line, **Fix with a run** fixes every blocker and major, and **Done** closes it. A reviewer whose account is past 90% moves to the one with the most left; Codex past it sits out. The ▾ beside it runs the review skills you type most (`/code-review`, `/code-review-pr-fix` and the like) on the PR.
- **A review that asks nothing stays out of Needs me.** A comment-only review after your last commit read "review from devin-ai-integration, copilot" even when it said "No issues found" and left no thread, so a PR that only waited for an approval sat in Needs me while its twin sat in Ready. A comment-only review now counts while the PR has unresolved threads; changes requested always count.

## 0.9.0 · 2026-11-17

- **Land shows it is landing.** After **Confirm land** the card stayed as it was while GitHub checked and merged, and the PR card lingered after the merge. Now the PR turns at once into a landing card, "Landing…" then "Merging…", with no second copy of the PR. A toast says "Merged" as soon as GitHub has merged it, and the landed card stays in Now for a minute before going to Maintenance. A refused merge brings the PR card back and says why.
- **Review on PRs you were asked to review.** A PR waiting on your review offered only its skill and Open PR; **Review** (`r`), the whole PR line by line in the review pane, was left out exactly there. It now shows on every PR whose repo is cloned here.
- **A skill starts on an account with quota left.** **resolve conflicts** and the other PR skills moved off the repo's account only once it was at 100%, so at 98% they started on an account about to stop. From 90% of either window they start on the fallback account with the most left, and the button's tip says why ("Personal is at 98% (5h) — using Team").
- **The review pane colors code.** Diff lines show keywords, strings, numbers, calls, types and comments in the Files editor's colors, over the same green and red tints. It knows JS and TypeScript, Go, Swift, Rust, Python, shell, C-like languages (C, Java, Kotlin, C#), CSS, JSON, YAML and SQL; other files and lines over 400 characters stay plain.
- **Review opens on the changes.** An agent card whose work was committed since it was read opened an empty review ("No uncommitted changes") and needed a click on **All changes**. With nothing uncommitted, the review now opens on the branch's changes against its base, and **Review** reads the checkout again so the card catches up. Picking **Uncommitted** by hand still shows it, empty or not.
- **Spaces holds up when folders move.** A folder whose path starts with `~` opens its new spaces again; Herdr took the `~` literally and failed with "cannot start /bin/zsh". A folder path or repo that was moved or deleted says so instead of failing in Herdr, and a space whose folder is gone reads "folder gone" instead of its old branch. A folders file that can't be read (bad JSON, no permission) is never saved over, a save that fails says why, and a corrupt stored value no longer breaks the sidebar.
- **`doctor` says what an update leaves to you.** It warns while the space-folders mod is still installed, since Spaces replaces it with the same folders, and its hook warning gives the command that fixes it. The README's update section is the one way to update, including from `live-relevo.mjs` installs, which left every mod but `relevo` behind.

## 0.8.0 · 2026-11-16

- **A run's Claude writer stops asking for each command.** Its Bash already runs in the OS sandbox with no way out (`allowUnsandboxedCommands: false`), so `autoAllowBashIfSandboxed` is on for it: `npm test`, `ls` and the like run without a prompt, and anything the sandbox blocks still fails. Your own Claude settings don't change.
- **Runs say it right.** A run whose tasks were all cancelled reads "cancelled" instead of "needs a plan before agents start". A second opinion's cost line counts its review ("1 review") instead of "0 attempts". The review pane opened on a run's change no longer offers to send comments to an agent that isn't there.
- **Planning stays out of the way.** A run's Edit dialog shows its Brief; Outcomes and Ownership (steps, owner, priority, lead) appear behind **Planning…**, or straight away for a run that uses them. The run window shows saved setups and "Wait for earlier tasks" only when there is one to use, and offers the previous setup only after you move away from it. Relevo counts on this machine how often each part of Runs is opened, to keep what is used and drop what is not.
- **Accepting a run opens its draft pull request.** In a run of its own worktree, **Accept and open draft PR** commits, pushes the run branch and opens a draft PR described by the run: the expected outcome, what changed, the checks, the review and what nobody verified. Without an origin, or if `gh` fails, the commit stays and the reason shows. `RUN_DRAFT_PR = false` in `config.js` keeps it to the commit.
- **Fix a pull request with a run.** A PR of yours with failing CI, changes requested or unresolved comments offers **Fix with a run** in Reviews: the prompt is written from GitHub (failing checks, and each unresolved comment with its file and line), the run starts on a copy of the PR's branch, one agent fixes, another reviews, and after you accept **Push to <branch>** adds the commit to the pull request. The push is never forced.
- **A second opinion on any agent's work.** On an agent's row in Reviews with uncommitted work, **Second opinion** opens a reviewer of another provider beside it, runs the repository's tests on the work as it is and sends the reviewer the diff. The verdict, with failing tests as evidence, waits for you in Runs; the agent whose work it is hears nothing unless you ask for changes.
- **A new run fills in its own setup.** Its tests start as what the repository declares (the `test` script of `package.json` with npm, pnpm, yarn or bun, `go test ./...`, `cargo test`, `pytest`, `make test`), until you pick others. The agents you used last are kept only while their accounts have quota. Opened from a run's worktree, a new run points at the repository it came from, not inside the other run. The setup line names the tests: "app · own worktree · Team → Codex · npm test".
- **Runs start without getting stuck.** When a new run's agents stop on "trust this folder", Runs says so under Needs me, with **Trust and continue**, wherever you are; before, the note sat in the run window, left behind in the space you started from. A Claude writer writes its progress and report without asking. A Claude reviewer starts without your hooks, and a Codex reviewer never stops to ask: what your hooks or instructions start outside its sandbox fails and the review goes on.
- **A run says which tests ran.** The Tests step of a task names the command and, when its runner prints it (node --test, Jest, Vitest, Mocha, pytest), how many tests passed: "npm test passed · 3 tests" instead of "1 of 1 passed", which counted commands and read like tests. A failure names the command that failed, and several commands are counted as checks.
- **See a run's code in Runs.** A task of a run in its own worktree lists the files it changed with their added and removed lines, under who did what. **See the diff** (`d`), now beside Accept while the result waits on you, or a click on a file opens that change in the review pane beside the panel: exactly what the reviewer saw, or what you accepted. It used to open the run window, where the diff was one more click away.
- **History no longer fills up.** A full Runs queue (200 tasks) archives finished tasks idle for a week before it takes a new one, as **Archive older than 7 days** does by hand, instead of refusing. The goals file keeps its newest thousand saves instead of refusing every save once it had a thousand. An install keeps the ten newest backups of what it replaced; it had kept every one.
- **The Runs coordinator rests when idle.** With nothing to do for ten minutes it exits and its terminal goes with it; a command that leaves it work, or the Inbox's once-a-minute check while a run is open, starts it again. A watch on an agent's events that ends (the terminal restarted) is opened again instead of leaving the coordinator deaf to that agent. Installing an update of the runs code stops an idle coordinator so the next run uses the new version, and leaves a busy one to finish.
- **Runs say why a task waits.** A queued task no longer just reads "not started" or "waits for its agent": its row and its window say "waits for a free slot: 2 tasks run at once", "waits for “Fix search”, which works in the same checkout", "waits for Luna, which works on “Fix search”" or "waits for Luna to be free".
- **Tokens holds less in memory.** Between reads the token scanner keeps only the saved list of each day's message ids, not a set of every id from the last 31 days (about 8 MB here); a read builds the set of a day only when a message from that day comes in.
- **Runs fixes.** A reviewer that sits on a prompt is waited for instead of blocking the task and costing it an implementation round. A change longer than about 1,500 lines reaches the reviewer cut short instead of as "Could not read the diff". Closing the laptop no longer times out running attempts. Two cancelled tasks no longer stop every other run from starting, and an attempt whose agent's tab is gone can be reconciled. Runs keeps loading once its saved state passes 1 MiB. A finished run's worktree that can't be read says so, with **Read again**, instead of "checking…" for good.
- **Inbox and Spaces fixes.** An agent in a folder that was deleted no longer freezes every agent card. A reply left open after its question was answered in the terminal lets go of the keyboard. "close N" in Spaces disarms after four seconds or when the quiet spaces change, and a drag let go outside the list ends when the pointer leaves it.
- **Smoother lists.** Reviews does its per-PR work once per draw instead of once per row (a list of 150 PRs read the run sources 150 times on every key press), and a closed row builds only the button it shows. Typing in the run window saves the draft at most once a second instead of on every key, and closing or creating still saves at once. The agents list reads its accounts once per draw and redraws once per row the pointer crosses, the tab bar reads the panes once, and Spaces reads its colors and PR counts once. The Files tree draws only the rows in view, and a review of a huge branch lists its first 200 files and counts the rest.
- **Less work in the background.** Spaces no longer reads every repo's git in the same second: the once-a-minute look takes two places per tick, at most four at once, and a space quiet for over a day is looked at every five minutes. It forgets the folders a space's terminal left and gives back watches of repos no longer shown. The review pane reads the open file's diff again only when the file changed. A queued auto-merge is asked about every two minutes once it is a few minutes old. Claude Desktop sessions are kept as the few fields a row needs instead of whole files (about 28 MB less here), and the "viewed" marks keep the newest forty reviews.
- **The review pane never shows one file's diff under another's name.** A slow diff for a file you left is dropped when it arrives.
- **Tokens saves again.** Herdr writes files of at most 1 MiB, and the token scanner's files had grown past it, so since then nothing was saved and every start read weeks of transcripts again. The scanner now keeps its offsets in eight parts and each day's message ids in its own file, picks up the older files, and says "Not saved" in Tokens if a save fails. A transcript listing that fails no longer makes the next read start over.
- **Runs survive a lost coordinator.** A coordinator killed with `hc kill` now stops cleanly. A lock left by a dead coordinator, or one whose number went to another program, no longer blocks a start or makes Pause wait 20 seconds. While a run is open, the Inbox checks once a minute and starts a coordinator again if none is alive.
- **Calmer lists.** Spaces lists a space's commands that run, listen on a port or failed, and leaves out a resting shell, which Maintenance still tidies. In Agents, a row that waits on you keeps its first line for the reason: its age and ticket move to the line below until you select it. The Agents section is called **Needs me**, as in Reviews and Runs.
- **Spaces starts open.** Every space shows its terminals and servers, not only the one you are in, and the "N quiet for over a day" line and the "no space" rows start open too. A chevron still folds one, and it stays folded.
- **Agents by state again, everything shown.** The priority view has one section per Herdr state, **Needs me**, **Done**, **Working** and **Idle**, each with its count and colored like its state. Nothing folds on its own: every working and idle agent is listed, and Settled sits last, open. Claude Desktop sessions and Claude Code in other terminals join the section of their state. Spaces no longer lists agents or Claude sessions; it shows terminals and servers, and a repo gets a "no space" row only for a terminal or a server.
- **Pictures of the new left bar.** The README shows Spaces by folder beside the Agents queue, and the preview shows the left bar as it is now, Spaces above the queue, both drawn from the mods with demo data.
- **Terminals live in Spaces now.** The Terminals tab is gone: every terminal, its port and its actions show under its repo in Spaces, and Maintenance still lists the ones to tidy. The panel's tabs are Reviews and Runs again, and Issues is back on `⌥⌘5`. Your `keys.json` keeps the key you had until you change it: set `cmd-alt-5` to `relevo.panel-issues`.
- **Agents is a queue by turn.** In the priority view the list reads top to bottom as what to do next: **Needs me** (what asks), **Came back** (a result you have not looked at, its name in bold until you do), then what works on one line, "2 working · billing · api", that opens on a click. Idle agents leave the list and live under their repo in Spaces; "3 resting in their spaces" opens them. Claude Desktop sessions and Claude Code in other terminals join the queue by their turn instead of separate groups. Each row that waits on you carries one dim line with its branch, its PR and its context once past 80%.
- **Each repo's PRs, and quiet spaces out of the way.** A space's row shows how many of its PRs are open in Reviews, in red when one needs you; a click opens Reviews filtered to that repo. Spaces with nothing running, asking, changed or listening for over a day fold into one line at the end of their folder, "3 quiet for over a day", which opens to show them and offers **close 3** on a second click. Nothing is ever closed on its own, and `⌃1`…`⌃9` still count the rows you see.
- **Everything alive under its repo.** The space you are in opens in the Spaces list to show what runs in that repo, wherever it runs: its agents with what they need, its Claude Desktop sessions and Claude Code in other terminals, each terminal with its port (a click on the port opens it; Restart, Stop and Close on hover, Close asking for a second click), and servers started in other apps, like "vite in Ghostty :5173". Other spaces show their port and open with their chevron. A repo with something alive but no space shows as a "no space" row in its folder, with `+` to open a space there.
- **Spaces by folder, one row per repo.** The spaces list is Relevo's own now: spaces grouped by folder (your account contexts, plus any folder you add with the folder button, with its name, color, where its new spaces start and which repos it collects), each repo one row with its branch when it is not main, `↑`/`↓` against its upstream, how many files changed and the mark of its most urgent agent. A worktree sits under its checkout. Drag a space onto a folder to put it there; right-click a folder to edit or delete it. The spaces' order follows the list, so `⌃1`…`⌃9` go to the row you see. Your existing folders carry over, and the space-folders mod is no longer needed.
- **Run again types only into the shell.** After stopping a tab's command, Run again waits until its shell is back in front; if the program does not stop, it types nothing and says so. A command with control characters is not offered to run again.
- **Terminals read a tab's command.** A tab opened with a command runs it in a shell that stays; Terminals now shows that command ("node fail.mjs") with "ended" once its shell is back, and **Run again** types it into the same shell, stopping it first when it still runs.
- **The panel tabs fit.** The tab bar is wide enough for Reviews with its count, Runs and Terminals; before, Reviews and Terminals were cut at both ends.
- **Maintenance tidies terminals too.** A Terminals to tidy group lists a command that failed (with **Restart**), the finished ones in one row (**Close N**), what runs with no pane for over an hour (**Show**) and shells idle over a day (**Close**); `d` closes one when pressed twice, as it removes a worktree.
- **Terminals.** A third tab in the panel, beside Reviews and Runs (`⌥⌘5`; Issues moves to `⌥⌘6`), lists every terminal that is not an agent, by space, then the ones running in the background, shells idle over a day and the finished ones. Each says what runs in it and the port it listens on; a selected one shows its last lines, with Open, Peek, Open its port, Restart, Stop, To background and Close (press `x` twice).
- **The README's pictures redraw from the code.** `node scripts/shots/readme.mjs` renders the preview and the README pictures from the mods with demo data (headless Chrome), and a test keeps every scene drawing. `scripts/shots/README.md` says how to add a scene.
- **New pictures.** The preview and the README's pictures of Now, answering an agent, While you were away, the review pane, account usage, a PR's checks, Maintenance and Runs are drawn from Relevo's own code with demo data, so they show the redesign; the README also covers Claude Desktop detail and the Elsewhere group.
- **`doctor` says when the install is behind.** Run from a checkout, it now compares the installed files with the checkout's and warns "the install is behind this checkout: N files differ", even when both carry the same version, as after merging work that has no release yet.
- **Now reads calmer, and Tab is always in sight.** Rows that need you keep their red disc and red words, but only the open row is shaded, so a long Needs me list no longer turns pink. The key bar keeps `tab` and `esc` at the right with `?`, which now reads "? keys", so switching views shows even in the default 380 px panel.
- **The status bar keeps its line under the accounts.** The account usage at the right of the status bar now draws the same top line and background as the workspace status beside it, and an account near its limit is tinted inside the bar instead of over the line.
- **Claude in other terminals shows up too.** A Claude Code session started in Terminal, iTerm, VS Code, Ghostty or any terminal outside Herdr appears in the agents list under **Elsewhere**, with the app's name, what it is doing, what it asks or its last words; a click opens its last message and **Show <app>** brings that app forward. The hook notes each such session in a small local file and removes it when the session ends; Claude Desktop sessions and scripts are left out. Update the installed mod for the hook to start noting them.
- **Read what a Claude Desktop session is doing without leaving Herdr.** The group is called Claude Desktop, and each session reads like an agent: what it is doing now ("editing ui.js", "Run the tests"), the question it asks, or its last words. A click opens its last message and its title right in the list, with **Open in Claude Desktop**; the selected Reviews row shows the last message too. Relevo reads only the end of the session's local transcript, and only when it changed.
- **Reviews opens on Now.** The Reviews tab, its shortcut and the command always land on Now; Maintenance is one `Tab` away, and `Tab` again comes back. `m` still goes to Maintenance, and `n` starts a new run from either view.
- **The way back stays in a narrow key bar.** When a list's keys do not fit, whole keys from the end hide instead of being cut mid-word, and Esc stays at the right next to `?`. In an open task, Ask for changes reads "r changes" in the bar.
- **Now says when nothing needs you, and what it could not read.** With nothing waiting, Now shows a check, "Nothing needs you", what is still in flight, and **m** Maintenance and **n** New run (in Now, **n** always starts a run). The first read shows what has been read and grey rows where pull requests will be. A source that failed (GitHub, agents, runs) is a row under Could not read that says how old its data is, with **Retry** on **r** or Enter. While you were away is a group of normal rows with Dismiss. At the 280 px minimum the legend reads "Me · Flight · Ready", rows drop the age and a row's action becomes a chevron.
- **How to read Relevo.** The README opens with "Whose turn is it?": the four groups, how a row reads, the keys that cover most of the work and a picture of a row, a run, the three levels and the symbols.
- **Compare attempts, see what a run cost, accept several results.** An open run shows one line of cost under its summary: agent minutes and tokens against the run's caps (red at the cap, never a stop), attempts, tests passed and pull requests shipped, with **Pause automation**. A selected task lists its attempts, and **C** on one written more than once compares them side by side (what the reviewer said, tests, files changed, time, tokens, your note) with **See what changed between them**. **x** selects results that wait on you, **X** every one of the same repository, and **Enter** accepts them together; when one is not approved or fails its tests, the first Enter arms and the second accepts. An accepted or cancelled task offers **Re-run with changes…**, and **Saved setups** opens in the Runs list with **Start** and remove on each.
- **A run opens in the panel.** Runs lists each run as one row that says what it is doing or wants now ("3 results wait for your review", "stuck: the reviewer rejected it twice") and what it shipped ("2 pull requests merged: #38, #42"), grouped Needs me, In flight, Ready and Not started. Enter or a click opens the run right there with its tasks; a stuck task says why in the reviewer's words and offers **Prepare a follow-up**. Enter on a task shows who did what and the decision: **A** then Enter accepts, **R** asks for changes, **D** opens the diff. `j`/`k` move, Esc goes back, `n` starts a run. The run window stays for planning a run and for a task's diff, evidence and activity.
- **Keys you can see.** Every list ends with the keys that work there. `j`/`k` move, `g g` and `G` jump to the top and bottom, and on a selected row `r` reviews, `o` opens, `a` marks addressed (`u` undoes), `l` lands a ready PR; the row shows each key beside its button. `/` filters Now. In the review pane, `c` comments, `v` marks viewed and `[`/`]` move between files. The `?` sheet lists them all.
- **Maintenance is for cleaning up.** It opens with three counts, Safe to remove, Needs a look and Old, and every worktree is one row: its repo, its branch, the one reason it is there ("merged #38", "merged, but has files git ignores", "work that is not saved anywhere") and its size on disk. Safe to remove shows how much space the group takes. Select a row that needs a look and it says what removing it would lose, naming up to five files git never saw. `x` selects a worktree and `X` every safe one (merged ones only); `d` asks once ("Remove 3 merged worktrees?") and then removes each with the same checks and log as before, saying which ones stayed and why. Old also lists local branches nobody touched in 30 days, with **Delete branch** (`git branch -d`, so git keeps one that is not merged). In a narrow panel the legend keeps glyphs and counts and rows drop their size.
- **A selected PR says which check failed.** Open a PR row and it names the checks that failed, are running or were cancelled, lists the ones that passed with one box per check, and shows how many files changed, whether anyone reviewed it yet and when it was opened, without going to GitHub.
- **Agents at a glance.** Each agent in the sidebar is one line: a mark for whose turn it is (a red disc needs me, a spinner is working, a check has finished), its name and what it is doing or needs, such as "writing #43" or the question it waits on. The agent you are on opens a second line with its PR, model, context and cache. The groups are Needs me, In flight and Idle, each with a count, and a long Idle group shows three and folds the rest. The "Needs me" pill is gone from the rows.
- **Runs tell you when a result is ready.** A result that comes to wait on you posts "Result ready" with the task and the reviewer's verdict; a click opens Reviews with that result selected. Accepting several at once posts "Batch accepted" with how many and their repository, and its click opens the run.
- **Reviews: Now and Maintenance.** Reviews opens on **Now**, grouped by whose turn it is: Needs me, In flight and Ready, with their counts as a legend and how long ago PRs were read. What can wait moved to **Maintenance**: PRs older than 45 days, worktrees, everything you marked addressed or landed (each with Undo) and agent time. `m` and `n` switch views. The Reviews badge is now exactly the Needs me count.
- **The Inbox reads as rows: whose turn, what, why.** Every item is one line that starts with who holds it (a red disc when it needs you, the spinner while agents or CI work, a check when one key finishes it), then what it is, the one reason it is here, its age and its one action. Click a row, or move to it with the arrow keys, and it opens in place with its details and every other action; Esc closes it. A waiting agent always shows its question, the command it asks about and its numbered answers. A PR with failing CI or requested changes is now marked as needing you, like an agent that asks.
- **Accounts say what happens next.** The usage popup shows each account's 5h and weekly window as a bar with its reset time, says when one will be full within the hour ("full in 9 min at this pace"), and offers **Continue with…** in place of **Start here** for an account at 95% with an agent on it. The handoff popup shows how much room each account has and whether it continues the same conversation or starts from a note. In both, the number keys pick a row, and `R` refreshes the usage popup. In the status bar an account over 80% is tinted and shows when it resets, an old reading shows its age, and a narrow bar keeps only chips and rings.
- **Plain words in Runs.** A round is now an attempt ("attempt 2 of 3"), checks are tests ("tests 3 of 3 passed"), Blocked is Stuck with **See why**, Request changes is Ask for changes, Ready for your review and the Needs you list are Needs me, and the roles read "Writes it" and "Reviews it". Stored fields and states are unchanged.
- **One set of glyphs.** Folds, refresh, more, check boxes and menu arrows are drawn from 28 icons in `mods/relevo/icons/` instead of text characters, so they line up and take the theme colour.
- **A clearer review pane.** A file shows its folder dimmed and its name bright, with a tag for its comment count, **new** on a file the change adds and squares for how much was added and removed. A commented line keeps its number, with a comment icon beside it. Each saved comment sits under its lines as a box, the open file's comments are listed above the footer with a × that deletes just that one, and `⌘↵` sends the comments to the agent like **Send to agent**; in an open comment it saves the comment.

## 0.7.3 · 2026-11-14

- **A permission longer than the screen shows whole.** With the optional hook installed, a command or a plan that doesn't fit the agent's screen shows complete in its Inbox card and can be answered there, when everything the screen still shows of it matches what the hook noted. Before, the card said "Can't read all of what this asks. Open the agent." Run `bash ~/.config/herdr-app/mods/relevo/hooks/relevo-labels.sh --install` once to add the new event to each account; without it everything works as before.
- **A long question reads whole.** An agent's own question of three lines or more showed its first line as if it were a command to approve, and each line was cut off. The card now shows the whole paragraph, wrapped.
- **A run says how it is going.** The implementing agent writes what it is doing, its percent done and its time left, and the run shows it instead of "Awaiting implementation report".
- **What nobody verified shows where you accept.** A result waiting on you lists, on its Summary beside Accept, the reviewer's findings below the bar and what either agent could not run or prove. The full reports stay in Result.
- **Review findings have levels.** A reviewer lists blocker, major and minor findings. Only major or above sends the work back; minor ones reach you as notes, with what the reviewer could not run or prove. `RUN_MUST_FIX` in `config.js` moves the bar.
- **What run agents are told is in two files.** `runtime/roles/executor.md` and `reviewer.md` hold the words; the coordinator fills them in.
- **Run checks find your tools.** The coordinator ran checks with the Herdr core's PATH, where Node from fnm or nvm isn't, so `node --test` failed to start, the implementer was sent back for nothing and the run blocked once its rounds were spent. Checks now run with your login shell's PATH, and a check that can't start blocks the run with what to fix instead of using a round.
- **The run window works with Node from fnm or nvm.** Every action in a run (Accept, Request changes, starting a run) ran `node` with the Herdr app's PATH and failed with "cannot run node". The installer records the node it ran with in `relevo-install/node`, Runs use it, and `doctor` says when it's gone.
- **The reviewer sees the change.** It has no shell, so it reviewed only the files it read. Its prompt now carries the diff against the run's base and the new files.
- **Settings keeps what it doesn't edit.** Saving Settings rewrote `config.js` with only its own fields, dropping `RUN_CODEX_MODEL` and `RUN_MUST_FIX`. Every other export is now written back as it was.
- **A run's git work is safe from its agents.** Relevo reads a run worktree through its own folder in the base repository, so a rewritten `.git` file is ignored, and no filter, diff program or nested repository in the worktree can make it run a program. A run's commit leaves submodules and repositories an agent made as the base has them; the reviewer still sees a submodule pointer that moved.
- **Agents start clean.** An agent Relevo starts no longer takes a parent Claude session's account folder or child-session marker, which a Herdr core started from inside Claude Code would pass on.
- **An installer.** `./install.sh` installs or updates Relevo and keeps the files you changed, with the new version beside them as `.new`. `node scripts/relevo.mjs doctor` checks the install and the programs it needs; `uninstall` removes it. `--dry-run` shows what would change.

## 0.7.2 · 2026-11-12

- **A PR you just opened stays in sight.** For its first day, a PR of yours shows under **YOUR PRS** as "new, CI passed", "new, CI running" or "new", even when it only waits for the merge. It stays out of the badge count. Before, one with green CI went straight into "▸ N ready to merge" and one with CI still running showed nowhere.

## 0.7.1 · 2026-11-11

- **Clear what's done.** A result or decision under **Ready for you** has a ✓ that hides it until the task returns a new revision or the question changes. Nothing is accepted. Hidden ones fold under "▸ N addressed" with **Undo**.
- **Close a run.** **Close** on a run asks first, cancels its open tasks and closes it. A pending decision stays in its history as unresolved. Closed runs fold under "▸ N closed runs". The worktrees of cancelled tasks stay; remove them from the run window.
- **A key for Runs.** ⌘⌥3 opens Reviews, ⌘⌥4 Runs and ⌘⌥5 Issues. Notifications open Reviews. Merge the three lines from `keys.json` into yours.

## 0.7.0 · 2026-11-11

- **Runs: hand a task to two agents and decide on the result.** The panel now has two views, **Reviews** and **Runs**. **+ Run** takes a prompt; one agent implements, your checks run, a second agent reviews, and the result waits for you under **Ready for you** with its agents, round, checks, verdict and age. Accept with **A** then Enter, ask for changes with **R**, or defer. Rounds, minutes and concurrency are bounded, and nothing is sent twice: a delivery Relevo cannot confirm waits for you to reconcile it.
- **Each run in its own worktree.** **Start** creates `run/<slug>` under `~/.herdr/worktrees`, copies the files your repo lists in `.worktreeinclude`, and opens the implementer and reviewer you picked in two tabs. Accounts at 100% are skipped. **Existing sessions** uses agents you already have open instead.
- **Accepting commits what was reviewed.** Acceptance commits exactly the tree the reviewer saw to the run branch, without hooks; anything changed afterwards stays uncommitted. From there: **Open draft PR**, **Remove worktree** (a branch with commits stays), or **Commit accepted changes** if the commit did not land. A cancelled run offers **Discard worktree**.
- **Accept several at once.** **Review a batch** previews and accepts several results of one repository, and commits each run to its own branch.
- **Run agents stay in their checkout.** Codex runs with `workspace-write`. Claude runs Bash in the system sandbox and cannot edit Relevo's state, locks, mods or settings. Both can write their report and nothing else outside the worktree. Codex's "Update available" prompt is skipped when it holds up a run.
- **The run window.** A run opens as a pane beside the work: status chips, the agent's summary as markdown, the diff with **Back to decision**, evidence, activity and searchable shortcuts (**?**). Command-Enter submits the prompt and a change request. Setups and unsent drafts are kept per run.
- **Archive finished work.** **History** offers **Archive older than 7 days** for the run you are in. Tasks move to `relevo-workflow/archive/<month>.jsonl` with their events, and their evidence leaves the disk. A task an open run still needs stays. The queue holds 200 tasks and says so when it is full.
- **Usage in the status bar.** Each account shows the window closest to its limit, with when it resets. A long window is labelled by its length, so Codex's reads "30d".
- **Lighter while idle.** Slow checks no longer hold other tasks. The Inbox and the run window read a small revision file and only reload when it changes; the Inbox used to parse the whole state and redraw every 5 seconds.

## 0.6.3 · 2026-11-05

- **The Inbox leads with what waits on you.** Sections now run: waiting on you, In Desktop, landing, review requests, your PRs, uncommitted work. Review requests come before your PRs, since a teammate is blocked on them. Agent time folds to "▸ Agent time today · 5h 20m" with **Week** on the line, and merged worktrees to "▸ N merged worktrees" with **Remove N** on the line. A merged worktree with uncommitted files stays in sight, and so does the one a merge alert brings you to. Folds you open stay open after a reload.
- **The summary matches the list.** The reviews and your PRs tiles count only the last 45 days, like their sections; older PRs still fold under "▸ N older than 45 days".
- **The side panel stays as you left it.** Herdr's tabs remembered the side panel per space, so going to an agent in another space opened or closed the Inbox. The layout now uses **relevo-tabs**, Herdr's tabs without that memory. Copy `mods/relevo-tabs` and the layout when you update.
- **PR sessions you can tell apart.** A session opened from a PR card gets a space named after it, like "app #108 · resolve conflicts". **resolve conflicts** now watches the PR's checks after pushing and fixes what the merge broke until they pass.
- **A lighter Relevo.** Fewer processes per scan, fewer redraws across mods, the Tokens scan writes only when something changed, and the Files panel stops polling a folder it already watches.
- **The hook runs in bash.** `relevo-labels.sh` uses `jq` (in macOS 15 and later). It takes about a third of the time and a session end only clears labels. If you set up the hook before, run `bash ~/.config/herdr-app/mods/relevo/hooks/relevo-labels.sh --install`.

## 0.6.2 · 2026-11-05

- **A receipt for each turn.** When a Herdr agent or a Claude Desktop session stops working, Relevo adds up what that turn took: new context, output and the subagents it started. A turn over 5M gets an alert saying how much went to subagents, and **Tokens** lists the day's five heaviest turns.
- **Resolve merge conflicts from the card.** A PR with conflicts leads with **resolve conflicts**: a session in a worktree of the PR's branch that merges the base, keeps both sides working, asks you when a conflict needs a decision, runs the checks and pushes without `--force`. A skill under Settings → Merge conflicts takes the built-in prompt's place, and ▾ always offers the full PR fix beside it.
- **Quieter Inbox.** Desktop sessions ready for review fold under "▸ N ready for review"; only the ones asking something stay open. Landed PRs fold under "▸ N landed", in GitHub's merged purple.
- **A PR stays with its agent.** An agent that ended its turn with a monitor still watching CI is still on its PR: the card says "waiting in the background" instead of offering the skill again.
- **Cards follow the agent.** In a form with several questions, the waiting card moves to the next question as the agent does. It says **Answering…** while your answer goes out and **Next question** when the answer brought another.
- **Land when GitHub hasn't settled.** Right after a push GitHub reports the merge state as unknown for a while; with CI green and no conflict, **Land** shows anyway, since it reads the PR again before merging.
- **PRs that load on a slow day.** The PR list asked GitHub for everything at once and could pass its time limit, which showed as "unexpected end of JSON input". Your PRs now come ten at a time, review requests on their own, and a failed query is tried once more.
- **Fixes.** A click on a waiting card can no longer be lost behind a send that never finished. A stuck read of agents or PRs lets the next one run, and a failed one says so in the Inbox. **Mark seen** no longer misses a same-size edit made in the second the index was written.

## 0.6.1 · 2026-11-05

- **Land never merges commits you didn't see.** A card can be minutes old. Land now reads the PR again first: when it has commits newer than the card, nothing is merged, a toast says so and the PRs are read again, instead of showing GitHub's "Head branch was modified".
- **A stuck PR read no longer freezes the list.** A read that never answers stops blocking the next one after 2 minutes, and the Inbox header turns red with "last read failed", the error in its tooltip.
- **A gone prompt cache reads dim.** Only a cache about to expire, under 10 minutes, stands out in `ansi3`.

## 0.6.0 · 2026-11-05

- **Where your tokens go.** `⌥⌘U` opens **Tokens**: output and new context by surface (Claude Desktop, terminal, automatic sessions, Codex), by project, by subagent type and by day, for today, 7, 14 or 30 days and any account. It also shows how much came from conversations cached again after an hour's pause. It reads the transcripts on your Mac with `grep`, `awk` and `dd`, a little at a time, and sends nothing anywhere. The first read of a month of transcripts can take several minutes; later ones only read what was added.
- **Claude Desktop beside Herdr.** Desktop sessions that ask you something or are ready for review get an **In Desktop** section in the Inbox, and the Agents list gets a **Desktop** group with the ones working too. **Open in Desktop** takes you to the session; ✓ marks it addressed like a PR.
- **Alerts outside Herdr.** With Herdr behind another app, its alerts also reach macOS's Notification Center, including an agent that starts asking or finishes. With `terminal-notifier` installed, a click brings Herdr forward on that agent, and its banner goes away once it's answered.
- **Land a PR.** A PR ready to merge gets **Land**: a second click merges it, with the repo's merge method and only at the commit the card showed, follows the workflows the merge starts, and then removes its worktree and closes its resting agents. It removes nothing unless the worktree's HEAD is the merged commit and nothing is uncommitted. A workflow that fails after the merge keeps everything and says which one. A PR still waiting on checks or reviews gets **Land when ready**, through auto-merge.
- **More from a PR card.** **Update branch** for a PR behind its base, **Retry CI** for failed jobs too, your drafts under "▸ N drafts" with **Ready for review**, and "merge conflict" or "behind its base" as reasons.
- **Review only what changed.** The review pane gets **Mark seen**, and sending comments marks it too. **Since I looked** then shows only what changed after that, new files included. Each file has a **Viewed** box that clears itself when the file changes.
- **Settle an agent.** ✓ beside an agent in the list moves it under a folded **Settled** group until it works or asks again. It's the same mark as the Inbox's ✓.
- **Each agent's context.** An agent's row shows its model and context, and while it rests how long its prompt cache lasts, in `ansi3` under 10 minutes: past that, the next message writes the whole context again.
- **A summary on top of the Inbox.** What needs you, reviews, your PRs, PRs ready to merge and today's tokens, in one row.

## 0.5.24 · 2026-11-04

- **A cancelled check isn't a failure.** GitHub reports a PR with a cancelled check as failed. Relevo now shows **CI cancelled** with `⊘`, with no red dot, failure alert or **fix** button, and offers **Retry CI**, which runs the cancelled jobs again. Any real failure on the same PR stays red.
- **Codex's account chip.** A Codex agent labelled `agent.account=codex` shows its chip in the Agents list, never as borrowed from the repo's account.
- **One age per worktree.** A worktree in use shows `used 22m ago` under its name, without repeating the age beside it.

## 0.5.23 · 2026-11-04

- **Agent time today is by project.** Each row is a project and its time. Time with a ticket adds to its project instead of having its own row, and overlaps count once. **Week** keeps its table per ticket, for filling a time tracker.

## 0.5.22 · 2026-11-04

- **Agent time goes to the project.** Time in a worktree or a subfolder now counts for its repo, not for the folder's name, and overlapping agents in one project count once. Time with a ticket keeps its ticket row, with the repo beside it. Stretches already in the ledger keep the name they were saved with.
- **A record of removed worktrees.** **Remove**, **Remove N** and **Delete** add a line to `deletions.log` in the backups folder: when, what the row said, the repo, path, branch and commit. The commit can bring a deleted branch back until git cleans it up.

## 0.5.21 · 2026-11-04

- **A lighter agents list.** It reads Herdr's panes once each time it draws, instead of several times per agent. Those repeated reads are what Herdr 0.1.13 fixed in its own list, where a busy setup could end in "This view could not be re-rendered".
- **Find in a terminal.** Herdr 0.1.13 adds it, but if you merged Relevo's keys into your `keys.json`, it won't turn on by itself: add `"cmd-f": "terminal.search"` to the `terminal` section.

## 0.5.20 · 2026-11-04

- **An agent's PR in its row.** The Agents list shows `#24 ✓ +12 −3` under an agent working on an open PR: its number, CI and size. A click opens the PR. It finds the PR by the agent's commit or branch, so a review worktree with another name counts too.
- **Review a whole branch.** The review pane gets **All changes** beside **Uncommitted**: everything since the branch left its base, without needing a PR.
- **Calmer cards.** An Inbox card keeps its main actions in sight and folds the rest behind `⋯`. The red border now only means an agent is waiting on you; a PR with failing CI keeps its badge and red dot.
- **Easier to read.** Relevo uses two text sizes, 11 and 13, instead of nine, and hierarchy comes from weight and color.

## 0.5.19 · 2026-11-04

- **See which folder an agent belongs to.** Each row in the Agents list gets a small folder icon in the color of its sidebar folder, with the name on hover. If an agent runs somewhere its space's name doesn't say, like a worktree, a second line shows the path, and hovering the row shows it whole.
- **A merged PR doesn't mean you're done there.** A merged worktree used in the last day says `used 22m ago` instead of offering **Remove**, also in **Remove N**. It's checked again when you click.
- **No more long waits on Checking.** Opening "worktrees without a space" while another read was running could leave its rows on Checking for up to 10 minutes. It now reads them right after.

## 0.5.18 · 2026-11-04

- **Read why, whole.** A worktree's reason or error now has its own line under the row, instead of being cut off beside the buttons.
- **See your backups.** The worktrees section shows how much `~/relevo-backups` takes, with **Open**. Nothing is ever deleted from it for you.
- **Fewer wrong repos.** Looking up merged PRs now only trusts a remote whose host is exactly github.com, as pushing a backup already did.

## 0.5.17 · 2026-11-03

- **Do something about a worktree with work.** Its row in "worktrees without a space" gets a `⋯` menu. **Save patch** and **Save commits** keep your changes and commits outside the repo, in `~/relevo-backups`, and only say saved once they're verified. **Push backup** sends commits to a `backup/` branch and warns you when that publishes them. **Delete** removes the worktree and everything in it, saying first what you'd lose. Anything used in the last 7 days, open or locked can't be deleted.
- **Pick the backups folder** in Settings. Existing `config.js` files use `relevo-backups`.

## 0.5.16 · 2026-11-03

- **Know which worktrees can go.** "Worktrees without a space" now sorts them by what removing one would lose: nothing, commits already on GitHub, or your work. Each row says why and how big it is, and only the first two groups offer **Remove**. Ones used in the last 7 days fold under **Recent**.

## 0.5.15 · 2026-11-03

- **Why it's waiting, at a glance.** A blocked agent in the Agents list gets a second line with its reason, like `Run: rm -rf dist · +2 lines`, `Edit: notes.txt` or `Plan to approve`. "While you were away" says the same. You still approve on its card in the Inbox, where the whole command shows.

## 0.5.14 · 2026-11-03

- **See what you're approving.** A permission's card in the Inbox now shows the command, diff or plan, with why the agent wants it. Before, a Claude card only asked "Do you want to proceed?", and a Codex card lost the command's first line. Long lines wrap, and past 8 lines a click shows the rest. If the card can't read all of what's being asked, it offers no answer and sends you to the agent.
- **No more status line as the question.** When an agent waits without choices, its card shows what the agent said last, not the footer under its input box.

## 0.5.13 · 2026-11-03

- **Start where there's room.** `⌥⌘N` starts a new agent on the Claude account with the most quota left, whichever of its 5h and 7d windows is fuller, and a toast says which one it picked.

## 0.5.12 · 2026-11-03

- **While you were away.** Back after ten minutes or more, a card at the top of the Inbox says which agents finished and what they said last, which ones wait for you, what changed on your PRs and how much quota went.
- **Pick up an old session.** `⌥⌘E` lists this repo's past sessions with their title, branch and PR. Type to filter, Enter resumes it with its account, Tab shows every repo.

## 0.5.11 · 2026-11-03

- **Quick replies.** `⌥⌘S`, the ↩ beside an agent, or **Reply** on an Inbox card sends a message or one of your saved replies, like "commit and push". Pick one with ↑/↓ and Enter or its number. Edit them in Settings. Older `config.js` files get three defaults.
- **Your replies, in your order.** The ones you send most come first, and phrases you keep typing to agents in the same context fill the list up to five.
- **Ready to merge.** Your green PRs with nothing to fix fold under one line in the Inbox, so they don't vanish while they wait for you.
- **Merged PRs say so.** A toast tells you when your PR merges. When its worktree is still here, a click opens the Inbox on that row, ready to **Remove**.

## 0.5.10 · 2026-11-02

- **Hand off from where you look.** Click an agent's account chip, or **Continue with…** on a waiting card, to move it to another account.
- **One agent at a time.** A working agent stops first, and nothing starts if it won't. The next agent gets its last turn, and two never edit the same tree.
- **Close when it's safe.** After a handoff, a toast offers to close the previous agent, unless it's in use or its helpers still run.
- **Full accounts can't be picked**, and the next agent only hears about quota if that's why it took over.

## 0.5.9 · 2026-11-02

Needs Herdr 0.1.12 for pins to work.

- **Pins follow you.** Pinned agents now show across Herdr windows and the phone app. Pins you already have move over the next time their agent is listed.
- **Unnamed tabs say what's happening.** The agents list shows what the agent is doing instead of a tab number.
- **Files keeps up.** Files inside a new folder get their mark, and a symlink to a folder opens like a folder.
- **No empty strip.** The space under the agents list in a wide sidebar is gone.

## 0.5.8 · 2026-11-02

- **Quota windows stand alone.** A source missing a window, or whose window ended, no longer hides the one another source has. If your statusline writes the snapshots, write only when the values change: an idle session rewriting old values with a fresh date makes the bars jump.
- **Swift worktrees can go.** Remove refused any worktree with SwiftPM's `.build/checkouts`, since it holds clones. Folders a tool manages no longer count as a repo or as work to keep. A repo elsewhere still stops it, and so does a search that can't finish.

## 0.5.7 · 2026-11-02

- **One answer at a time.** A second click on a card could land its Enter in the next dialog. A send now holds that agent's turn until its dialog has gone, and needs the agent to still be waiting. Clicks on a multiple choice's boxes wait their turn.
- **Only menus it can read.** A numbered list with no cursor is no longer offered as choices. Menus it can't read show no choices and no Reply, so you answer them in the terminal.
- **A rule can't hide a command.** What's above a dialog's edge now counts when comparing it, apart from timers and status lines.
- **Blocked PR agents show up.** An agent waiting in a PR's tab now gets a card and counts in the Inbox.
- **Remove checks again.** Removing a worktree looks again on each click, before any space closes. It stops for uncommitted or hidden files, skipped edits, a repo inside an ignored folder, submodules, a lock, a terminal elsewhere or a working agent.
- **Ignored work is named.** Remove says which ignored files go with the worktree, such as `.env` or `build`, and Remove all leaves those worktrees out. Folders an install brings back, like `node_modules`, don't count.
- **Unsaved edits stay.** Saves, reloads and outside changes that overlap no longer lose edits or drop a request. Another Files tree can't close an editor with unsaved edits, and a deleted file offers Keep mine without Reload.
- **Spinner stops.** A failed first PR scan shows "PRs unavailable" instead of animating forever. Healthy refreshes stay still.
- **Lighter review.** Diffs with no range comments skip that work on each render.
- **Hook can't block an agent.** If the mod moves, the hook now exits cleanly. If you installed it, run `--install` again: `--check` shows `outdated`.

## 0.5.6 · 2026-11-02

- **Long and framed dialogs are compared whole.** An indented frame could drop the choices from the comparison, and a rule inside a command or a very long command could hide the lines above it. The check now compares everything up to the dialog's real top edge, and the choices one by one.
- **No screen, no answer.** If the agent's screen can't be read, or it shows a menu that can't be parsed, a reply sends nothing instead of treating it as no menu.

## 0.5.5 · 2026-11-02

- **The check covers the whole dialog.** 0.5.4 compared only the question and choices, so two permissions with the same words and different commands looked alike. It now compares the dialog from its top edge to its last choice, including the command, diff and descriptions.
- **Reply stops if a menu appears.** On a card without choices, a typed reply isn't sent once a menu has appeared, since its Enter would pick an option.
- **The keyboard answers what's drawn.** A choice made by key now checks against the card on screen, like a click.

## 0.5.4 · 2026-11-02

- **Answers only reach the question you saw.** Before sending a choice, Submit or a typed answer, the Inbox reads the agent's screen again. If the question or its choices changed, it sends nothing, says so and shows the new question.
- **A returning agent shows its current question.** Fixes a bug from 0.5.3: an agent that left the list and came back waiting could show its old question, and a click then answered the new one.

## 0.5.3 · 2026-11-02

- **Walk your agents.** `⌘]` and `⌘[` move to the next or previous agent, in the Agents list's order.
- **Keys only where they belong.** Relevo's keys move to a `layout:relevo` section, so they act only while Relevo shows. If yours are under `global`, they keep working until you move them.
- **Cards keep their age.** Reloading the mod no longer resets a card's age or its place in the list.
- **A picture in Settings.** The layout now shows a preview instead of an empty frame.
- **How to update.** The README has an Update section whose commands keep your accounts in `config.js`.

## 0.5.2 · 2026-11-02

- **Mark local work addressed.** ✓ on an uncommitted-work card hides it until its agent works again; addressed ones fold under one line with Undo. A waiting agent always stays in the list.
- **The Inbox follows events.** Local cards update about 2 s after a commit, checkout or stash, and when a shell command ends. The slow fallback scans only run while the window is in front.
- **Git reads leave `.git` alone.** Repeated status and diff reads no longer refresh the index or take a lock.
- **Tests that draw the mods.** The Inbox and every Relevo role now render against a fake Herdr in CI.

## 0.5.1 · 2026-11-01

- **The hook ships with Relevo.** `mods/relevo/hooks/relevo-labels.py` sets the account, ticket, session file and background labels, with `--check`, `--install` and `--uninstall`. Tell your agent to follow `hooks/HOOK.md`.

## 0.5.0 · 2026-11-01

- **Mark a PR addressed.** ✓ on a PR card hides it until the PR has new activity (a comment, review or push); addressed ones fold under one line with Undo.
- **More from a PR's ▾.** Pick any account, run the recommended skill or the two you use most, or open a new session on the PR in its own worktree with the PR checked out. Someone else's fork doesn't get a session, since an agent there could run its code.
- **Review shows the PR's exact code.** Without a checkout it reviews the head GitHub publishes for the PR, so a stale local branch or a fork's branch named like one of yours can't show the wrong code.
- **Background work shows on agents.** An agent with background shells or wakeups shows ⧗ and the count beside its account chip.
- **Merged worktrees ignore forks.** A merged fork PR whose branch is named like one of yours no longer marks your worktree as merged.

## 0.4.1 · 2026-11-01

- **Handoffs keep the conversation.** Between Claude accounts the next one resumes the same session (`--resume --fork-session` from a copy of its file), so it doesn't start cold and re-read the repo. Handoffs to and from Codex start from the note, and Codex's own quota alert offers one too. The old agent is interrupted once the new one starts.
- **Safer handoff copies.** The session label is trusted only as a UUID file in the source account's own projects folder, and the copy never follows a symlink; anything else falls back to the note.

## 0.4.0 · 2026-11-01

- **Checkout selector.** The panel bar's worktree chips become one selector: every checkout of the repo with its uncommitted files, ahead/behind and last use, newest first.
- **Files with actions.** Right-click a file or folder: New file, New folder, Rename, Move to Trash, Reveal in Finder, Copy path and Copy relative path.
- **Edit files.** The Files preview and the file view have an Edit button; ⌘S saves, a dot marks unsaved changes, and a change on disk while you edit asks Reload or Keep mine.
- **Screenshots** of each feature in the README.

## 0.3.0 · 2026-11-01

- **Remove all merged worktrees.** One Confirm removes every merged worktree that is clean, unlocked and has no space.
- **Notes with your answer.** Write a note on a waiting agent's card; it reaches the agent right after you answer.
- **See the preview.** A question's preview shows on its card, so you can choose without opening the agent.
- **What the agent said last.** Uncommitted-work cards quote the agent's last message, so you know whether to review or reply.

## 0.2.0 · 2026-11-01

- **Answer agents from the Inbox.** A waiting agent's question shows with its choices: single, multiple (with Submit) and free text, and a summary of your answers before you send them. Works with Claude Code and Codex (Codex asks in Plan mode).
- **Review a whole PR.** Your PR cards open the PR against its base, even when the branch isn't checked out; comments go to its agent or a new one.
- **Range and file comments** in the review pane, kept until you send them.
- **PR alerts** when CI fails or passes, new review threads arrive, or a PR is approved or gets changes requested.
- **When a quota runs out.** Quota tooltips show when a window hits 100% at the current pace; the handoff offer comes at 95%.
- **Settings.** Configure accounts, contexts, fallback, folders and skills from a dialog instead of editing config.js.
- **The keyboard keeps the selection in view** in a long Inbox.
- CI runs the tests and an undefined-name lint on every push.

## 0.1.0 · 2026-11-01

- First release: per-account quotas, the Inbox of waiting agents, uncommitted work, pull requests (with CI and unresolved-thread badges) and merged worktrees, keyboard navigation, a line-by-line review pane, handoffs between accounts, and agent time per ticket with a weekly view.
