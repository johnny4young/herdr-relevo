// Everything one setup needs: accounts, contexts, folders and skills. Copy to config.js and edit.

// Each Claude account: `launcher` is the shell command that starts it, `claudeDir` its
// CLAUDE_CONFIG_DIR under home, `bg`/`fg` its chip colors, `provider` its CLI (lib/providers.js; "claude" if unset).
// An account outside ~/.claude doesn't load its CLAUDE.md and rules; Settings > Health can share them.
export const ACCOUNTS = [
  { key: "personal", label: "Personal", letter: "P", launcher: "claude", claudeDir: ".claude", bg: "#c3e88d", fg: "#1e2030" },
  {
    key: "work", label: "Work", letter: "W", launcher: "CLAUDE_CONFIG_DIR=$HOME/.claude-work claude", claudeDir: ".claude-work",
    bg: "#82aaff", fg: "#1e2030",
  },
];

export const CODEX = { key: "codex", label: "Codex", letter: "X", launcher: "codex", bg: "#4fd6be", fg: "#1e2030" };
// false: Codex stays out of every account list and every default (runs, second opinions, deep reviews, handoffs).
export const USE_CODEX = true;

// Other CLIs with one login each (`provider` and `key` alike, lib/providers.js), added from Reviews; `on: false` turns one off.
export const OTHER_CLIS = [];
// The CLIs Reviews found and you turned down: it doesn't offer them again.
export const IGNORED_CLIS = [];

// The first context is the default. The others claim the repos whose GitHub owner is in `orgs`,
// and each gets a space folder with that key.
export const CONTEXTS = [
  { key: "personal", label: "Personal", account: "personal", color: "ansi2" },
  { key: "work", label: "Work", account: "work", color: "ansi4", orgs: ["your-org"] },
];

// Who takes over when the repo's account is out of quota, in order.
export const FALLBACK = ["personal", "work"];

// Clones live directly under this folder in home.
export const REPOS_ROOT = "code";

// Where Save patch and Save commits write, under home.
export const BACKUPS_ROOT = "relevo-backups";

// The slash commands the Inbox launches on a PR: a review, a CI fix and answering review comments.
export const SKILLS = { review: "review", fix: "fix-ci", comments: "address-comments" };

// What the quick replies menu offers to send an agent (⌥⌘S, or ↩ beside an agent).
export const REPLIES = ["Continue", "Tested and it works: commit and push", "Fix all of it"];

// Who reviews a PR in Deep review: an account ("repo" is the repo's own), its model (empty: the default) and effort.
// "opus" is Opus 5.6 since Claude Code 2.1.354. If your organization needs zero data retention and isn't confirmed for 5.6,
// use "claude-opus-5-5". Without an effort, 5.6 models start at medium.
export const DEEP_REVIEW = [
  { account: "repo", model: "opus", effort: "high" },
  { account: "repo", model: "sonnet", effort: "high" },
];

// "passive": local statusline snapshots + official CLI usage only (no Keychain/auth.json polling).
// "direct": opt-in polling of provider usage endpoints with each account's local login.
export const QUOTA_POLLING = "passive";

// "least-used": pick the alternate with the most quota left; "expiring-first": prefer the one whose weekly quota resets soonest;
// "wait-for-reset": stay on the repo's account and wait for reset.
export const QUOTA_STRATEGY = "least-used";

// Alerts while Herdr is behind another app. "herdr": Herdr's own notifications when it offers them, else terminal-notifier.
// "terminal-notifier" (macOS): always that, for when macOS doesn't allow Herdr's. If it isn't installed, alerts show
// through osascript and a click on one doesn't open the agent.
export const ALERTS_VIA = "herdr";

// GitHub users or orgs whose repos' open PRs by others show in Reviews, asked or not; "@me" is you, [] only review requests.
export const REVIEW_OWNERS = ["@me"];
