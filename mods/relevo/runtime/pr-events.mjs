// Real-time GitHub PR event waiter using `gh event listen`, falling back cleanly when unsupported.
import { eventListenArgs, parsePrEventOutput } from "../lib/gh-events.js";

export async function waitForPrEvent({ prUrl, timeout = "15m", exec }) {
  const args = eventListenArgs(prUrl, { timeout });
  const r = await exec("gh", args, { timeout: 930000 }).catch((error) => ({
    code: 1, stdout: "", stderr: String(error?.message ?? error),
  }));
  return parsePrEventOutput(r);
}
