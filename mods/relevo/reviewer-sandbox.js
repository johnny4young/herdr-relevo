// Tries a reviewer's sandbox and project config isolation on its checkout before the reviewer opens.
import { appHome, exec, home } from "herdr";
import { launchArgv, providerFor } from "./accounts.js";
import { PROBE_MARK, activeCodexProjectLayers } from "./lib/providers.js";
import { baseBin } from "./lib/revive.js";
import { nodeBin } from "./runtime-cli.js";

const TIMEOUT = 20000;
const CONFIG_TIMEOUT_MS = 20000;
const CONFIG_GRACE_MS = 30000;
// Marks the launcher's subshell PID so the RPC helper only signals the server, never shell-file jobs.
const SERVER_MARK = `/bin/sh -c 'printf "\\nrelevo-server=%s\\n" "$PPID"'`;
// Codex drops a reviewer's permissions for these, or doesn't start with them, and `codex sandbox` ignores them.
const setsSandbox = (word) => /^(-s|--(sandbox|yolo|dangerously-bypass-approvals-and-sandbox|approve-for-me)(=|$))/.test(word);
// The words after the CLI in a launch's shell text. An alias or a wrapper script hides its own.
function launcherWords(argv) {
  const words = (argv[argv.indexOf("-ilc") + 1] ?? "").replace(/["'\\]/g, "").split(/\s+/);
  return words.slice(words.findIndex(baseBin) + 1);
}

export async function canonicalPath(dir) {
  if (typeof dir !== "string" || !dir) return dir;
  const r = await exec("/bin/sh", ["-c", 'cd -P -- "$1" 2>/dev/null && pwd -P', "sh", dir]).catch(() => null);
  const resolved = r?.code === 0 ? String(r.stdout ?? "").trim() : "";
  return resolved.startsWith("/") ? resolved : dir;
}

// Keeps `codex app-server` in / (no checkout config/env) and emits `relevo-server=<pid>` for cleanup.
export function wrapServerLaunch(launch) {
  const at = launch.indexOf("-ilc");
  if (at < 0 || at + 1 >= launch.length) return launch;
  const out = [...launch];
  out[at + 1] = `builtin setopt no_hup && builtin cd -q / && ( ${SERVER_MARK}; ${launch[at + 1]} ); ( exit $? )`;
  return out;
}

function parseConfigCheck(stdout) {
  for (const raw of String(stdout ?? "").split(/\r?\n/).reverse()) {
    const start = raw.indexOf('{"');
    if (start < 0) continue;
    try {
      const parsed = JSON.parse(raw.slice(start));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* ignore non-JSON lines */ }
  }
  return null;
}

// Throws unless the CLI applies the permissions in `args` and keeps project-local config inactive.
export async function checkReviewerSandbox(key, args, root, argvOf = (rest) => launchArgv(key, null, rest), { afterTrust = false } = {}) {
  const provider = providerFor(key), probe = provider.reviewerProbe?.(args, root, home());
  if (!probe) return;
  const head = afterTrust ? `${provider.short} refused to trust` : `${provider.short} did not open`;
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
  const configProbe = provider.reviewerConfigProbe?.(args, { afterTrust, root });
  if (!configProbe) return;
  const configLaunch = wrapServerLaunch(argvOf(configProbe));
  const c = await exec(
    await nodeBin(),
    [`${appHome()}/mods/relevo/runtime/codex-config-check.mjs`, String(CONFIG_TIMEOUT_MS), String(CONFIG_GRACE_MS), root, ...configLaunch],
    { timeout: CONFIG_TIMEOUT_MS + 5000 },
  ).catch((error) => ({ code: -1, stdout: "", stderr: String(error?.message ?? error) }));
  const parsed = parseConfigCheck(c.stdout);
  if (c.code !== 0 || !parsed || parsed.error) {
    const why = c.code === 124
      ? "codex app-server timed out"
      : (parsed?.error ? `codex app-server error ${parsed.error.code ?? "unknown"}` : (c.stderr ?? "").trim().split(/\r?\n/).at(-1) || `\`${provider.bin} app-server\` did not answer`);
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
