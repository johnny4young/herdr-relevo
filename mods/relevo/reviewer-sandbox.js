// Tries a reviewer's sandbox and project config isolation on its checkout before the reviewer opens.
import { appHome, exec, home } from "herdr";
import { launchArgv, providerFor } from "./accounts.js";
import { PROBE_MARK, activeCodexProjectLayers } from "./lib/providers.js";
import { baseBin } from "./lib/revive.js";
import { wrapServerLaunch } from "./lib/session-env.js";
import { nodeBin } from "./runtime-cli.js";

const TIMEOUT = 20000;
const CONFIG_TIMEOUT_MS = 20000;
const CONFIG_GRACE_MS = 30000;
// Codex drops a reviewer's permissions for these, or doesn't start with them, and `codex sandbox` ignores them.
const setsSandbox = (word) => /^(-s|--(sandbox|yolo|dangerously-bypass-approvals-and-sandbox|approve-for-me)(=|$))/.test(word);
// The words after the CLI in a launch's shell text. An alias or a wrapper script hides its own.
function launcherWords(argv) {
  const words = (argv[argv.indexOf("-ilc") + 1] ?? "").replace(/["'\\]/g, "").split(/\s+/);
  return words.slice(words.findIndex(baseBin) + 1);
}

// `codex app-server` takes no --profile (-p), so the check runs without the launcher's and doesn't see what it sets. The
// reviewer keeps it: the profile can't trust the checkout, since a -c override outranks it.
export function withoutProfile(launch) {
  const at = launch.indexOf("-ilc") + 1, bare = (word) => word?.replace(/["'\\]/g, "") ?? "";
  // The shell text as words and the spaces between them, quotes kept.
  const words = launch[at].match(/\s+|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+|./g) ?? [];
  const out = [];
  let cli = false;
  for (let i = 0; i < words.length; i++) {
    const word = bare(words[i]);
    if (cli && /^(-p|--profile)$/.test(word)) i += 2;
    else if (!cli || !/^(-p|--profile=)/.test(word)) out.push(words[i]);
    cli ||= Boolean(baseBin(word));
  }
  return launch.map((word, i) => (i === at ? out.join("") : word));
}

// The checkout a reviewer's arguments name. Codex looks trust up by the path as the disk spells it, letter case too,
// which `pwd -P` doesn't give.
export async function reviewerRoot(key, dir) {
  if (!providerFor(key).reviewerProbe) return dir;
  const r = await exec("realpath", ["--", dir]).catch(() => null);
  const resolved = r?.code === 0 ? String(r.stdout ?? "").trim() : "";
  return resolved.startsWith("/") ? resolved : dir;
}

// Throws unless the CLI applies the permissions in `args` and keeps project-local config inactive. `afterTrust`: as it
// would be once the checkout is trusted, before Relevo answers yes to that question.
export async function checkReviewerSandbox(key, args, root, argvOf = (rest) => launchArgv(key, null, rest), { afterTrust = false } = {}) {
  const provider = providerFor(key);
  if (!provider.reviewerProbe) return;
  const tried = afterTrust ? provider.trustedReviewer(args, root) : args, probe = provider.reviewerProbe(tried, root, home());
  const head = afterTrust ? "Folder not trusted" : `${provider.short} did not open`;
  const launch = argvOf(probe), [cmd, ...rest] = launch;
  for (const [from, words] of [["command", args], ["launcher", launcherWords(launch)]]) {
    const flag = words.find(setsSandbox)?.split("=")[0];
    if (flag) throw Error(`${head}: a reviewer can't run with the ${flag} in its ${from}`);
  }
  const r = await exec(cmd, rest, { cwd: root, timeout: TIMEOUT }).catch((error) => ({ code: -1, stderr: String(error?.message ?? error) }));
  const said = (r.stdout ?? "").split(/\r?\n/).findLast((line) => line.startsWith(PROBE_MARK))?.slice(PROBE_MARK.length);
  if (r.code !== 0 || said !== "ok") {
    const why = said && said !== "ok" ? said : (r.stderr ?? "").trim().split(/\r?\n/).at(-1) || `\`${provider.bin} sandbox\` did not answer`;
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
      : (c.stderr ?? "").trim().split(/\r?\n/).at(-1) || `\`${provider.bin} app-server\` did not answer`;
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
