## Summary

<!-- Explain the problem and what this change does. Link related issues with Closes #N. -->

## Verification

- [ ] Mod tests pass (`for mod in mods/*/; do (cd "$mod" && node --test 'test/*.test.mjs') || break; done`)
- [ ] Script tests pass (`node --test 'scripts/tests/*.test.mjs'`)
- [ ] ESLint passes (`npx --yes eslint@10.17.0 mods scripts site`)
- [ ] No machine paths check passes (`! grep -rIn --exclude-dir=test -e '/Users/' -e '/home/[a-z]' mods layouts keys.json`)
- [ ] Updated `CHANGELOG.md` under `## Unreleased` (if user-visible)
- [ ] Included Before/After screenshots (if UI, layout, or copy changed)
