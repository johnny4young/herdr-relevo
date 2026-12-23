// Tries a reviewer's sandbox and project config isolation from the panel (lib/reviewer-sandbox.js).
import { appHome, exec, home } from "herdr";
import { reviewerChecks } from "./lib/reviewer-sandbox.js";
import { nodeBin } from "./runtime-cli.js";

export const { reviewerRoot, checkReviewerSandbox } = reviewerChecks({ exec, home, appHome, nodeBin });
