// Loads opt-in approved repository review rules through the coordinator runtime; disabled when REVIEW_RULES_SOURCE is unset.
import * as config from "./config.js";
import { runtimeCommand } from "./runtime-cli.js";
import { reviewRulesNote } from "./lib/review-rules.js";

// { rules, note, error }: `note` adds what was left out to `error`; a review starts either way. `problem`: the
// file has a code block left open, or gave no rules and not only because they are for other repositories.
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
    const { rules, omitted, unclosed, error = null } = out.result;
    return { rules, note: reviewRulesNote(out.result), error, ...(unclosed || (!error && !rules.length && !omitted?.scope) ? { problem: true } : {}) };
  } catch (error) {
    const message = `could not be loaded: ${String(error?.message ?? error).trim().slice(0, 200)}`;
    return { rules: [], note: message, error: message };
  }
}
