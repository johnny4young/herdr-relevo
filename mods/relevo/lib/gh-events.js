// `gh event listen`: waits for one change of a PR on github.com instead of asking again and again. What it prints carries
// no detail, and it misses what happens before it attaches, so the caller reads the PR after it, and polls without it.
const STATE = "com.github.pull_request.state.changed.v1";
const CHECKS = "com.github.pull_request.check_suite.status.changed.v1";
export const LANDED_EVENTS = [STATE], CHECK_EVENTS = [STATE, CHECKS];
const TIMED_OUT = 8;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

// `exec` is the app's or the runtime's. Resolves to "event", "timeout", or null where gh can't listen (an older gh,
// another host, no permission).
export async function waitForPrEvent(exec, url, events, seconds) {
  if (!PR_URL.test(url)) return null;
  const r = await exec("gh", ["event", "listen", "--resource", url, "--event", events.join(","), "--timeout", `${seconds}s`],
    { timeout: (seconds + 15) * 1000 }).catch(() => null);
  if (r?.code === TIMED_OUT) return "timeout";
  return r?.code === 0 && r.stdout.trim().startsWith("{") ? "event" : null;
}
