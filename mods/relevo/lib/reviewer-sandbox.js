// Tries a reviewer's sandbox and project config isolation on its checkout before the reviewer opens. `host` runs the
// commands: the panel's exec, or a process of its own (runtime/host.mjs).
import { CODEX_ACCOUNTS, launchArgv, providerFor, refuseUnknownHomes } from "./launch.js";
import { codexAuthSecrets } from "./codex-home.js";
import { PROBE_MARK, activeCodexProjectLayers } from "./providers.js";
import { baseBin } from "./revive.js";
import { cleanShellStderr, shellScript, withoutProfile, wrapServerLaunch } from "./session-env.js";

const TIMEOUT = 20000;
const CONFIG_TIMEOUT_MS = 20000;
const CONFIG_GRACE_MS = 30000;
// Codex drops a reviewer's permissions for these, or doesn't start with them, and `codex sandbox` ignores them.
const setsSandbox = (word) => /^(-s|--(sandbox|yolo|dangerously-bypass-approvals-and-sandbox|approve-for-me)(=|$))/.test(word);
// The words after the CLI in a launch's shell text. An alias or a wrapper script hides its own.
function launcherWords(argv) {
  const script = shellScript(argv);
  if (script == null) return null;
  const words = script.replace(/["'\\]/g, "").split(/\s+/);
  return words.slice(words.findIndex(baseBin) + 1);
}

export function reviewerChecks({ exec, home, appHome, nodeBin, codexAuths = () => codexAuthSecrets(CODEX_ACCOUNTS) }) {
  // The checkout a reviewer's arguments name. Codex looks trust up by the path as the disk spells it (letter case too,
  // which `pwd -P` doesn't give), and Antigravity matches literal path rules.
  async function reviewerRoot(key, dir) {
    const provider = providerFor(key);
    if (!provider.needsRealRoot) return dir;
    const r = await exec("realpath", ["--", dir]).catch(() => null);
    const resolved = r?.code === 0 ? String(r.stdout ?? "").trim() : "";
    if (provider.reviewerProbe) return resolved.startsWith("/") ? resolved : dir;
    // With no probe, nothing else catches rules that name another path. GNU realpath answers for a missing last part.
    const there = resolved.startsWith("/") && (await exec("test", ["-d", resolved]).catch(() => null))?.code === 0;
    if (!there) throw Error(`${provider.short} did not open: the real path of ${dir} could not be read`);
    return resolved;
  }

  // Throws unless the CLI applies the permissions in `args` and keeps project-local config inactive. `afterTrust`: as it
  // would be once the checkout is trusted, before Relevo answers yes to that question.
  async function checkReviewerSandbox(key, args, root, argvOf = (rest) => launchArgv(key, null, rest, { session: false }), { afterTrust = false } = {}) {
    refuseUnknownHomes(); // a restarted reviewer keeps its old arguments, so runArgsFor didn't look
    const provider = providerFor(key);
    if (!provider.reviewerProbe) return;
    const auths = typeof codexAuths === "function" ? codexAuths() : codexAuths;
    const tried = afterTrust ? provider.trustedReviewer(args, root) : args, probe = provider.reviewerProbe(tried, root, home(), auths);
    const head = afterTrust ? "Folder not trusted" : `${provider.short} did not open`;
    const launch = argvOf(probe), [cmd, ...rest] = launch;
    const launcher = launcherWords(launch);
    if (!launcher) throw Error(`${head}: its launch command could not be read`);
    for (const [from, words] of [["command", args], ["launcher", launcher]]) {
      const flag = words.find(setsSandbox)?.split("=")[0];
      if (flag) throw Error(`${head}: a reviewer can't run with the ${flag} in its ${from}`);
    }
    const r = await exec(cmd, rest, { cwd: root, timeout: TIMEOUT }).catch((error) => ({ code: -1, stderr: String(error?.message ?? error) }));
    const said = (r.stdout ?? "").split(/\r?\n/).findLast((line) => line.startsWith(PROBE_MARK))?.slice(PROBE_MARK.length);
    if (r.code !== 0 || said !== "ok") {
      const why = said && said !== "ok" ? said : cleanShellStderr(r.stderr).split("\n").at(-1) || `\`${provider.bin} sandbox\` did not answer`;
      throw Error(`${head}: its reviewer sandbox does not hold in ${root} (${why})`);
    }
    const configProbe = provider.reviewerConfigProbe?.(tried);
    if (!configProbe) return;
    const configLaunch = wrapServerLaunch(withoutProfile(argvOf(configProbe)));
    const c = await exec(
      await nodeBin(),
      [`${appHome()}/mods/relevo/runtime/codex-config-check.mjs`, String(CONFIG_TIMEOUT_MS), String(CONFIG_GRACE_MS), root, ...configLaunch],
      { timeout: CONFIG_TIMEOUT_MS + 5000 },
    ).catch((error) => ({ code: -1, stdout: "", stderr: String(error?.message ?? error) }));
    let parsed = null;
    try { parsed = JSON.parse(c.stdout); } catch { /* no answer */ }
    if (c.code !== 0 || !parsed) {
      const why = c.code === 124
        ? "codex app-server timed out"
        : cleanShellStderr(c.stderr).split("\n").at(-1) || `\`${provider.bin} app-server\` did not answer`;
      throw Error(`${head}: could not verify project config isolation in ${root} (${why})`);
    }
    let active;
    try {
      active = activeCodexProjectLayers(parsed.layers);
    } catch (error) {
      throw Error(`${head}: could not verify project config isolation in ${root} (${error.message})`);
    }
    if (active.length) {
      throw Error(`${head}: project config ${afterTrust ? "would activate" : "stayed active"} in ${root}`);
    }
    const expectedTrust = afterTrust ? "trusted" : "untrusted";
    if (parsed.trustLevel !== expectedTrust) {
      throw Error(`${head}: checkout did not ${afterTrust ? "report trusted config" : "stay untrusted"} in ${root} (trust_level=${parsed.trustLevel ?? "unset"})`);
    }
  }

  return { reviewerRoot, checkReviewerSandbox };
}
