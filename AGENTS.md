# Working on Relevo

Five Herdr mods in `mods/`, a layout in `layouts/`, and the installer and tools in `scripts/`. [README.md](README.md) says what each panel does and what Relevo reads, writes and runs; [RECIPE.md](RECIPE.md) describes how it looks.

## Checks

While iterating, run one file, from its mod's folder:

```bash
cd mods/relevo && node --test test/quota.test.mjs
```

Before a pull request, as CI does:

```bash
for mod in mods/*/; do (cd "$mod" && node --test 'test/*.test.mjs') || break; done
node --test 'scripts/tests/*.test.mjs'
npx --yes eslint@10.13.0 mods scripts site
! grep -rIn --exclude-dir=test -e '/Users/' -e '/home/[a-z]' mods layouts keys.json
```

On Linux, set `RELEVO_TEST_NO_SANDBOX=1`: there is no `sandbox-exec`, so the sandbox tests only run on a Mac.

## Constraints

- When a Herdr view closes, its tasks stop: a pending `exec` or `cx.sleep` never settles and `finally` never runs. Work that must finish goes in one process, started before the view can close. `test/fake/` models this.
- In a folder an agent can write to, run git through `mods/relevo/lib/trusted-git.js`. The repository's config, hooks and filters belong to the agent, so git runs there in a sandbox without network.
- A mod can't import from another mod's folder. Shared files live in `mods/relevo/lib`, the other mods link to them, and the installer copies them. Keep the links.
- Prompts and secrets never go in process arguments, where any program can read them. Pass them through a private (0600) file.
- `mods/relevo/config.js` is the example new users get. Keep accounts, orgs and paths generic.
- `./install.sh` and `scripts/live-relevo.mjs` change the Herdr the user is running. Use `./install.sh --dry-run` unless they ask for an install.
- Add a bullet under `## Unreleased` in `CHANGELOG.md` for a change users can see.
