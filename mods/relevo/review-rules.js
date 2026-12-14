// Loads opt-in approved repository review rules through the coordinator runtime; disabled when REVIEW_RULES_SOURCE is unset.
import * as config from "./config.js";
import { runtimeCommand } from "./runtime-cli.js";

export async function loadConfiguredReviewRules({ repo = null, root = null, source = config.REVIEW_RULES_SOURCE ?? null } = {}) {
  if (source == null || source === "") return [];
  try {
    const r = await runtimeCommand({
      action: "load-review-rules",
      source,
      ...(repo ? { repo } : {}),
      ...(root ? { root } : {}),
    });
    if (r.code !== 0) return [];
    const out = JSON.parse(r.stdout || "{}");
    return Array.isArray(out.result?.rules) ? out.result.rules : [];
  } catch {
    return [];
  }
}
