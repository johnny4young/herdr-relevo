// Reviews with every lane in use: an agent asking, a PR failing, an agent working, CI running and a PR ready to land. Demo data only.
import base from "./inbox-sel.mjs";

export default async function scene(ctx) {
  const { fake, cx, flush, load } = ctx;
  await base(ctx);
  const [asking] = fake.agents, [pane] = fake.panes, [terminal] = fake.terminals;
  const at = (space) => ({ address: "t3", pane: "p-t3", tab: "tb-t3", space: `sp-${space}`, space_name: space });
  fake.agents = [asking, { ...asking, ...at("docs"), status: "working", tab_name: "ABC-160 search" }];
  fake.panes = [pane, { ...pane, pane: "p-t3", terminal: "t3", cwd: "/home/demo/code/docs", branch: "feat/ABC-160-search", status: "working" }];
  fake.terminals = [terminal, { ...terminal, address: "t3", cwd: "/home/demo/code/docs" }];
  const answer = fake.exec, check = (state) => ({ nodes: [{ commit: { committedDate: new Date(Date.now() - 20 * 60000).toISOString(), statusCheckRollup: { state, contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } } }] });
  fake.exec = (cmd, args, options) => {
    const made = answer(cmd, args, options);
    if (cmd !== "gh" || args[0] !== "api" || args.join(" ").includes("review-requested")) return made;
    const doc = JSON.parse(made.stdout), mine = doc.data.viewer.pullRequests.nodes;
    const like = (name, number, title, over) => ({ ...mine[0], number, title, url: `https://github.com/acme/${name}/pull/${number}`, headRefName: `feat/${number}`,
      repository: { ...mine[0].repository, nameWithOwner: `acme/${name}` }, updatedAt: new Date(Date.now() - 12 * 60000).toISOString(), ...over });
    mine.splice(1, 1,
      like("docs", 64, "ABC-158 Search across versions", { commits: check("PENDING"), createdAt: new Date(Date.now() - 30 * 60000).toISOString() }),
      like("billing", 81, "ABC-155 Round invoices per line item", { commits: check("SUCCESS"), reviewDecision: "APPROVED" }));
    return { stdout: JSON.stringify(doc) };
  };
  const { Inbox } = await load("mods/relevo/inbox.js");
  const inbox = new Inbox();
  inbox.init({}, cx);
  await flush();
  return { el: inbox.render(cx), width: 380, height: 700 };
}
