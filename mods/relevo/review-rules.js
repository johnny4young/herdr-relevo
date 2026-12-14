// Loads opt-in approved repository review rules through the coordinator runtime; disabled when REVIEW_RULES_SOURCE is unset.
import * as config from "./config.js";
import { runtimeCommand } from "./runtime-cli.js";
import { reviewRulesNote } from "./lib/review-rules.js";

// { rules, note, error }: `note` adds what was left out to `error`; a review starts either way.
export async function loadConfiguredReviewRules({ repo = null, root = null, source = config.REVIEW_RULES_SOURCE ?? null } = {}) {
  if (source == null || source === "") return { rules: [], note: "", error: null };
  try {
    const r = await runtimeCommand({
      action: "load-review-rules",
      source,
      ...(repo ? { repo } : {}),
      ...(root ? { root } : {}),
    });
    const out = JSON.parse(r.stdout || "{}");
    if (r.code !== 0 || out.error || !Array.isArray(out.result?.rules)) throw Error(out.error || r.stderr || "the runs coordinator did not answer");
    return { rules: out.result.rules, note: reviewRulesNote(out.result), error: out.result.error ?? null };
  } catch (error) {
    const message = `could not be loaded: ${String(error?.message ?? error).trim().slice(0, 200)}`;
    return { rules: [], note: message, error: message };
  }
}
