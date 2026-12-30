# MCP Server (`node scripts/relevo.mjs mcp`)

Relevo includes a read-only Model Context Protocol (MCP) server over stdio. It starts only when an MCP client you configure spawns it, opens no network port, calls no remote services, and modifies nothing on disk.

## Tools

All three tools declare `readOnlyHint: true` and `inputSchema: { type: "object", properties: {}, additionalProperties: false }` (passing unexpected or non-object `arguments` returns JSON-RPC `-32602`).

| Tool | Source files | Returned fields |
|---|---|---|
| `relevo_quotas` | `<home>/.cache/herdr-relevo/quota-<account>.json` | Per account: `updated`, `five_hour` (`used_percentage`, `resets_at`), `seven_day` (`used_percentage`, `resets_at`), optional `groups` |
| `relevo_runs` | `<appHome>/relevo-workflow/state.json`, `<appHome>/relevo-goals.json` | Per task: `run`, `task`, `state`, `paused`, `attempt`, `writer`, `reviewer`, `branch`, `pull_request` |
| `relevo_land_trains` | `<appHome>/relevo-workflow/trains.json` | Per train: `repository`, `base`, `status`, `updated`, `pull_requests` (`number`, `title`, `url`, `status`, `note`) |

### Privacy and redaction boundary

Because an MCP client sends tool answers to its model provider, each tool picks fields from a strict allowlist:

- **Excluded:** prompts, shell commands, terminal output, file paths, session titles, and raw `gh` error details (`detail`).
- **Untitled runs:** a run saved without an explicit title is named by its prompt, so it and its tasks are returned by opaque ID (`goalId` / `id`) with `branch: null`.
- **Secret redaction:** in titles, notes and branch names, these are replaced with `[redacted]`: `sk-`, `sk_live_` and `rk_live_` keys, GitHub tokens, GitLab `glpat-`, Slack `xoxb-` and its siblings (`xoxa-`, `xoxp-`, `xoxr-`, `xoxs-`), `npm_`, Hugging Face `hf_`, Google `AIza` and AWS `AKIA` keys, Slack and Discord webhook URLs, `Bearer` values and `op://` references. A run's branch named after a title with one of them is replaced whole, if that title is still in Relevo's files. In any other branch or Land Train base, a token in lowercase and dashes is recognized by its prefix and about 16 characters after it, so a piece that is shorter or broken up by dashes can pass through, and so do webhook URLs, `Bearer` values and `op://` references in that form. Other formats pass through too, so keep secrets out of titles and branch names.
- **Stderr-only diagnostics:** CLI flag errors and startup failures write only to `stderr` (exit `2` on invalid options) so `stdout` stays pure JSON-RPC.

## CLI options and environment

```sh
node <checkout>/scripts/relevo.mjs mcp [--root <dir>] [--home <dir>]
```

- `--root <dir>`: Herdr app folder containing `relevo-workflow/` and `relevo-goals.json`. Defaults to `$HERDR_APP_HOME`, else `<home>/.config/herdr-app`.
- `--home <dir>`: home folder containing `.cache/herdr-relevo/quota-*.json`. Defaults to `$RELEVO_HOME`, else `$HOME`, else `os.homedir()`.

A folder named by `--root` or `--home` must exist. The path is taken as written: an MCP client's `args` get no shell, so `~` isn't expanded.

## Setup: Claude Code and Codex

Claude Code:

```sh
claude mcp add relevo -- node <checkout>/scripts/relevo.mjs mcp
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.relevo]
command = "node"
args = ["<checkout>/scripts/relevo.mjs", "mcp"]
```

## Setup: Janusly

[Janusly](https://github.com/johnny4young/janusly) connects to stdio MCP servers using `github.com/modelcontextprotocol/go-sdk`, which probes `server/discover` (receiving `-32601` and falling back cleanly to `initialize` on `2024-11-05`), lists tools, and pins each tool by its `definitionSha256`.

### 1. Allowlist the Node binary

Janusly's stdio launcher is fail-closed. Add the exact Node binary path you will pass as `command` to `JANUSLY_MCP_ALLOWED_COMMANDS` (or tenant `mcp.clientCommandAllowlist`), for example:

```sh
JANUSLY_MCP_ALLOWED_COMMANDS=/opt/homebrew/bin/node
```

### 2. Register the stdio connection

Register Relevo via `POST /mcp/connections`:

```json
{
  "alias": "relevo",
  "transport": "stdio",
  "command": "/opt/homebrew/bin/node",
  "args": ["<checkout>/scripts/relevo.mjs", "mcp"]
}
```

**Environment note:** Janusly spawns stdio children with a stripped environment (`PATH` plus resolved `envRefs`, with no `HOME`) and rejects `HOME` in `envRefs` (`400 mcp_env_ref_reserved`).

- When Janusly runs under the same OS user as Herdr, no extra configuration is needed: `relevo-mcp.mjs` falls back to the OS user's home directory (`os.homedir()` / `os.userInfo().homedir`) when `HOME` is absent or empty.
- To read other folders, pass `--root <dir>` and `--home <dir>` directly in `args`, or bind non-reserved `envRefs` to `HERDR_APP_HOME` and `RELEVO_HOME`.
- Run Janusly as your own OS user. Relevo keeps `relevo-workflow/` private (folder `0700`, files `0600`), so for another user `relevo_runs` and `relevo_land_trains` fail with `-32603`.

### 3. Approve each tool by `definitionSha256`

Newly discovered tools in Janusly start disabled and write-classified (`enabled: false`, `writeSide: true`, `exposeToAi: false`), even when the server advertises `readOnlyHint: true`.

1. List discovered tools and copy each tool's `definitionSha256`:
   ```sh
   GET /mcp/connections/relevo/tools
   ```
2. Approve each of `relevo_quotas`, `relevo_runs`, and `relevo_land_trains` via `POST /mcp/connections/relevo/tools/<toolName>`:
   ```json
   {
     "enabled": true,
     "writeSide": false,
     "exposeToAi": true,
     "definitionSha256": "<sha256-from-step-1>"
   }
   ```

Setting `writeSide: false` marks the tool read-only in Janusly so workflows can call it without enabling `JANUSLY_MCP_CLIENT_WRITES_ENABLED` / `mcp.clientWriteConsent` and without skipping it in dry-runs.

> **Definition pinning:** Janusly computes `definitionSha256` from `{title, description, inputSchema, outputSchema, annotations}`. Relevo keeps existing tool descriptors stable so approved pins do not reset unexpectedly.

## Off-laptop continuity and sleep boundary

Relevo's local Runs coordinator (`mods/relevo/runtime/cli.mjs`) and Land Train runner (`mods/relevo/runtime/land-train.mjs`) run on your Mac and pause or stop when the computer sleeps. By design, `relevo.mjs mcp` does not open a listening port or execute remote actions.

Use the two tools according to their boundary:

- **While your Mac is awake:** a local Janusly instance reads `relevo_quotas`, `relevo_runs`, and `relevo_land_trains` over stdio to make quota-, run-, and merge-train-aware workflow decisions and enqueue durable follow-up jobs in Janusly's Postgres-backed queue.
- **After your Mac sleeps:** local agents and Land Trains wait until it wakes, and so does a Janusly running on it. Only work already handed to a Janusly worker on another machine goes on, without reading Relevo. For push notifications from Relevo into an external workflow runner while awake, pair with `node scripts/relevo.mjs glance forward` webhooks (see [docs/glance.md](glance.md)).
