// The Inbox's GitHub query and what it makes of the answer; pure, so the tests can feed it fixtures.

const ROLLUP = "statusCheckRollup { state contexts(first: 50) { pageInfo { hasNextPage } nodes { ... on CheckRun { name status conclusion startedAt completedAt checkSuite { app { slug } workflowRun { event workflow { id name } } } } ... on StatusContext { context state } } } }";

const MINE_FIELDS = `id number title url isDraft createdAt updatedAt reviewDecision headRefName baseRefName isCrossRepository headRefOid additions deletions changedFiles mergeable mergeStateStatus isMergeQueueEnabled
    autoMergeRequest { enabledAt }
    repository { nameWithOwner defaultBranchRef { name } viewerDefaultMergeMethod squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed autoMergeAllowed }
    labels(first: 50) { nodes { name } }
    commits(last: 1) { nodes { commit { committedDate ${ROLLUP} } } }
    reviews(last: 10) { nodes { author { login } state submittedAt } }
    reviewThreads(first: 50) { pageInfo { hasNextPage } nodes { isResolved } }`;
// What a Land Train also reads before it merges: what others said on the PR.
const SAID = `comments(last: 50) { nodes { viewerDidAuthor createdAt } }
    said: reviews(last: 50) { nodes { viewerDidAuthor state submittedAt } }`;

// GitHub takes seconds for every PR's checks and reviews, so a scan first asks what each PR is at, and then for the whole
// of those that changed.
const SIGNS = `id updatedAt headRefOid commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    reviewThreads(first: 50) { nodes { isResolved } }`;

export const MINE_MAX = 30;
export const mineQuery = () => `query {
  viewer { login pullRequests(states: OPEN, first: ${MINE_MAX}, orderBy: {field: UPDATED_AT, direction: DESC}) {
    pageInfo { hasNextPage } nodes { ${SIGNS} mergeable mergeStateStatus reviewDecision autoMergeRequest { enabledAt } } } }
}`;

const OTHER_FIELDS = `id number title url isDraft createdAt updatedAt headRefName baseRefName isCrossRepository headRefOid additions deletions changedFiles author { login __typename } repository { nameWithOwner }
      commits(last: 1) { nodes { commit { committedDate ${ROLLUP} } } }
      reviewThreads(first: 50) { nodes { isResolved } }
      reviews(last: 10) { nodes { author { login } state submittedAt } }
      comments(last: 20) { nodes { author { login } createdAt } }`;

export const OWNER = /^(@me|[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))$/;

// Contributors to the owners' repos rarely ask for a review; bots crowd that search, so it reads more than it keeps.
export const othersQuery = (owners = ["@me"]) => `query {
  search(query: "is:open is:pr review-requested:@me archived:false", type: ISSUE, first: 20) { pageInfo { hasNextPage } nodes {
    ... on PullRequest { ${SIGNS} } } }${owners.length ? `
  contributed: search(query: "is:open is:pr ${owners.map((o) => `user:${o}`).join(" ")} -author:@me archived:false sort:updated-desc", type: ISSUE, first: 50) { pageInfo { hasNextPage } nodes {
    ... on PullRequest { ${SIGNS} author { __typename } } } }` : ""}
}`;

// GitHub gives a query about 10 s, and one of your PRs in full costs about 0.2 s.
export const DETAILS = 10;
const DETAIL_FIELDS = { mine: MINE_FIELDS, train: `state ${MINE_FIELDS} ${SAID}`, others: OTHER_FIELDS, gone: "id state url number headRefName isCrossRepository mergedAt repository { nameWithOwner }" };
export const detailsQuery = (kind, ids) => `query {
  nodes(ids: ${JSON.stringify(ids)}) { ... on PullRequest { ${DETAIL_FIELDS[kind]} } }
}`;

// A PR is read whole again when its signs change, while its checks run (they finish one by one under one state), and now
// and then, for what the signs don't tell.
export const DETAIL_FOR = 600000;
export const signOf = (p) => JSON.stringify([p.updatedAt, p.headRefOid, p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
  unresolved(p), p.mergeable, p.mergeStateStatus, p.reviewDecision, Boolean(p.autoMergeRequest)]);
const RUNNING = new Set(["PENDING", "EXPECTED"]);
export function staleDetails(light, kept, now = Date.now()) {
  return light.filter((p) => {
    const k = kept.get(p.id);
    return !k || k.sign !== signOf(p) || now - k.at >= DETAIL_FOR || RUNNING.has(p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state);
  }).map((p) => p.id);
}

const listed = (block) => (block?.nodes ?? []).filter((p) => p?.id);
export const minePRs = (mine) => listed(mine?.viewer?.pullRequests);
export const otherPRs = (others) => [...new Map([...listed(others?.search), ...listed(others?.contributed).filter((p) => p.author?.__typename !== "Bot")]
  .map((p) => [p.id, p])).values()];

// Both light answers with each PR in full, in the one shape the mappers read. `gone`: what left your open list.
export function joinPRs(mine, others, full, gone = []) {
  const whole = (block) => ({ nodes: listed(block).map((p) => full.get(p.id)).filter(Boolean) });
  return {
    viewer: { login: mine?.viewer?.login, merged: { nodes: gone.filter((p) => p?.state === "MERGED") }, pullRequests: whole(mine?.viewer?.pullRequests) },
    search: whole(others?.search),
    contributed: whole(others?.contributed),
    truncated: Boolean(mine?.viewer?.pullRequests?.pageInfo?.hasNextPage || others?.search?.pageInfo?.hasNextPage || others?.contributed?.pageInfo?.hasNextPage),
  };
}

export const RECENT = 45 * 86400;
export const seconds = (iso) => Date.parse(iso) / 1000;
export const recent = (pr) => Date.now() / 1000 - seconds(pr.updatedAt) < RECENT;
export const unresolved = (pr) => (pr.reviewThreads?.nodes ?? []).filter((n) => !n.isResolved).length;

const newest = (x, y) => seconds(y.updatedAt) - seconds(x.updatedAt);

const NOT_RED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED", "CANCELLED", "PENDING", "EXPECTED"]);

// Accept partial GraphQL data when the only errors are missing read access to optional checkSuite/workflowRun metadata.
const OPTIONAL_CHECK_FIELDS = new Set(["checkSuite", "workflowRun", "workflow"]);
export function parseGraphqlResponse(stdout, code = 0) {
  let body;
  try {
    body = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!body?.data) return null;
  if (code === 0) return { data: body.data };
  const errs = Array.isArray(body.errors) ? body.errors : [];
  if (errs.length && errs.every((e) => Array.isArray(e?.path) && e.path.some((seg) => OPTIONAL_CHECK_FIELDS.has(seg)))) {
    return { data: body.data };
  }
  return null;
}

// The app, workflow and job behind a check run; null when GitHub withheld an Actions run's workflow, since then nothing says
// that two jobs of one name belong together.
function checkKey(n) {
  const suite = n.checkSuite, run = suite?.workflowRun;
  if (!n.name || (suite?.app?.slug === "github-actions" && !run)) return null;
  return JSON.stringify([suite?.app?.slug ?? "", run?.workflow?.id ?? run?.workflow?.name ?? "", n.name]);
}

// An unstarted active run is newest; a run cancelled in the queue has only completedAt.
function startOf(n) {
  const ts = n.startedAt || n.completedAt;
  if (!ts) return n.status === "COMPLETED" ? -Infinity : Infinity;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? -Infinity : ms;
}

// A rerun leaves the runs it replaced in the rollup; like GitHub's page, drop them. A failure only yields to a newer run of
// the same event; a cancelled run also yields to another event's, since concurrency cancels push in favour of pull_request.
function latestRuns(nodes) {
  const runs = nodes.filter(Boolean).map((node) => ({
    node, key: checkKey(node), event: node.checkSuite?.workflowRun?.event ?? "", at: startOf(node), cancelled: node.conclusion === "CANCELLED",
  }));
  const replaces = (b, j, a, i) => b.key === a.key && (b.event === a.event || a.cancelled)
    && (b.at > a.at || (b.at === a.at && a.cancelled && (!b.cancelled || j > i)));
  return runs.filter((a, i) => !a.key || !runs.some((b, j) => replaces(b, j, a, i))).map((r) => r.node);
}

// Each check of the last commit, in GitHub's order: { name, state: ok | bad | run | cancel }.
const CHECK_OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]), CHECK_BAD = new Set(["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);
export function checksOf(p) {
  const nodes = latestRuns(p.commits?.nodes[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []);
  return nodes.map((n) => {
    const name = n.name ?? n.context ?? "check", end = n.conclusion ?? (n.status && n.status !== "COMPLETED" ? null : n.state);
    const state = CHECK_OK.has(end) ? "ok" : CHECK_BAD.has(end) ? "bad" : end === "CANCELLED" ? "cancel" : "run";
    return { name, state };
  });
}

export const checksCut = (p) => Boolean(p.commits?.nodes[0]?.commit?.statusCheckRollup?.contexts?.pageInfo?.hasNextPage);

// GitHub rolls a cancelled check up as FAILURE, and counts the runs a rerun replaced. Anything else, or a list cut short, stays red.
export function ciOf(p) {
  const rollup = p.commits?.nodes[0]?.commit?.statusCheckRollup, state = rollup?.state ?? null;
  const nodes = rollup?.contexts?.nodes;
  if (state !== "FAILURE" || !nodes || nodes.includes(null) || rollup.contexts.pageInfo?.hasNextPage) return state;
  const latest = latestRuns(nodes);
  const ends = latest.map((n) => (n.status && n.status !== "COMPLETED" ? "PENDING" : n.conclusion ?? n.state)).filter(Boolean);
  if (latest.length < nodes.length && ends.length && ends.every((s) => CHECK_OK.has(s))) return "SUCCESS";
  if (ends.includes("PENDING") && ends.every((s) => NOT_RED.has(s))) return "PENDING";
  return ends.includes("CANCELLED") && ends.every((s) => NOT_RED.has(s)) ? "CANCELLED" : state;
}

const RETRIED = new Set(["CANCELLED", "FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"]);

// The Actions runs behind the cancelled or failed checks of `gh pr checks --json state,link`.
export function cancelledRuns(checks, states = RETRIED) {
  const ids = checks.filter((c) => states.has(c.state)).map((c) => /\/actions\/runs\/(\d+)/.exec(c.link ?? "")?.[1]);
  return [...new Set(ids.filter(Boolean))];
}

// Replying to a thread on your own PR files a review of yours, which is not someone reviewing it.
const reviewedBy = (p, me) => (p.reviews?.nodes ?? []).some((r) => r.state !== "PENDING" && r.author?.login !== me);

// Your open PRs that need something: failing CI, changes requested, new reviews or open threads.
// A PR opened in the last day stays in sight even when it only waits for the merge.
export const NEW_FOR = 86400;

export function mapMine(data, now = Date.now() / 1000) {
  const me = data.viewer.login;
  const list = data.viewer.pullRequests.nodes.filter((p) => !p.isDraft).map((p) => {
    const last = p.commits.nodes[0]?.commit, ci = ciOf(p);
    const threads = unresolved(p);
    const since = last ? seconds(last.committedDate) : 0;
    // A comment-only review with every thread resolved (a bot's "no issues found") asks nothing of you.
    const reviewers = [...new Set(p.reviews.nodes
      .filter((v) => v.author?.login !== me && v.state !== "APPROVED" && v.state !== "PENDING" && seconds(v.submittedAt) > since)
      .filter((v) => v.state !== "COMMENTED" || threads > 0)
      .map((v) => v.author?.login?.replace(/-pull-request-reviewer$/, "").replace(/\[bot\]$/, "") ?? "someone"))];
    const reasons = [], skills = [];
    if (ci === "FAILURE" || ci === "ERROR") {
      reasons.push("CI failing");
      skills.push("fix");
    }
    if (ci === "CANCELLED") reasons.push("CI cancelled");
    if (p.mergeable === "CONFLICTING") {
      reasons.push("merge conflict");
      skills.unshift("conflicts");
    }
    if (p.mergeStateStatus === "BEHIND") reasons.push("behind its base");
    if (p.reviewDecision === "CHANGES_REQUESTED") reasons.push("changes requested");
    if (reviewers.length) reasons.push(`review from ${reviewers.join(", ")}`);
    if (p.reviewDecision === "CHANGES_REQUESTED" || reviewers.length || threads) skills.push("comments");
    const fresh = !reasons.length && !threads && now - seconds(p.createdAt) < NEW_FOR;
    if (fresh) {
      reasons.push(ci === "SUCCESS" ? (p.reviewDecision === "APPROVED" ? "approved, CI passed" : "CI passed")
        : ci === "PENDING" || ci === "EXPECTED" ? "CI running" : "open");
    }
    return { ...p, repo: p.repository.nameWithOwner, reasons, skills, threads, fresh, hot: skills.includes("fix"), reviewed: reviewedBy(p, me) };
  }).filter((p) => p.reasons.length || p.threads);
  return list.sort(newest);
}

// Your drafts, to mark ready for review.
export function mapDrafts(data) {
  return data.viewer.pullRequests.nodes.filter((p) => p.isDraft)
    .map((p) => ({ ...p, repo: p.repository.nameWithOwner, reasons: ["draft"], skills: [], threads: unresolved(p), hot: false, reviewed: reviewedBy(p, data.viewer.login) }))
    .sort(newest);
}

// Your open PRs with nothing left but the merge: CI green, no changes asked, no open threads, no conflicts. One its branch's
// rules still block stays here, so it keeps its row and Land when ready; prTurn puts it among those waiting on others.
export function mapReady(data) {
  return data.viewer.pullRequests.nodes.filter((p) => !p.isDraft && ciOf(p) === "SUCCESS"
    && p.reviewDecision !== "CHANGES_REQUESTED" && !unresolved(p)
    && p.mergeable !== "CONFLICTING" && p.mergeStateStatus !== "DIRTY" && p.mergeStateStatus !== "BEHIND")
    .map((p) => ({
      ...p, repo: p.repository.nameWithOwner, skills: [], threads: 0, hot: false,
      reasons: [p.reviewDecision === "APPROVED" ? "approved, CI passed" : "CI passed"],
    }))
    .sort(newest);
}

// How you last answered a PR since its last push: a review's state, or "COMMENTED" for a comment in its conversation.
export function answerOf(p, me) {
  const since = seconds(p.commits?.nodes[0]?.commit?.committedDate ?? 0) || 0;
  const reviews = (p.reviews?.nodes ?? []).filter((r) => r.author?.login === me && r.state !== "PENDING").map((r) => ({ state: r.state, at: seconds(r.submittedAt) }));
  const comments = (p.comments?.nodes ?? []).filter((c) => c.author?.login === me).map((c) => ({ state: "COMMENTED", at: seconds(c.createdAt) }));
  return [...reviews, ...comments].filter((a) => a.at >= since).sort((a, b) => b.at - a.at)[0]?.state ?? null;
}

const contributed = (data) => (data.contributed?.nodes ?? []).filter((p) => p.url && !p.isDraft && p.author?.__typename !== "Bot");

// A person's PR on a repo of yours, until you answer it; a push after your answer brings it back.
export function contributedPRs(data) {
  return contributed(data).filter((p) => !answerOf(p, data.viewer?.login));
}

// The ones you answered, waiting on their author: they stay in sight under Waiting on others.
export function mapAnswered(data) {
  const me = data.viewer?.login;
  return contributed(data).map((p) => ({ ...p, answer: answerOf(p, me) })).filter((p) => p.answer)
    .map((p) => ({ ...p, repo: p.repository.nameWithOwner, skills: ["review"], threads: unresolved(p), untrusted: p.isCrossRepository, unasked: true }))
    .sort(newest);
}

export function mapRequested(data) {
  const asked = new Set(data.search.nodes.map((p) => p.url));
  const unasked = contributedPRs(data).filter((p) => !asked.has(p.url)).map((p) => ({ ...p, unasked: true }));
  const list = [...data.search.nodes.filter((p) => p.url), ...unasked].map((p) => ({
    ...p, repo: p.repository.nameWithOwner, skills: ["review"], threads: unresolved(p), untrusted: p.isCrossRepository,
  }));
  return list.sort(newest);
}

// Every open PR of yours or asking your review, drafts and quiet ones too: an agent's row shows any of them.
export function openPRs(data) {
  const seen = new Map();
  for (const p of [...data.viewer.pullRequests.nodes, ...data.search.nodes.filter((x) => x.url), ...contributedPRs(data)]) {
    if (!seen.has(p.url)) seen.set(p.url, { ...p, repo: p.repository.nameWithOwner, ci: ciOf(p) });
  }
  return [...seen.values()];
}

// Shared: each agent's PR by terminal address.
export const AGENT_PRS = "relevo.agentPRs";

const sameRepo = (pr, place) => pr.repo.toLowerCase() === place.repo?.toLowerCase();
const localName = (pr) => (pr.isCrossRepository ? `pr-${pr.number}` : pr.headRefName);

// An agent at work that may touch this PR: `on` when its folder is at the PR's branch or commit, or on the PR's base
// (`on: false`), where one that merges several PRs works. An agent on another branch says nothing.
export function agentOnPR(pr, places, statusOf) {
  const near = places.filter((p) => p.repo && sameRepo(pr, p) && ["working", "blocked"].includes(statusOf(p.address)));
  const own = near.find((p) => (p.head && p.head === pr.headRefOid) || (p.branch && p.branch === localName(pr)));
  if (own) return { address: own.address, on: true };
  const base = pr.baseRefName && near.find((p) => p.branch === pr.baseRefName && statusOf(p.address) === "working");
  return base ? { address: base.address, on: false } : null;
}

// Each agent's PR: the one it was started for, else the one at its commit (a review's branch has its own name),
// else the one for its branch, in its repo.
export function agentPRs(places, started, prs) {
  const row = (p) => ({ number: p.number, url: p.url, ...(p.baseRefName ? { base: p.baseRefName } : {}), ci: p.ci, add: p.additions ?? 0, del: p.deletions ?? 0 });
  const byUrl = new Map(prs.map((p) => [p.url, p]));
  const out = {};
  for (const place of places) {
    const { address, repo, branch, head } = place;
    if (!repo) continue;
    const mine = prs.filter((x) => sameRepo(x, place));
    const p = (head && mine.find((x) => x.headRefOid === head)) || (branch && mine.find((x) => localName(x) === branch));
    if (p) out[address] = row(p);
  }
  for (const [url, agent] of Object.entries(started ?? {})) {
    if (byUrl.has(url)) out[agent.address] = row(byUrl.get(url));
  }
  return out;
}

// The merged PR of each of this repo's branches; a fork's branch named like one of yours says nothing about yours.
// With `from`, PRs merged upstream: only those sent from that owner's fork count.
// gh lists the newest first, so a reused name keeps its last merge.
export function mergedByHead(prs, from = null) {
  const out = new Map();
  const ours = from ? (x) => x.isCrossRepository && x.headRepositoryOwner?.login === from : (x) => !x.isCrossRepository;
  for (const p of prs.filter(ours)) {
    if (!out.has(p.headRefName)) out.set(p.headRefName, { number: p.number ?? null, mergedAt: p.mergedAt ? seconds(p.mergedAt) : null });
  }
  return out;
}

const RED = new Set(["FAILURE", "ERROR"]);

const nameOf = (p) => `${p.repository.nameWithOwner.split("/")[1]} #${p.number}`;

// What changed on your open PRs since the last look; the first look sets the baseline and says nothing.
// Drafts only count for merges: one that left the open list and shows among the merged ones.
export function prChanges(before, data, at = Date.now() / 1000) {
  const now = new Map(), events = [];
  for (const p of data.viewer.pullRequests.nodes) {
    const state = { ci: ciOf(p), threads: unresolved(p), decision: p.reviewDecision ?? null, draft: Boolean(p.isDraft), head: p.headRefOid ?? null };
    now.set(p.url, state);
    const was = before?.get(p.url);
    if (!was || state.draft || was.draft) continue;
    const name = nameOf(p), base = { url: p.url, repo: p.repository.nameWithOwner, at };
    const newCommitFailed = Boolean(state.head && was.head && state.head !== was.head);
    if (RED.has(state.ci) && (!RED.has(was.ci) || newCommitFailed)) events.push({ ...base, kind: "ci-failed", title: `CI failed · ${name}` });
    if (state.ci === "SUCCESS" && was.ci !== "SUCCESS") events.push({ ...base, kind: "ci-passed", title: `CI passed · ${name}` });
    if (state.threads > was.threads) {
      const n = state.threads - was.threads;
      events.push({ ...base, kind: "threads", title: `${n} new review ${n === 1 ? "thread" : "threads"} · ${name}` });
    }
    if (state.decision !== was.decision && state.decision === "APPROVED") events.push({ ...base, kind: "approved", title: `Approved · ${name}` });
    if (state.decision !== was.decision && state.decision === "CHANGES_REQUESTED") {
      events.push({ ...base, kind: "changes", title: `Changes requested · ${name}` });
    }
  }
  for (const p of data.viewer.merged?.nodes ?? []) {
    if (!before?.has(p.url) || now.has(p.url)) continue;
    events.push({
      url: p.url, repo: p.repository.nameWithOwner, kind: "merged", title: `Merged · ${nameOf(p)}`, at: p.mergedAt ? seconds(p.mergedAt) : at,
      head: p.isCrossRepository ? null : p.headRefName,
    });
  }
  return { state: now, events: before ? events : [] };
}
