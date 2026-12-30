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
// Optional: replace CODEX above with CODEX_ACCOUNTS when you keep separate Codex accounts for different purposes
// (for example, personal and work — not for quota pooling). `home` is the CODEX_HOME folder relative to `$HOME`
// (default ".codex"); declare `home` explicitly whenever `launcher` is a
// shell alias, function, or wrapper script, or sets CODEX_HOME to an absolute path.
// export const CODEX_ACCOUNTS = [
//   { key: "codex-personal", label: "Codex Personal", letter: "X", launcher: "codex", home: ".codex", bg: "#4fd6be", fg: "#1e2030" },
//   { key: "codex-work", label: "Codex Work", letter: "W", launcher: "codex -p work", home: ".codex-work", bg: "#7aa2f7", fg: "#1e2030" },
// ];
// false: Codex stays out of every account list and every default (runs, second opinions, deep reviews, handoffs).
export const USE_CODEX = true;

// Other CLIs with one login each (`provider` and `key` alike, lib/providers.js), added from Reviews; `on: false` turns one off.
export const OTHER_CLIS = [];
// The CLIs Reviews found and you turned down: it doesn't offer them again.
export const IGNORED_CLIS = [];

// The first context is the default. The others claim the repos whose GitHub owner is in `orgs`,
// and each gets a space folder with that key. With CODEX_ACCOUNTS, an optional `codexAccount` pins that context's Codex account.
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

// Optional per-repo Run hooks (trusted local config only).
// `branchPattern` matches exact path, "owner/repo", folder name, or "*".
// `setupCommand` and `acceptCommand` run only for "owner/repo" or exact absolute-path keys (never "*" or bare folder names).
// export const REPO_RUNS = {
//   "your-org/your-repo": { branchPattern: "feat/{slug}", setupCommand: "npm ci", acceptCommand: "npm test" },
// };

// Optional, with GLANCE_ENABLED = true: Glance shows the command Codex waits to approve and lets a client answer it (y / esc).
// The command can contain paths, tokens or private data, and it goes to every client holding the Glance token.
// WARNING: any local process that can reach the port can approve, including a Codex agent with sandbox network
// access (it can read the token). Keep this off whenever Codex agents run with network on.
// export const GLANCE_CODEX_APPROVALS = true;

// Optional opt-in source of approved repository review rules for Deep review and Second opinion (strictly read-only data).
// Unset or null disables it with zero disk or network reads. Accepts a local path ("~/rules.md" or "/path/rules.json"),
// a GitHub shorthand ("owner/repo:path/to/rules.json"), or { repo: "owner/repo", path: "rules.md", ref: "main" }.
// export const REVIEW_RULES_SOURCE = null;

// Optional: PR labels watched by automated agents (warn and ask to confirm before Fix with a run).
// Setting this replaces the default ["claude-pr-steward-watching"]; include it to keep it, or set [] to disable.
// export const FIX_AGENT_LABELS = ["claude-pr-steward-watching"];

// Optional: how Claude-to-Claude handoffs handle Claude Code's account-switch confirmation prompt.
// "ask": let Claude Code ask in the new tab (default until you choose); "skip": pass CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1.
// export const HANDOFF_ACCOUNT_DIALOG = "ask";
