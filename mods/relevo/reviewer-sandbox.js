// Tries a reviewer's sandbox on its own checkout before the reviewer opens.
import { exec, home } from "herdr";
import { launchArgv, providerFor } from "./accounts.js";
import { PROBE_MARK } from "./lib/providers.js";

const TIMEOUT = 20000;

// Throws unless the CLI applies the permissions in `args`. `argvOf` turns the CLI's arguments into a launch.
export async function checkReviewerSandbox(key, args, root, argvOf = (rest) => launchArgv(key, null, rest)) {
  const provider = providerFor(key), probe = provider.reviewerProbe?.(args, root, home());
  if (!probe) return;
  const [cmd, ...rest] = argvOf(probe);
  const r = await exec(cmd, rest, { cwd: root, timeout: TIMEOUT }).catch((error) => ({ code: -1, stderr: String(error?.message ?? error) }));
  const said = (r.stdout ?? "").split(/\r?\n/).findLast((line) => line.startsWith(PROBE_MARK))?.slice(PROBE_MARK.length);
  if (r.code === 0 && said === "ok") return;
  const why = said && said !== "ok" ? said : (r.stderr ?? "").trim().split(/\r?\n/).at(-1) || `\`${provider.bin} sandbox\` did not answer`;
  throw Error(`${provider.short} did not open: its reviewer sandbox does not hold in ${root} (${why})`);
}
