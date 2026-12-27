# `relevo doctor` — Machine-Readable Output & Redaction

`node scripts/relevo.mjs doctor` checks your installed Relevo files, symlinks, keys, Node.js runtime, CLI tools, agent integrations, and `config.js` health.

For bug reports or automated checks, pass `--json` (machine-readable output) and `--redact` (safe to paste into a public GitHub issue):

```sh
node scripts/relevo.mjs doctor --json --redact
```

`--redact` also works with human-readable text output:

```sh
node scripts/relevo.mjs doctor --redact
```

## Options

| Flag | Description |
| --- | --- |
| `--json` | Emit a single `schemaVersion: 1` JSON document to stdout. |
| `--redact` | Scrub local paths, custom account names/folders, smoke failure text, and secrets. Only accepted with `doctor`. |
| `--files-only` | Check installed files, symlinks, `config.js`, and the recorded Runs Node path without running external programs (`herdr`, `tools`, `agents` are `null`). |
| `--root <dir>` | Override the Herdr app folder (`$HERDR_APP_HOME` or `~/.config/herdr-app`). |
| `--source <dir>` | Override the Relevo checkout directory. |

## Exit Codes

- `0`: No failures (`summary.fail === 0`; warnings may still be present).
- `1`: One or more failures (`summary.fail > 0`), Relevo is not installed, or an unexpected internal error occurred.
- `2`: Invalid CLI usage (for example, passing `--redact` to a command other than `doctor`).

## JSON Schema (`schemaVersion: 1`)

Every `doctor --json` invocation — installed, uninstalled, `--files-only`, or internal error — emits the same top-level key set:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "redacted": true,
  "filesOnly": false,
  "platform": { "os": "darwin", "arch": "arm64" },
  "relevo": {
    "installed": true,
    "installedVersion": "0.30.0",
    "checkoutVersion": "0.30.0",
    "behindCheckoutFiles": 0,
    "root": "~/.config/herdr-app",
    "source": "<repo>"
  },
  "herdr": {
    "appVersion": "0.1.21",
    "hcVersion": "0.1.23",
    "smoke": {
      "status": "passed",
      "due": false,
      "testedApp": "0.1.21",
      "testedCore": "0.1.23",
      "failures": []
    }
  },
  "node": {
    "current": { "version": "26.15.1", "nvmrc": "26", "meetsNvmrc": true, "securityFloor": null },
    "runs": {
      "path": "~/.local/share/fnm/node-versions/v26.15.1/installation/bin/node",
      "exists": true,
      "executable": true,
      "version": "26.15.1",
      "meetsNvmrc": true,
      "securityFloor": null
    }
  },
  "tools": {
    "git": { "onPath": true, "version": "2.47.1", "meetsMin": true },
    "gitLfs": { "onPath": true, "version": "3.5.1" },
    "gh": { "onPath": true, "authenticated": true },
    "hc": { "onPath": true, "version": "0.1.23" },
    "jq": { "onPath": true },
    "terminalNotifier": { "onPath": true }
  },
  "agents": {
    "clis": {
      "claude": { "onPath": true, "version": "2.1.12", "herdrHook": { "state": "current", "have": 11, "want": 11 } },
      "codex": { "onPath": true, "version": "0.180.0", "herdrHook": { "state": "outdated", "have": 9, "want": 10 } },
      "agy": { "onPath": true, "version": "1.4.2", "herdrHook": { "state": "current", "have": 4, "want": 4 } }
    },
    "claudeHook": {
      "scriptExists": true,
      "status": "ok",
      "accounts": [{ "account": "<account-1>", "dir": ".claude", "state": "installed" }]
    }
  },
  "integrity": {
    "manifestFiles": 120,
    "missingFiles": [],
    "changedFiles": [],
    "pendingNewFiles": [],
    "configPresent": true,
    "mods": {
      "relevo": { "installed": true, "modJson": true }
    },
    "communityMods": { "issues": { "installed": true } },
    "deprecatedMods": [],
    "symlinks": {
      "installedBroken": [],
      "checkoutChecked": true,
      "checkoutBroken": [],
      "checkoutOutOfMods": [],
      "keysSymlink": false,
      "keysTargetExists": null
    },
    "keys": { "status": "ok", "missingCount": 0, "movedCount": 0 }
  },
  "config": {
    "present": true,
    "readable": true,
    "partialParse": false,
    "quotaPolling": { "configured": "passive", "active": "passive", "source": "config" },
    "accountCount": 2
  },
  "summary": { "ok": 14, "warn": 0, "fail": 0 },
  "checks": [
    { "level": "ok", "id": "files", "message": "120 files of Relevo 0.30.0" }
  ]
}
```

### Field Notes

- **`node.current.securityFloor` / `node.runs.securityFloor`**: Currently `null` (`"not evaluated"`). Reserved for a minimum Node security-patch check.
- **`node.current.nvmrc`**: `null` when `.nvmrc` is absent (in which case `meetsNvmrc` is `true`).
- **`node.runs.version` / `meetsNvmrc`**: `null` under `--files-only` or when Relevo is not installed (the recorded binary is not executed).
- **`tools.git.meetsMin`**: `true` when `git` is `>= 2.40.0` (required by sandboxed git), `false` otherwise, or `null` if version output is unavailable.
- **`tools.gitLfs`**: Optional. `onPath: false` never fails `doctor`.
- **`tools.gh.authenticated`**: Strictly `true`, `false`, or `null` — usernames, tokens, and raw `gh auth status` output are never emitted, even without `--redact`.
- **`herdr.smoke`**: `null` when Relevo is not installed. `status` is `"passed"`, `"failed"`, `"due"`, or `"untested"`.
- **`agents.claudeHook.status`**: `"ok"`, `"warn"`, `"missing"`, or `"skipped"` (for example, when `jq` or `bash` is unavailable). Each account entry's `state` is `"installed"`, `"outdated"`, `"not installed"`, `"no such folder, skipped"`, or `"invalid-json"`.
- **`config.quotaPolling.source`**: `"config"` (valid value in `config.js`), `"default"` (unset in readable `config.js`), `"invalid"` (unrecognized value, falls back to `"direct"` with a warning), `"missing-config"`, or `"unreadable"` (syntax-broken or dynamically computed). `config.js` is parsed statically and never executed.
- **Internal error envelope**: If `doctor --json` catches an unexpected error, all data sections (`relevo`, `herdr`, `node`, `tools`, `agents`, `integrity`, `config`) are `null`, `ok` is `false`, `summary` is `{ "ok": 0, "warn": 0, "fail": 1 }`, and `checks` contains one `{ "level": "fail", "id": "internal-error", "message": "..." }` entry.

## Redaction Guarantees (`--redact`)

`--redact` is fail-closed and uses allowlists plus template-based message formatting rather than global string replacement:

- **Paths**: `relevo.root` renders as `~/.config/herdr-app` only when it resolves to the default folder under `$HOME`; any custom root renders as `<herdr-root>`. `relevo.source` always renders as `<repo>`. `node.runs.path` keeps only standard system or version-manager prefixes (`/opt/homebrew/`, `/usr/local/`, `/usr/bin/`, `/bin/`, `~/.nvm/`, `~/.local/share/fnm/`, `~/.volta/`, `~/.asdf/`, `~/.mise/`, `~/.local/share/mise/` with `$HOME` normalized to `~`); any other path renders as `<node-path>`.
- **Accounts and folders**: Custom account keys and `claudeDir` folders are mapped deterministically to `<account-1>`, `<account-1-dir>`, etc. Built-in keys (`claude`, `codex`, `agy`, `best`) and the default `.claude` folder stay readable, while a custom `claudeDir` on a built-in key is still redacted. Raw `launcher`, `REPLIES`, `SKILLS`, `REPO_RUNS`, `orgs`, and `REVIEW_OWNERS` are never included.
- **Smoke failures**: Raw smoke error lines are never emitted under `--redact`. Each entry is mapped to a fixed allowlisted category (`mod-load:<mod>`, `no-relevo-mods`, `herdr-app-version`, `hc-version`, `window-errors:<count>`, `herdr-status-schema`, `hc-ls`, `hc-ls-schema`, `hc-get`, `hc-get-schema`, `hc-read`, or `other`).
- **Fail-closed `config.js`**: If `config.js` cannot be parsed statically or uses dynamic expressions for identity exports, `doctor --redact` still redacts hook accounts and omits raw key-binding detail lists from check messages.
- **Secrets**: Common secret patterns (API keys, GitHub/Slack/AWS/Google tokens, `Bearer`/`Basic` credentials, `op://` references, URL credentials) and sensitive environment variable values are scrubbed from free-text fields and error messages even without `--redact`. Under `--redact`, internal errors emit a fixed `"Internal error running doctor"` message.
