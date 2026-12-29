# Contributing to Relevo

Relevo is a set of five Herdr Desktop mods (`mods/`), a layout (`layouts/`), an installer and helper CLIs (`scripts/`), and a static landing page (`site/`).

## Prerequisites

- **Node.js**: version matching `.nvmrc` (Node 26 LTS)
- **git**: 2.40 or later
- **macOS** (for `sandbox-exec` tests; on Linux, set `RELEVO_TEST_NO_SANDBOX=1`)

## Repository layout & invariants

- **Shared libraries**: a Herdr mod cannot import from another mod's folder. Shared pure modules live in `mods/relevo/lib/`, companion mods symlink to them, and `./install.sh` copies them at install time. Keep relative symlinks intact.
- **Sandboxed git**: any git command executed inside an agent-writable folder must go through `mods/relevo/lib/trusted-git.js` (or `mods/relevo/runtime/run-git.mjs`).
- **View lifecycle**: closing a Herdr view cancels pending `exec` and `cx.sleep` tasks without running `finally`. Work that must finish once started belongs in a single process launched before the view can close.
- **No secrets in argv**: pass prompts and secrets through private (`0600`) files or stdin, never command-line arguments.
- **Generic example config**: keep `mods/relevo/config.js` free of personal accounts, org names, or machine paths.
- **Dry-run installer**: use `./install.sh --dry-run` when testing installer changes so you do not overwrite a live Herdr Desktop setup.

## Running checks

Run a single test file while iterating:

```sh
cd mods/relevo && node --test test/quota.test.mjs
```

Run the full check suite before opening a pull request:

```sh
for mod in mods/*/; do (cd "$mod" && node --test 'test/*.test.mjs') || break; done
node --test 'scripts/tests/*.test.mjs'
npx --yes eslint@10.17.0 mods scripts site
! grep -rIn --exclude-dir=test -e '/Users/' -e '/home/[a-z]' mods layouts keys.json
```

On Linux, prefix the `mods/relevo` test command with `RELEVO_TEST_NO_SANDBOX=1`.

## Pull requests

- Keep PRs focused on one problem or theme.
- Use Conventional Commits (`fix(relevo): ...`, `feat(...): ...`, `docs: ...`, `ci: ...`).
- Add a bullet under `## Unreleased` in `CHANGELOG.md` for user-visible changes.
- For UI, layout, or visual changes, include Before/After screenshots in the PR description.

## Releases

1. In a pull request, rename `## Unreleased` in `CHANGELOG.md` to `## X.Y.Z · YYYY-MM-DD`.
2. Once it is on `main`, push the tag `vX.Y.Z` on that commit. `release.yml` runs the checks, publishes the release with its files and updates the Homebrew tap. It refuses a tag that is not on `main`.

- **Don't create the release by hand**: the workflow adds the files while it is a draft, and stops if it finds one published without them.
- **A bad release needs a new version**: a published release and its files don't change. Fix the problem and tag the next version.
- **`TAP_DEPLOY_KEY` is optional**: this repository secret is a deploy key that can write to `johnny4young/homebrew-tap`. Without it the release is published and the tap stays as it was. After you add it, re-run that release's workflow, within 30 days, to update the tap.
