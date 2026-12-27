// One menu or dialog with demo data: OVERLAY names it (see OVERLAYS), default file-menu. MENU_AT=<row id> draws a menu with the arrows on that row.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = "/home/demo/code/api-gateway";
const PR = { repo: "acme/api-gateway", number: 142, url: "https://github.com/acme/api-gateway/pull/142", title: "Rate limits for the public API", headRefName: "feat/rate-limits", headRefOid: "4f1c2a9" };

// name: [module, export, props, width, height]
export const OVERLAYS = {
  "file-menu": ["mods/relevo-files/actions.js", "FileMenu", { role: "menu", root: ROOT, path: "src/limiter/clock.ts", local: true }, 210, 260],
  "name-dialog": ["mods/relevo-files/actions.js", "NameDialog", { role: "name", mode: "rename", root: ROOT, path: "src/limiter/clock.ts" }, 380, 120],
  "folder-menu": ["mods/relevo-spaces/main.js", "default", { folderMenu: "work" }, 200, 160],
  "folder-editor": ["mods/relevo-spaces/main.js", "default", { editFolder: null }, 460, 330],
  "sort-menu": ["mods/relevo-agents/main.js", "default", { sortMenu: true }, 200, 140],
  "account-menu": ["mods/relevo/account-menu.js", "AccountMenu", { role: "account-menu", pr: PR, skill: "fix" }, 360, 380],
  "checkout-menu": ["mods/relevo/panelbar.js", "CheckoutMenu", { role: "checkout-menu", top: ROOT, list: [{ path: ROOT, branch: "main" }, { path: `${ROOT}-cache`, branch: "fix/cache-auth" }] }, 320, 220],
  "find-file": ["mods/relevo/panelbar.js", "FileFinder", { role: "find-file", root: ROOT }, 640, 460],
  handoff: ["mods/relevo/handoff.js", "Handoff", { role: "handoff", terminal: "t1", tab: "api-gateway" }, 420, 220],
  replies: ["mods/relevo/replies.js", "QuickReplies", { role: "quick-replies", terminal: "t1", name: "api-gateway" }, 420, 300],
  sessions: ["mods/relevo/sessions.js", "SessionFinder", { role: "sessions", top: ROOT }, 760, 460],
  week: ["mods/relevo/week.js", "LedgerWeek", { role: "ledger-week" }, 720, 460],
  usage: ["mods/relevo/usage.js", "UsageDialog", { role: "usage" }, 880, 620],
  settings: ["mods/relevo/settings.js", "Settings", { role: "settings" }, 760, 620],
  "settings-instructions": ["mods/relevo/settings.js", "Settings", { role: "settings" }, 760, 620],
  dispatch: ["mods/relevo/dispatch.js", "Dispatch", { role: "dispatch" }, 580, 520],
  "deep-review": ["mods/relevo/deep-review-dialog.js", "DeepReviewDialog", { role: "deep-review", pr: PR, folder: ROOT }, 620, 300],
  "account-status": ["mods/relevo/account-status.js", "AccountStatus", { role: "account-status", detail: true }, 440, 480],
  "goal-editor": ["mods/relevo/goals-editor.js", "GoalEditor", { role: "goal-editor", newRun: true }, 620, 320],
};

export default async function scene({ fake, cx, flush, load, repo }) {
  const name = process.env.OVERLAY ?? "file-menu", entry = OVERLAYS[name];
  if (!entry) throw new Error(`overlays: no overlay named ${name}; one of ${Object.keys(OVERLAYS).join(", ")}`);
  const [file, exported, props, width, height] = entry;
  fake.props = { overlay: "shot", ...props };
  fake.stored["space-folders"] = { list: [{ id: "work", name: "Work", color: "blue", path: "/home/demo/code" }], of: {} };
  if (name === "dispatch") {
    fake.spaces = ["api-gateway", "web-app", "docs-site", "billing"].map((repo, i) => ({ id: `s${i}`, name: repo, folder: `/home/demo/code/${repo}`, machine: null }));
    fake.agents = [{ address: "t9", status: "working", cwd: "/home/demo/code/billing" }];
    fake.stored["relevo.clonePRs"] = { "/home/demo/code/api-gateway": { repo: "acme/api-gateway", open: 2 }, "/home/demo/code/web-app": { repo: "acme/web-app", open: 1 } };
  }
  fake.exec = (cmd, args) => {
    if (cmd === "git" && args.includes("worktree")) {
      return { stdout: `worktree ${ROOT}\nHEAD 1111111\nbranch refs/heads/main\n\nworktree ${ROOT}-cache\nHEAD 2222222\nbranch refs/heads/fix/cache-auth\n` };
    }
    if (cmd === "git" && args.includes("ls-files")) {
      return { stdout: ["src/limiter/clock.ts", "src/limiter/bucket.ts", "test/ratelimit.test.ts", "README.md"].join("\0") };
    }
    if ((name === "settings" || name === "settings-instructions") && /cli\.mjs$/.test(args?.[0] ?? "")) {
      const payload = JSON.parse(args.at(-1));
      if (payload.action === "check-claude-instructions") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              hasGlobal: true,
              global: { claudeMd: true, rules: true },
              accounts: [
                {
                  key: "work",
                  label: "Work Engineering",
                  claudeDir: ".claude-work",
                  displayDir: "~/.claude-work",
                  claudeMd: "missing-import",
                  rules: "missing",
                  ok: false,
                  canApply: true,
                  changes: [
                    { kind: "prepend-import", summary: "Back up ~/.claude-work/CLAUDE.md and prepend @~/.claude/CLAUDE.md" },
                    { kind: "link-rules", summary: "Link ~/.claude-work/rules -> ~/.claude/rules" },
                  ],
                  kept: [],
                  dismissed: false,
                },
              ],
            },
          }),
        };
      }
    }
    return null;
  };
  // The repo's own bindings, so a row shows the key a new install gets.
  fake.files["/home/demo/.config/herdr-app/keys.json"] = readFileSync(join(repo, "keys.json"), "utf8");
  await (await load("mods/relevo/ui.js")).loadKeys();
  const View = (await load(file))[exported], view = new View();
  await view.init?.(fake.props, cx);
  await flush();
  if (name === "settings-instructions") view.toggleInstructionPreview("work", cx);
  if (process.env.MENU_AT) (view.part ?? view).menuAt = process.env.MENU_AT;
  return { el: view.render(cx), width, height };
}
