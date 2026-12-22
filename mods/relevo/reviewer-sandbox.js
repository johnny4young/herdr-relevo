// Tries a reviewer's sandbox on its own checkout before the reviewer opens.
import { exec, home } from "herdr";
import { launchArgv, providerFor } from "./accounts.js";
import { PROBE_MARK } from "./lib/providers.js";
import { baseBin } from "./lib/revive.js";

const TIMEOUT = 20000;
// Codex lets this flag replace the permissions a reviewer starts with, and `codex sandbox` doesn't see it.
const setsSandbox = (word) => /^(-s|--sandbox(=|$))/.test(word);
// The words after the CLI in a launch's shell text. An alias or a wrapper script hides its own.
function launcherWords(argv) {
  const words = (argv[argv.indexOf("-ilc") + 1] ?? "").replace(/["'\\]/g, "").split(/\s+/);
  return words.slice(words.findIndex(baseBin) + 1);
}

// Throws unless the CLI applies the permissions in `args`. `argvOf` turns the CLI's arguments into a launch.
export async function checkReviewerSandbox(key, args, root, argvOf = (rest) => launchArgv(key, null, rest)) {
  const provider = providerFor(key), probe = provider.reviewerProbe?.(args, root, home());
  if (!probe) return;
  const launch = argvOf(probe), [cmd, ...rest] = launch;
  const from = args.some(setsSandbox) ? "command" : launcherWords(launch).some(setsSandbox) ? "launcher" : null;
  if (from) throw Error(`${provider.short} did not open: the --sandbox in its ${from} replaces a reviewer's permissions`);
  const r = await exec(cmd, rest, { cwd: root, timeout: TIMEOUT }).catch((error) => ({ code: -1, stderr: String(error?.message ?? error) }));
  const said = (r.stdout ?? "").split(/\r?\n/).findLast((line) => line.startsWith(PROBE_MARK))?.slice(PROBE_MARK.length);
  if (r.code === 0 && said === "ok") return;
  const why = said && said !== "ok" ? said : (r.stderr ?? "").trim().split(/\r?\n/).at(-1) || `\`${provider.bin} sandbox\` did not answer`;
  throw Error(`${provider.short} did not open: its reviewer sandbox does not hold in ${root} (${why})`);
}
