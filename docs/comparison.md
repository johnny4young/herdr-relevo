# Comparing Relevo with other agent managers

Last reviewed: 2027-01-02

Agent managers change weekly. Every competitor claim below was checked against public documentation on the review date; if this page has not been re-verified in a few months, refresh it or remove the table.

| Dimension | Relevo | Claude Code (`claude agents`) | Conductor (Meta) | Paradev *(formerly Superset)* | T3 Code | Vibe Kanban | Claude Squad | AWS CAO |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Local or cloud** | Local-first on macOS (Herdr Desktop 0.1.19+ mods; git panels require `sandbox-exec`), no telemetry or hosted router, `brew upgrade` auto-reload & SHA-256 verified [`relevo update`](../README.md#update), plus remote SSH spaces via [Herdr][herdr] | Local CLI background sessions (`claude --bg` / `--background`, `claude attach`, `claude agents`) plus cloud sessions (`--cloud`) ([CLI reference][cc-cli]) | Local macOS app + Conductor Cloud Firecracker microVMs ([Home][cond-home], [Cloud FAQ][cond-cloud]). Meta acquired Conductor in Nov 2026, reversed its initial cloud shutdown notice (`0.94.2`), and actively ships releases (`0.106.0`–`0.107.2`) ([Changelog][cond-log]) | Local desktop app (macOS, experimental Linux), CLI, remote hosts, and Cloud workspaces on paid plans (`#11282`); Managed accounts use Paradev's router with a documented no-prompt-storage policy (`desktop-v2.1.0`), `desktop-v2.2.0` stops sending exceptions to PostHog (`#11437`) and keeps on-screen text readable in session recordings, masking or blocking only marked content (`#11438`), while `cli-v2.2.0` still warns older standalone updaters can delete personal files ([Repo][para-repo], [Changelog][para-log], [Desktop v2.1.0][para-v2.1.0], [Desktop v2.2.0][para-v2.2.0], [CLI v2.2.0][para-cli-v2.2.0]) | Local host server (macOS, Windows/WSL, Linux, with Windows/Linux system tray beta in `v0.1.18`) paired with desktop, web (`app.t3.codes`), iOS/Android, SSH, and T3 Connect cloud relay; code and prompts go directly to providers ([Home][t3-home], [v0.1.18][t3-v0.1.18], [Remote access][t3-remote]) | Local web app (`npx vibe-kanban`) with workspaces for 10+ agents. After Bloop's April 2026 shutdown, remote services, including kanban issues and projects, were removed; local workspaces continue as community-maintained open source ([Repo][vk-repo], [Shutdown post][vk-shut]) | Local terminal TUI (`cs`) built on `tmux` + git worktrees for Claude Code, Codex, Gemini CLI, OpenCode, Aider, and Amp ([Repo][cs-repo]) | Local Python 3.11+ / `uv` `cao-server` on `tmux` (default), experimental `herdr` TUI, or experimental `herdr-app` (`hc`) backends, with built-in Web UI (`localhost:9889`), SSH port forwarding, and devcontainer support ([Repo][cao-repo], [Herdr][cao-herdr], [Herdr app][cao-herdr-app], [Web UI][cao-web-ui]) |
| **Several accounts** | Multi-account Claude 5h/7d quota tracking, routing (`QUOTA_STRATEGY`), pause, and session handoff; multi-account Codex (`CODEX_ACCOUNTS` / `CONTEXTS[].codexAccount`, isolated `CODEX_HOME`, independent `codex app-server` quota reads, pause, per-context isolation without cross-account quota pooling, and note handoff); single Antigravity usage tracking ([README](../README.md)) | Single signed-in account per CLI config dir; multi-account quota routing not found in its documentation ([CLI reference][cc-cli]) | Multi-agent (Claude Code, Codex, Cursor, OpenCode, Muse Code, Antigravity) ([Docs][cond-docs]); multi-account quota routing not found in its documentation | Multi-account Claude & Codex logins, account reordering with agent restart on switch (`#11256`/`#11279`), sidebar quota rings, and per-automation model selection (`#11549`/`#11551`) ([Changelog][para-log], [Desktop v2.1.0][para-v2.1.0]) | Work/personal `CLAUDE_CONFIG_DIR` and Codex logins plus pooled `Usage → Limits` across hosts, CLIProxyAPI hubs, and HTTP sources; intentionally omits automatic multi-account switching ([Usage][t3-usage], [FAQ][t3-faq]) | Not found in its documentation | Not found in its documentation | 14+ CLIs (Kiro CLI, Claude Code, Codex CLI, Antigravity CLI, OpenCode, Cursor CLI, etc.) using native auth and custom `$CODEX_HOME` profiles ([Repo][cao-repo], [Codex CLI][cao-codex]); multi-account quota tracking, routing, and session handoff not found in its documentation |
| **Review by another provider** | Isolated cross-provider **Second opinion** (Claude ↔ Codex) and multi-provider **Deep review** ([Runs](../README.md#runs-hand-a-task-to-two-agents)) | Claude-only Code Review / PR Steward on Team & Enterprise ([Claude Ship][cc-ship]); cross-provider review not found in its documentation | Diff viewer and meta-agent **Conductors** coordinating worker workspaces ([Changelog][cond-log]); isolated cross-provider reviewer not found in its documentation | Built-in diff viewer ([Docs][para-docs]); isolated cross-provider reviewer not found in its documentation | Mid-thread provider/model switching, `delegate_task` to another provider/model, inline diff/file review comments, and beta PR **Review guides** via Claude or Codex in a temporary read-only checkout ([Repo][t3-repo], [Diffs][t3-diffs], [Source control][t3-source], [Subagents][t3-subagents]); automatic writer → tests → cross-provider review gate not found in its documentation | Diff comments and built-in app preview ([Repo][vk-repo]); isolated cross-provider reviewer not found in its documentation | Preview and diff tabs, and pushes the branch to GitHub ([Repo][cs-repo]); isolated cross-provider reviewer not found in its documentation | Supervisor-worker delegation (`handoff`, `assign`, `send_message`) across provider profiles and `supervisor`/`developer`/`reviewer` roles plus a GitHub Actions PR review design ([Repo][cao-repo], [Tool restrictions][cao-tools], [PR review design][cao-pr-review]); built-in local writer → tests → isolated cross-provider reviewer loop not found in its documentation |
| **Tests before review** | Repo tests run automatically before review (before the reviewer opens in Runs, and before sending the diff in Second opinion) ([Runs](../README.md#runs-hand-a-task-to-two-agents)) | Configurable via [hooks][cc-hooks]; built-in pre-review test gate before a second provider not found in its documentation | Actions run tests per workspace ([Testing][cond-test]) and the [Checks tab][cond-checks] gathers CI status, comments and todos before merge; automated pre-review test gate before a second provider not found in its documentation | Not found in its documentation | Repo `t3.json` setup/dev/test/settle scripts and durable TypeScript **Workflows** (Labs) ([Workflows][t3-workflows], [Project config][t3-json]); automatic pre-review test gate before a second provider not found in its documentation | Not found in its documentation | Not found in its documentation | Python and YAML Workflows (`cao workflow`) with durable journals, concurrent fan-out, and plan approval ([Workflows][cao-workflows]); automatic pre-review test gate before a second provider not found in its documentation |
| **Adopting existing worktrees** | **Maintenance → Adopt as run** hands off an external linked worktree without moving or deleting it ([Guide](../README.md#bringing-existing-work-into-relevo)) | Creates its own worktrees (`--worktree`, `.worktreeinclude`) ([Worktrees][cc-wt]); adopting arbitrary external worktrees into a two-agent review loop not found in its documentation | Per-workspace [git worktrees][cond-wt] and onboarding import of recent Claude Code/Codex sessions (`0.107.2`) ([Changelog][cond-log]); adopting arbitrary external worktrees not found in its documentation | Imports existing worktrees, keeping their paths, branches and uncommitted changes ([Workspaces][para-ws]); handing one to a two-agent review loop not found in its documentation | Creates per-thread worktrees (with `t3.json` custom layouts) and imports recent Claude/Codex/Pi conversations; **New thread in this worktree** reuses an existing worktree without a two-agent review loop ([Threads][t3-threads], [Project config][t3-json], [Import][t3-welcome]) | Per-workspace git worktrees ([Repo][vk-repo]); adopting arbitrary external worktrees not found in its documentation | Creates per-session git worktrees ([Repo][cs-repo]); adopting arbitrary external worktrees not found in its documentation | Opt-in `use_worktree=true` creates a per-terminal worktree (discarding uncommitted changes on deletion) and explicit `working_directory` ([API][cao-api], [Working directory][cao-workdir]); adopting arbitrary external worktrees into a two-agent review loop not found in its documentation |
| **Stacked PRs** | **Restack** rebases PRs whose base merged; **Land N in order** merges ready PRs sequentially ([Land](../README.md#land-a-pr-and-review-only-what-changed)) | Not found in its documentation | GitHub stacked PRs with merge readiness ([Stacks][cond-stacks]); **Ship it** opens, fixes and merges a PR ([Changelog][cond-log]) | Shows PR stacks, with **Merge stack** and merge queue support ([Pull requests][para-pr]) | GitHub stacks with **Merge stack** (respecting branch rules and merge queues) and **Rebase stack** on remote branches ([Source control][t3-source]) | Not found in its documentation | Not found in its documentation | Not found in its documentation |
| **Answering from a phone** | [Herdr mobile app][herdr] for live terminals, plus opt-in local/Tailscale [Glance SSE feed](glance.md) for queue/approvals | [Remote Control][cc-remote] (`/remote-control`) and [Claude mobile app][cc-mobile] (requires paid claude.ai plan; API-key-only unsupported) | Remote control from a paired iOS app, out of Experimental since `0.106.0` ([Changelog][cond-log]) | Native iOS and Android companion apps on Pro+ plans, with mobile chat recovery after agent usage limits (`#11505`) that stays in the existing desktop pane (`#11615`) ([Pricing][para-price], [Desktop v2.2.0][para-v2.2.0], [CLI v2.2.0][para-cli-v2.2.0]) | Native iOS and Android apps over T3 Connect (3 hosts free; 10/100 via T3 Chat), LAN, or Tailscale, and the `app.t3.codes` web app over HTTPS, with offline PR reading and mobile widgets ([Remote access][t3-remote], [FAQ][t3-faq], [Source control][t3-source], [Usage][t3-usage]) | Not found in its documentation after remote-service shutdown ([Shutdown post][vk-shut]) | Not found in its documentation | Built-in browser Web UI, Kiro Crew **CAO Shelf App** with phone relay chat over Kiro Crew's tunnel, and Herdr mobile app viewing `herdr-app` sessions ([Web UI][cao-web-ui], [Kiro Crew][cao-kiro-crew], [Herdr app][cao-herdr-app]) |
| **Git/reviewer sandbox & ticket ledger** | Panel/run git in `sandbox-exec`; Codex reviewers verified untrusted via `codex app-server`; `relevo-secret` keeps secrets in the macOS Keychain (or an `op://` 1Password reference), redacts them from streamed stdout/stderr and refuses reviewer agents; per-ticket agent time ledger (`ledger.jsonl`) ([Details](../README.md#what-it-reads-and-runs)) | Opt-in [Bash sandboxing][cc-sandbox]; per-ticket time ledger and cross-provider untrusted reviewer verification not found in its documentation | Cloud Firecracker microVMs ([Home][cond-home], [Cloud FAQ][cond-cloud]); local git `sandbox-exec` wrapper and per-ticket time ledger not found in its documentation | Not found in its documentation | Permission modes (**Supervised** to **Full access**) and push-hook prompts below Full access ([Permissions][t3-perms]); `/secret` and `op://` 1Password references keep values out of chat history; secrets for shell commands go to a private temp file the agent can read for ~24h ([v0.1.18][t3-v0.1.18], [Secrets][t3-secrets]); local git `sandbox-exec` wrapper and per-ticket `ledger.jsonl` not found in its documentation | Not found in its documentation | Not found in its documentation | Role-based `allowedTools`/`delegateTools` mapped to provider `--disallowedTools` (Claude Code defaults to `--dangerously-skip-permissions`), opt-in Claude Code OTel metadata log (`telemetry/records.jsonl`), and OpenTelemetry tracing ([Claude Code][cao-claude], [Tool restrictions][cao-tools], [Telemetry][cao-telemetry]); local git `sandbox-exec` wrapper, `relevo-secret` streaming redaction, and per-ticket `ledger.jsonl` not found in its documentation |
| **Price & license** | Free, Apache 2.0 (BYO subscriptions/CLIs) ([LICENSE](../LICENSE)) | Free CLI (proprietary; BYO Claude plan or API) ([CLI reference][cc-cli]) | Local app free (proprietary; BYO subscriptions/API keys, Muse Ember 1.1 free locally); Conductor Cloud on paid Pro/Teams/Enterprise plans ([FAQ][cond-faq], [Changelog][cond-log], [Cloud FAQ][cond-cloud]) | Free local tier (MIT, BYO subscriptions/keys); Pro \$20/mo (\$16/mo annual, 40 cloud hrs + mobile), Team \$60/mo (\$54/mo annual), Ultra \$200/mo, Enterprise custom ([Repo][para-repo], [Pricing][para-price]) | Free, MIT source code (trademarks reserved; BYO subscriptions/API keys; T3 Connect free for 3 hosts, 10/100 via paid T3 Chat) ([Repo][t3-repo], [FAQ][t3-faq]) | Free, Apache 2.0 (BYO agents) ([Repo][vk-repo]) | Free, AGPL-3.0 (BYO agents) ([Repo][cs-repo]) | Free, Apache 2.0 (BYO agent CLIs/subscriptions) ([License][cao-license]) |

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
[para-v2.1.0]: https://github.com/ParadevAI/Paradev/releases/tag/desktop-v2.1.0
[para-v2.2.0]: https://github.com/ParadevAI/Paradev/releases/tag/desktop-v2.2.0
[para-cli-v2.2.0]: https://github.com/ParadevAI/Paradev/releases/tag/cli-v2.2.0
[para-price]: https://paradev.com/pricing
[para-docs]: https://docs.paradev.com/
[para-ws]: https://docs.paradev.com/workspaces
[para-pr]: https://docs.paradev.com/pull-requests
[t3-repo]: https://github.com/pingdotgg/t3code
[t3-home]: https://t3.codes
[t3-v0.1.18]: https://github.com/pingdotgg/t3code/releases/tag/v0.1.18
[t3-secrets]: https://github.com/pingdotgg/t3code/blob/main/docs/user/secrets.md
[t3-usage]: https://github.com/pingdotgg/t3code/blob/main/docs/user/usage.md
[t3-diffs]: https://github.com/pingdotgg/t3code/blob/main/docs/user/diffs.md
[t3-source]: https://github.com/pingdotgg/t3code/blob/main/docs/user/source-control.md
[t3-remote]: https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md
[t3-subagents]: https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md
[t3-workflows]: https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md
[t3-json]: https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-json.md
[t3-threads]: https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md
[t3-welcome]: https://github.com/pingdotgg/t3code/blob/main/docs/user/welcome-page.md
[t3-perms]: https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md
[t3-faq]: https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md
[vk-repo]: https://github.com/BloopAI/vibe-kanban
[vk-shut]: https://www.vibekanban.com/blog/shutdown
[cs-repo]: https://github.com/smtg-ai/claude-squad
[cao-repo]: https://github.com/awslabs/cli-agent-orchestrator
[cao-herdr]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/herdr.md
[cao-herdr-app]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/herdr-app.md
[cao-web-ui]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/web-ui.md
[cao-codex]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/codex-cli.md
[cao-tools]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/tool-restrictions.md
[cao-pr-review]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/pr-review-design.md
[cao-workflows]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/workflows.md
[cao-api]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/api.md
[cao-workdir]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/working-directory.md
[cao-kiro-crew]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/kiro-crew.md
[cao-claude]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/claude-code.md
[cao-telemetry]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/docs/telemetry.md
[cao-license]: https://github.com/awslabs/cli-agent-orchestrator/blob/main/LICENSE

## When another tool is the better choice

- **Claude Code (`claude agents`)** if you only use one Claude account, want zero extra manager to install, and prefer native `--cloud` sessions or `/remote-control` in the Claude mobile app.
- **Conductor** if you want managed Cloud Firecracker microVMs, paired iOS Remote Control, on-device Voice mode (`Option+V` on Apple Silicon macOS 26+), or meta-agent Conductors coordinating worker workspaces without adopting Herdr.
- **Paradev** if you want an MIT-licensed standalone app with Linux support, hosted cloud workspaces, native iOS and Android companion apps, or built-in multi-account Claude and Codex switching without Herdr.
- **T3 Code** if you want a cross-platform (macOS, Windows/WSL, Linux) control plane with web and mobile apps over T3 Connect, mid-thread provider switching, durable TypeScript Workflows, or multi-host delegation without Herdr.
- **Vibe Kanban** if you want browser-based workspaces across 10+ agent CLIs with a built-in app preview, and you are comfortable with the community-maintained local edition.
- **Claude Squad** if you live in `tmux`, want a lightweight terminal TUI with no desktop GUI, and only need per-session worktrees plus preview and diff tabs.
- **AWS CAO** if you want a headless Python supervisor-worker orchestrator across 14+ CLIs with durable Python/YAML workflows, role-based tool restrictions, and `tmux`, `herdr`, or Web UI backends — and you can run it alongside Relevo on the `herdr-app` backend.

## Coming from another tool

| In another tool | In Relevo |
| --- | --- |
| Workspace (Conductor, Paradev, Vibe Kanban) or Thread (T3 Code) | A **Run** with a linked git worktree |
| Archiving a workspace | **Maintenance** (cleanup, backup push, safe removal) |
| Diff & checks tab | The **Review** pane and **Runs** check summary |
| Conductor **Ship it** | **Fix with a run** (+ **Accept and push**) followed by **Land** and **Land N in order** (explicit human-confirmed steps) |
| T3 Code `delegate_task` / Workflows | **Runs** (writer → tests → isolated cross-provider reviewer) |
| T3 Code `/secret` | `relevo-secret` (macOS Keychain + `op://` + stdout/stderr redaction) |
| `claude agents` list | **Reviews** (waiting agents + PRs) and **Agents** panels |
| AWS CAO supervisor `handoff` / `assign` / Workflows | **Runs** (writer → tests → isolated cross-provider reviewer); or run CAO alongside Relevo on `herdr-app` |

### Adopting an existing worktree

If you already started a branch in a linked git worktree created manually or by another manager, you do not have to recreate the checkout or copy uncommitted files (see [Bringing existing work into Relevo](../README.md#bringing-existing-work-into-relevo) for the full list of safety checks):

1. Open **Maintenance** and select the linked worktree.
2. Click **Adopt as run**, enter your prompt, and click **Start run** (or **Choose agents →** to adjust accounts or tests).
3. Relevo snapshots your uncommitted work at `refs/relevo/attempts/<task id>/0` before the writer starts, and the run never moves or deletes an adopted worktree or its branch. Once it ends, **Maintenance** and **Land** treat the worktree like any other.

### Continuing from `claude agents` or Claude Desktop

- **`claude --bg` / `/background` sessions:** Relevo surfaces background jobs that wait for you in **Reviews** and **Agents**; click **Open here** to attach in a repo tab via `claude attach`.
- **Claude Desktop sessions:** **Pull here**, **Reply**, and **Fork…** continue a Desktop session in Herdr using `--resume --fork-session`, so it works on a copy and leaves Desktop's original session untouched.

### Running alongside AWS CAO

On CAO's `herdr-app` backend, Relevo reads the `cao.managed` and `cao.waiting` labels CAO puts on its terminals, and never writes them. A supervisor that ended its turn while its workers run stays under **Working** in **Agents** (`waiting on N workers`), with no "finished" alert and no uncommitted-changes card in **Reviews**, and a handoff doesn't close its tab. Its own questions, prompts and errors still reach you, and one that stalls mid-turn still shows `quiet`.
