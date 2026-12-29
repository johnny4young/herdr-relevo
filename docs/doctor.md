# `doctor` for bug reports and scripts

```bash
node scripts/relevo.mjs doctor --json --redact
```

`--json` prints one JSON document, and `--redact` hides what names you. Each works without the other. The exit code is
the same as in plain text: `0` when no check failed, `1` when one did or `doctor` could not finish, `2` for a wrong option.

## The report

```json
{
  "schemaVersion": 1,
  "ok": true,
  "redacted": true,
  "platform": "darwin arm64",
  "relevo": { "installed": "0.30.0", "checkout": "0.30.0", "root": "~/.config/herdr-app", "source": "<repo>" },
  "herdr": { "app": "0.1.21", "hc": "0.1.23", "smoke": "passed" },
  "node": {
    "version": "26.15.1",
    "nvmrc": "26",
    "problem": null,
    "runs": { "path": "/opt/homebrew/bin/node", "version": "v26.15.1", "problem": null }
  },
  "git": "2.47.1",
  "gitLfs": "3.5.1",
  "gh": { "version": "2.63.0", "signedIn": true },
  "agents": {
    "claude": { "version": "2.1.347", "herdrHook": "current" },
    "codex": { "version": "0.180.0", "herdrHook": "outdated" },
    "agy": null
  },
  "claudeHook": { "ok": true, "accounts": [{ "account": "<account-1>", "folder": ".claude", "state": "installed" }] },
  "files": { "total": 120, "missing": [], "changed": [], "pending": [], "brokenLinks": { "installed": [], "checkout": [] } },
  "mods": { "relevo": true, "relevo-agents": true, "relevo-files": true, "relevo-spaces": true, "relevo-tabs": true, "issues": true },
  "quotaPolling": "passive",
  "checks": [{ "level": "ok", "text": "120 files of Relevo 0.30.0" }]
}
```

- `null` is what `doctor` could not find or did not look for. `--files-only` checks no program, so `herdr`, `git`, `gitLfs`,
  `gh`, `agents` and `claudeHook` are `null`.
- `node.problem` says why that Node can't run Relevo: older than `.nvmrc` or than the security fix Relevo needs.
- `herdr.smoke` is `passed`, `failed`, `due` (not run on this Herdr yet) or `null`.
- `gh.signedIn` is about github.com, and `null` when gh did not answer. The account and its token never show, redacted or not.
- `quotaPolling` is what `config.js` sets: `passive`, `direct`, `default` (nothing valid) or `unknown` (it is computed, and
  `doctor` never runs your `config.js`).
- `checks` are the lines of the plain text, with `level` `ok`, `warn` or `fail`.
- When `doctor` can't finish, only `schemaVersion`, `ok`, `redacted` and `checks` are there.

## What `--redact` hides

It shows only what it recognizes; anything else becomes a placeholder.

- **Folders:** the Herdr folder is `~/.config/herdr-app` or `<herdr-app>`, the checkout is `<repo>`, and `node` keeps its
  path only where the system, Homebrew or a version manager puts it.
- **Accounts:** each is `<account-1>`, `<account-2>`… in the order of `config.js`, except `claude`, `codex`, `agy` and `best`.
  Their folders are `<folder>`, except `.claude`.
- **Versions and key commands:** one that does not look like a version, or like one of Relevo's commands, is `<version>` or
  `<command>`.
- **Errors:** a smoke failure keeps which check failed and not its output, and an error of `doctor` keeps only its code.
- **Files:** the names git tracks in the checkout stay, and any other is `<file>`. Without git, all are.
