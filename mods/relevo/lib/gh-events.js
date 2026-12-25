// Real-time GitHub PR event streaming via `gh event listen`, with graceful timeout and fallback classification; pure.

export const PR_EVENTS = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
];

// `gh event listen` exits 8 on --timeout expiry (normal: caller re-reads PR and optionally listens again).
export const EVENT_TIMEOUT_CODE = 8;
const UNSUPPORTED_RE = /unknown command|unknown flag|not found|requires.*scope|forbidden|403|404|unsupported/i;
const PR_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export function eventListenArgs(prUrl, { events = PR_EVENTS, timeout = "15m" } = {}) {
  if (!PR_URL_RE.test(String(prUrl ?? ""))) throw Error("Invalid GitHub PR URL");
  return ["event", "listen", "--resource", prUrl, "--event", events.join(","), "--timeout", String(timeout)];
}

export function parsePrEventOutput({ code = 0, stdout = "", stderr = "" } = {}) {
  if (code === EVENT_TIMEOUT_CODE) return { kind: "timeout", event: null, fallback: false };
  if (code !== 0) {
    return { kind: "error", event: null, fallback: UNSUPPORTED_RE.test(stderr), error: String(stderr ?? "").trim().split("\n")[0] || `exit ${code}` };
  }
  const line = String(stdout ?? "").split("\n").map((l) => l.trim()).find((l) => l.startsWith("{"));
  if (!line) return { kind: "empty", event: null, fallback: false };
  try {
    return { kind: "event", event: JSON.parse(line), fallback: false };
  } catch {
    return { kind: "event", event: { raw: line }, fallback: false };
  }
}
