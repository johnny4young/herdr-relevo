# Set up Relevo's hook (runbook for an agent)

`relevo-labels.sh` is an optional Claude Code hook on `SessionStart`, `Stop`, `SessionEnd`, `PermissionRequest`,
`StopFailure`, `UserPromptSubmit` and `Notification` (matched on
`elicitation_dialog|elicitation_url_dialog|elicitation_response|elicitation_complete|quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled|agent_needs_input|agent_completed`).
It runs no network calls. On every event but `PermissionRequest` it only sets or clears terminal labels; on a permission
request (registered with `"timeout": 600`) it notes what is asked in
`~/.local/state/relevo/asks/<terminal>/` for the Inbox card and, when Reviews is open (or `RELEVO_HOOK_ANSWER=1`),
delegates to `relevo-ask.sh`. `relevo-ask.sh` writes `~/.local/state/relevo/ask-hook/req/<id>.json` with `expiresAt` and
waits up to 590 seconds (`RELEVO_ASK_TIMEOUT_S`, 10 s inside the 600 s hook timeout) for an answer from Reviews or
Glance, exiting silently if answered in the terminal, timed out, or if no prompt shows within 15 seconds. For Claude CLI
background sessions (`CLAUDE_JOB_DIR` matching the session, or `Notification` `agent_needs_input` / `agent_completed`),
it touches `~/.local/state/relevo/elsewhere/.bg-dirty` so Relevo refreshes `claude agents --all --json` without touching
any Herdr terminal labels or writing duplicate notes. A background job therefore gets no tab labels and no
permission-request notes, even while a tab is attached to it. Outside Herdr
it sets no labels: a session in a terminal (not Claude Desktop, not a script) gets a small note in
`~/.local/state/relevo/elsewhere/<session>.json` (its folder, transcript path, terminal app, last event, and any
`StopFailure` error or `Notification` type), removed when the session ends, for the agents list's Elsewhere group. It
needs `jq`, which macOS 15 and later ship in `/usr/bin`; elsewhere, `brew install jq`.

| Label | What it is | What needs it |
|---|---|---|
| `agent.account` | the account whose `claudeDir` matches `CLAUDE_CONFIG_DIR` | account chips, time per account |
| `agent.jira` | the ticket key in the branch name | ticket chips |
| `agent.transcript` | the session file | handoffs that resume the conversation |
| `agent.wait`, `agent.bg` | background shells and wakeups still running | the ⧗ marker and its alert |
| `agent.stop` | sanitized `StopFailure` error token (`rate_limit`, `billing_error`, `authentication_failed`, …), cleared on `SessionStart`, normal `Stop`, `SessionEnd`, `UserPromptSubmit`, `elicitation_dialog` / `elicitation_url_dialog`, or `quota_auto_resume_fired` | limit cutoffs and handoff/wait prompts in Needs me |
| `agent.resume` | `stale` or `disabled` on `quota_auto_resume_stale` / `quota_auto_resume_disabled`, cleared on `SessionStart`, `Stop`, `StopFailure`, `SessionEnd`, `UserPromptSubmit`, `elicitation_dialog` / `elicitation_url_dialog`, and `quota_auto_resume_fired` | returning a waiting agent to Needs me when auto-resume fails or is off |
| `relevo.wait-reset` | set by Relevo when you choose **Wait** for an agent its limit stopped (`<resetsAtSec>:<markedAtSec>:<turn>`); cleared on `SessionStart`, `Stop`, `SessionEnd`, `UserPromptSubmit`, non-limit `StopFailure`, MCP dialogs, and `quota_auto_resume_*` | keeping rate-limited agents in **In flight** while waiting for reset |
| `relevo.reviewer-session` | session UUID set by Relevo when starting a hookless Claude reviewer (`disableAllHooks: true`); cleared on `SessionStart`, `Stop`, and `SessionEnd`, and by Relevo once its tab is back at the shell or runs another agent | learning Fable/rate limits from a hookless reviewer's transcript, and keeping it out of handoffs, reboot revive, and cache expiry alerts |
| `agent.fable` | when a `rate_limit` stop named Fable's own limit; empty on any other stop | accounts out of Fable |
| `agent.model` | the model, when Claude's `SessionStart` or `Stop` JSON names it; cleared on `SessionEnd` | **Continue with…** for a stopped agent |
| `agent.mcp` | `wait` while an MCP elicitation dialog is open, cleared once it is answered and on `SessionStart`, `Stop`, `StopFailure`, `SessionEnd` and `UserPromptSubmit` | MCP waits in Needs me |
| `agent.ask` | `question` when a turn's last line ends a sentence with "?"; cleared on `UserPromptSubmit`, `SessionStart`, `StopFailure`, `SessionEnd` and a `Stop` without one. The line itself waits in `~/.local/state/relevo/questions/<terminal>`, readable only by you, until then | questions in Needs me and the next-waiting shortcut |
| (no label) the request file | the tool and its input of a permission request | cards for a command or plan longer than the screen |

For hookless Claude reviewers (`disableAllHooks: true`), Relevo's launcher sets `agent.account`,
`relevo.reviewer-session`, and `agent.model` at startup, and the runs coordinator updates `agent.transcript`,
`agent.stop`, and `agent.fable` (and clears `relevo.wait-reset` on recovery or report) from the reviewer's
session transcript, while its task is followed. The sidebar clears `agent.stop` and `relevo.wait-reset` when the
reviewer works again, and all of these labels when its process ends.

## Rules

- Don't read, print or edit `settings.json` yourself: it can hold secrets. The commands below change only the `hooks`
  key and write a `settings.json.relevo-backup-<time>` next to it first.
- Show the person the accounts from step 1 and get their go before installing.

## Steps

The hook lives in the installed mod (`$HERDR_APP_HOME` instead of `~/.config/herdr-app` if that is set):

```sh
H=~/.config/herdr-app/mods/relevo/hooks/relevo-labels.sh
```

1. Run `bash "$H" --check`. It lists each account in `mods/relevo/config.js` and whether the hook is installed.
   If it fails with no such file, stop: Relevo isn't installed. If it shows only the example accounts (`personal`,
   `work`) and those aren't theirs, stop and ask them to set their accounts in Relevo's Settings.
2. If step 1 said `outdated` (the command moved, `PermissionRequest` is missing `"timeout": 600`, or `StopFailure` /
   `Notification` / `UserPromptSubmit` are missing, or `Notification` has an older matcher), skip to step 3. Otherwise,
   inside a Herdr terminal, run `hc get "$HC_TERMINAL_ID"`. If `labels` already has `agent.account`, another hook sets
   these labels: stop and ask the person, because two would overwrite each other.
3. Run `bash "$H" --install`. Running it again changes nothing, unless the hook is `outdated`: then it updates the
   command, `PermissionRequest` timeout, and missing events / `Notification` matcher.
4. Run `bash "$H" --check`. Every account should say `installed`; it exits 1 if any doesn't.
5. Tell the person the hook applies to sessions started from now on, so to restart any agents already running.

## Verify

Ask the person to start a new agent from Relevo and send it one message, then run `hc ls` to find its terminal and
`hc get <terminal>`. `labels` should have `agent.account` and `agent.transcript`, plus `agent.jira` when the branch
names a ticket.

## Undo

`bash "$H" --uninstall` removes only this hook from each account's settings.
