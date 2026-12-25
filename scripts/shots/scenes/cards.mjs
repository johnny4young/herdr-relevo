// The cards that open beside a row, drawn as they are once open: a PR's, an agent's and an account's.
import { div } from "../kit.mjs";
import { v_flex } from "../base.mjs";

const PR = {
  repo: "acme/api-gateway", number: 142, title: "Rate limits for the public API, with a per-key budget and a burst allowance",
  author: { login: "dana" }, headRefName: "feat/rate-limits", baseRefName: "main", ci: "FAILURE", reviewDecision: "CHANGES_REQUESTED",
  additions: 412, deletions: 87, changedFiles: 14, updatedAt: new Date(Date.now() - 2 * 3600e3).toISOString(),
};

export default async function scene({ theme: t, load }) {
  const { hoverCard } = await load("mods/relevo/ui.js");
  const { prHover } = await load("mods/relevo/inbox-prs.js");
  const { agentCard } = await load("mods/relevo-agents/main.js");
  const { Sidebar } = await load("mods/relevo/sidebar.js");
  const { ACCOUNTS } = await load("mods/relevo/accounts.js");
  const now = Date.now() / 1000, w = (pct, inMin, pace) => ({ pct, resets: now + inMin * 60, pace });
  const open = (id, lines) => hoverCard(t, id, div(), lines, { side: "below" }).card;
  return {
    el: v_flex().size_full().p(16).gap(16).bg(t.background)
      .child(open("pr", prHover(t, PR)))
      .child(open("agent", agentCard(t, {
        name: "api-gateway", what: "writing #142", account: ACCOUNTS[0].label, cwd: "/home/demo/code/api-gateway", branch: "feat/rate-limits",
        pr: { number: 142, ci: "FAILURE" }, machine: null,
      })))
      .child(open("account", Sidebar.prototype.accountCard(t, ACCOUNTS[0], { updated: now - 120, h5: w(72, 95, 0.55), d7: w(41, 4 * 1440, 0.4) }))),
    width: 320, height: 420,
  };
}
