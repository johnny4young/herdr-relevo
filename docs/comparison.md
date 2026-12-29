# Comparing Relevo with other agent managers

Last reviewed: 2026-12-28

Agent managers change weekly. Every competitor claim below was checked against public documentation on the review date; if this page has not been re-verified in a few months, refresh it or remove the table.

| Dimension | Relevo | Claude Code (`claude agents`) | Conductor (Meta) | Paradev *(formerly Superset)* | Vibe Kanban | Claude Squad |
| --- | --- | --- | --- | --- | --- | --- |
| **Local or cloud** | Local-first on macOS (Herdr Desktop 0.1.19+ mods; git panels require `sandbox-exec`), plus remote SSH spaces via [Herdr][herdr] | Local CLI background sessions (`claude --bg` / `--background`, `claude attach`, `claude agents`) plus cloud sessions (`--cloud`) ([CLI reference][cc-cli]) | Local macOS app + Conductor Cloud Firecracker microVMs ([Home][cond-home], [Cloud FAQ][cond-cloud]). Meta acquired Conductor in Nov 2026, reversed its initial cloud shutdown notice (`0.94.2`), and actively ships releases (`0.106.0`–`0.107.2`) ([Changelog][cond-log]) | Local desktop app (macOS, experimental Linux), CLI, remote hosts, and Cloud workspaces on paid plans (`#11282`) ([Repo][para-repo], [Changelog][para-log]) | Local web app (`npx vibe-kanban`) with workspaces for 10+ agents. After Bloop's April 2026 shutdown, remote services, including kanban issues and projects, were removed; local workspaces continue as community-maintained open source ([Repo][vk-repo], [Shutdown post][vk-shut]) | Local terminal TUI (`cs`) built on `tmux` + git worktrees for Claude Code, Codex, Gemini CLI, OpenCode, Aider, and Amp ([Repo][cs-repo]) |
| **Several accounts** | Multi-account Claude 5h/7d quota tracking, routing (`QUOTA_STRATEGY`), pause, and session handoff; single Codex & Antigravity usage tracking ([README](../README.md)) | Single signed-in account per CLI config dir; multi-account quota routing not found in its documentation ([CLI reference][cc-cli]) | Multi-agent (Claude Code, Codex, Cursor, OpenCode, Muse Code, Antigravity) ([Docs][cond-docs]); multi-account quota routing not found in its documentation | Multi-account Claude & Codex logins, account reordering with agent restart on switch (`#11256`/`#11279`), and sidebar quota rings ([Changelog][para-log]) | Not found in its documentation | Not found in its documentation |
| **Review by another provider** | Isolated cross-provider **Second opinion** (Claude ↔ Codex) and multi-provider **Deep review** ([Runs](../README.md#runs-hand-a-task-to-two-agents)) | Claude-only Code Review / PR Steward on Team & Enterprise ([Claude Ship][cc-ship]); cross-provider review not found in its documentation | Diff viewer and meta-agent **Conductors** coordinating worker workspaces ([Changelog][cond-log]); isolated cross-provider reviewer not found in its documentation | Built-in diff viewer ([Docs][para-docs]); isolated cross-provider reviewer not found in its documentation | Diff comments and built-in app preview ([Repo][vk-repo]); isolated cross-provider reviewer not found in its documentation | Preview and diff tabs, and pushes the branch to GitHub ([Repo][cs-repo]); isolated cross-provider reviewer not found in its documentation |
| **Tests before review** | Repo tests run automatically before review (before the reviewer opens in Runs, and before sending the diff in Second opinion) ([Runs](../README.md#runs-hand-a-task-to-two-agents)) | Configurable via [hooks][cc-hooks]; built-in pre-review test gate before a second provider not found in its documentation | Actions run tests per workspace ([Testing][cond-test]) and the [Checks tab][cond-checks] gathers CI status, comments and todos before merge; automated pre-review test gate before a second provider not found in its documentation | Not found in its documentation | Not found in its documentation | Not found in its documentation |
| **Adopting existing worktrees** | **Maintenance → Adopt as run** hands off an external linked worktree without moving or deleting it ([Guide](../README.md#bringing-existing-work-into-relevo)) | Creates its own worktrees (`--worktree`, `.worktreeinclude`) ([Worktrees][cc-wt]); adopting arbitrary external worktrees into a two-agent review loop not found in its documentation | Per-workspace [git worktrees][cond-wt] and onboarding import of recent Claude Code/Codex sessions (`0.107.2`) ([Changelog][cond-log]); adopting arbitrary external worktrees not found in its documentation | Imports existing worktrees, keeping their paths, branches and uncommitted changes ([Workspaces][para-ws]); handing one to a two-agent review loop not found in its documentation | Per-workspace git worktrees ([Repo][vk-repo]); adopting arbitrary external worktrees not found in its documentation | Creates per-session git worktrees ([Repo][cs-repo]); adopting arbitrary external worktrees not found in its documentation |
| **Stacked PRs** | **Restack** rebases PRs whose base merged; **Land N in order** merges ready PRs sequentially ([Land](../README.md#land-a-pr-and-review-only-what-changed)) | Not found in its documentation | GitHub stacked PRs with merge readiness ([Stacks][cond-stacks]); **Ship it** opens, fixes and merges a PR ([Changelog][cond-log]) | Shows PR stacks, with **Merge stack** and merge queue support ([Pull requests][para-pr]) | Not found in its documentation | Not found in its documentation |
| **Answering from a phone** | [Herdr mobile app][herdr] for live terminals, plus opt-in local/Tailscale [Glance SSE feed](glance.md) for queue/approvals | [Remote Control][cc-remote] (`/remote-control`) and [Claude mobile app][cc-mobile] (requires paid claude.ai plan; API-key-only unsupported) | Remote control from a paired iOS app, out of Experimental since `0.106.0` ([Changelog][cond-log]) | Native iOS and Android companion apps on Pro+ plans ([Pricing][para-price]) | Not found in its documentation after remote-service shutdown ([Shutdown post][vk-shut]) | Not found in its documentation |
| **Git/reviewer sandbox & ticket ledger** | Panel/run git in `sandbox-exec`; Codex reviewers verified untrusted via `codex app-server`; per-ticket agent time ledger (`ledger.jsonl`) ([Details](../README.md#what-it-reads-and-runs)) | Opt-in [Bash sandboxing][cc-sandbox]; per-ticket time ledger and cross-provider untrusted reviewer verification not found in its documentation | Cloud Firecracker microVMs ([Home][cond-home], [Cloud FAQ][cond-cloud]); local git `sandbox-exec` wrapper and per-ticket time ledger not found in its documentation | Not found in its documentation | Not found in its documentation | Not found in its documentation |
| **Price & license** | Free, Apache 2.0 (BYO subscriptions/CLIs) ([LICENSE](../LICENSE)) | Free CLI (proprietary; BYO Claude plan or API) ([CLI reference][cc-cli]) | Local app free (proprietary; BYO subscriptions/API keys, Muse Ember 1.1 free locally); Conductor Cloud on paid Pro/Teams/Enterprise plans ([FAQ][cond-faq], [Changelog][cond-log], [Cloud FAQ][cond-cloud]) | Free local tier (MIT, BYO subscriptions/keys); Pro \$20/mo (\$16/mo annual, 40 cloud hrs + mobile), Team \$60/mo (\$54/mo annual), Ultra \$200/mo, Enterprise custom ([Repo][para-repo], [Pricing][para-price]) | Free, Apache 2.0 (BYO agents) ([Repo][vk-repo]) | Free, AGPL-3.0 (BYO agents) ([Repo][cs-repo]) |

[herdr]: https://herdr.dev/
[cc-cli]: https://code.claude.com/docs/en/cli-reference
[cc-wt]: https://code.claude.com/docs/en/worktrees
[cc-remote]: https://code.claude.com/docs/en/remote-control
[cc-mobile]: https://code.claude.com/docs/en/mobile
[cc-ship]: https://code.claude.com/docs/en/claude-ship
[cc-hooks]: https://code.claude.com/docs/en/hooks
[cc-sandbox]: https://code.claude.com/docs/en/sandboxing
[cond-home]: https://www.conductor.build/
[cond-log]: https://www.conductor.build/changelog
[cond-docs]: https://www.conductor.build/docs
[cond-wt]: https://www.conductor.build/docs/concepts/git-worktrees
[cond-checks]: https://www.conductor.build/docs/reference/checks
[cond-cloud]: https://www.conductor.build/docs/cloud/faq
[cond-faq]: https://www.conductor.build/docs/faq
[cond-test]: https://www.conductor.build/docs/concepts/testing
[cond-stacks]: https://www.conductor.build/changelog/0.80.0-stacks
[para-repo]: https://github.com/ParadevAI/Paradev
[para-log]: https://paradev.com/changelog
[para-price]: https://paradev.com/pricing
[para-docs]: https://docs.paradev.com/
[para-ws]: https://docs.paradev.com/workspaces
[para-pr]: https://docs.paradev.com/pull-requests
[vk-repo]: https://github.com/BloopAI/vibe-kanban
[vk-shut]: https://www.vibekanban.com/blog/shutdown
[cs-repo]: https://github.com/smtg-ai/claude-squad

## When another tool is the better choice

- **Claude Code (`claude agents`)** if you only use one Claude account, want zero extra manager to install, and prefer native `--cloud` sessions or `/remote-control` in the Claude mobile app.
- **Conductor** if you want managed Cloud Firecracker microVMs, paired iOS Remote Control, on-device Voice mode (`Option+V` on Apple Silicon macOS 26+), or meta-agent Conductors coordinating worker workspaces without adopting Herdr.
- **Paradev** if you want an MIT-licensed standalone app with Linux support, hosted cloud workspaces, native iOS and Android companion apps, or built-in multi-account Claude and Codex switching without Herdr.
- **Vibe Kanban** if you want browser-based workspaces across 10+ agent CLIs with a built-in app preview, and you are comfortable with the community-maintained local edition.
- **Claude Squad** if you live in `tmux`, want a lightweight terminal TUI with no desktop GUI, and only need per-session worktrees plus preview and diff tabs.

## Coming from another tool

| In another tool | In Relevo |
| --- | --- |
| Workspace (Conductor, Paradev, Vibe Kanban) | A **Run** with a linked git worktree |
| Archiving a workspace | **Maintenance** (cleanup, backup push, safe removal) |
| Diff & checks tab | The **Review** pane and **Runs** check summary |
| Conductor **Ship it** | **Land** and **Land N in order** |
| `claude agents` list | **Reviews** (waiting agents + PRs) and **Agents** panels |

### Adopting an existing worktree

If you already started a branch in a linked git worktree created manually or by another manager, you do not have to recreate the checkout or copy uncommitted files (see [Bringing existing work into Relevo](../README.md#bringing-existing-work-into-relevo) for the full list of safety checks):

1. Open **Maintenance** and select the linked worktree.
2. Click **Adopt as run**, enter your prompt, and click **Start run** (or **Choose agents →** to adjust accounts or tests).
3. Relevo snapshots your uncommitted work at `refs/relevo/attempts/<task id>/0` before the writer starts, and the run never moves or deletes an adopted worktree or its branch. Once it ends, **Maintenance** and **Land** treat the worktree like any other.

### Continuing from `claude agents` or Claude Desktop

- **`claude --bg` / `/background` sessions:** Relevo surfaces background jobs that wait for you in **Reviews** and **Agents**; click **Open here** to attach in a repo tab via `claude attach`.
- **Claude Desktop sessions:** **Pull here**, **Reply**, and **Fork…** continue a Desktop session in Herdr using `--resume --fork-session`, so it works on a copy and leaves Desktop's original session untouched.
