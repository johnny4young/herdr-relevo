// A test answers every PR query with the same whole PRs; this makes of it what GitHub gives each of the scan's queries:
// ids in the lists, and the PRs asked for by id. A PR without an id gets its URL as one.
export function prAnswer(args, answer) {
  const query = args.find((a) => a?.startsWith?.("query="));
  if (args[1] !== "graphql" || !query || !answer?.stdout) return answer;
  let body;
  try { body = JSON.parse(answer.stdout); } catch { return answer; }
  const { viewer, search, contributed } = body?.data ?? {};
  if (!viewer) return answer;
  const withId = (block, more = {}) => (block?.nodes ?? []).map((p) => (p.url ? { ...more, ...p, id: p.id ?? p.url } : p));
  const open = [viewer.pullRequests, search, contributed].flatMap((b) => withId(b, { state: "OPEN" })), merged = withId(viewer.merged, { state: "MERGED" });
  const ids = /nodes\(ids: (\[.*?\])\)/.exec(query);
  const data = ids ? { nodes: JSON.parse(ids[1]).map((id) => [...merged, ...open].find((p) => p.id === id) ?? null) } : {
    ...body.data, viewer: { ...viewer, pullRequests: { ...viewer.pullRequests, nodes: withId(viewer.pullRequests) } },
    ...(search ? { search: { ...search, nodes: withId(search) } } : {}), ...(contributed ? { contributed: { ...contributed, nodes: withId(contributed) } } : {}),
  };
  return { ...answer, stdout: JSON.stringify({ ...body, data }) };
}
