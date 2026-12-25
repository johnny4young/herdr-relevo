// Lands the PRs of a train one by one, in a process of its own: a train outlives Reviews, and exec's 10 minutes.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readRegularJson, updateLocked } from './store.mjs';
import { detailsQuery } from '../lib/github.js';
import { mergeFlag } from '../lib/land.js';
import { CHECK_EVENTS, waitForPrEvent } from '../lib/gh-events.js';
import { TRAINS_FILE, expectedChecks, isBranchUpdate, nextStep, stalled } from '../lib/land-train.js';

const POLL_MS = 20000, EVENT_S = 60, SETTLE_MS = 3000;
// Per PR: its checks can take an hour, and a base others merge to moves more than once.
const WAIT_MS = 2 * 3600e3, MAX_UPDATES = 5, MAX_MISSES = 5;
const KEPT = 86400;
const REPO = /^[\w.-]+\/[\w.-]+$/, OID = /^[0-9a-f]{40}$/, NODE_ID = /^[\w=-]+$/;

const trainsFile = (home) => path.join(home, TRAINS_FILE);
export function readTrains(home) {
  const read = readRegularJson(trainsFile(home));
  return read.status === 'ok' ? read.data : {};
}
const nowSeconds = () => Math.round(Date.now() / 1000);

// Saves the confirmed train and starts its runner. Only what the person saw goes in: the PRs, their order and heads.
export async function startTrain({ home, payload, launch }) {
  const { id, repo, base, prs } = payload;
  const valid = /^[\w-]{1,40}$/.test(id ?? '') && REPO.test(repo ?? '') && typeof base === 'string' && base && Array.isArray(prs) && prs.length > 1
    && prs.every((p) => NODE_ID.test(p.id ?? '') && Number.isSafeInteger(p.number) && OID.test(p.head ?? ''));
  if (!valid) throw Error('A Land Train needs a repository and two or more pull requests');
  const at = nowSeconds();
  const train = { id, repo, base, status: 'running', at, updatedAt: at,
    cars: prs.map((p) => ({ id: p.id, number: p.number, title: String(p.title ?? '').slice(0, 200), url: `https://github.com/${repo}/pull/${p.number}`, head: p.head, status: 'queued', note: null })) };
  updateLocked(trainsFile(home), (all) => {
    const same = Object.values(all).filter((x) => x.repo === repo && x.status === 'running');
    if (same.some((x) => !stalled(x))) throw Error(`A Land Train is already running in ${repo}`);
    // One whose process ended could wake with the machine: without its entry it stops.
    for (const x of same) delete all[x.id];
    for (const x of Object.values(all)) if (x.status !== 'running' && at - x.updatedAt > KEPT) delete all[x.id];
    all[id] = train;
  });
  try { await launch(id); } catch (error) { removeTrain(home, id); throw error; }
  return train;
}

export const launchRunner = (home, cli) => (id) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [cli, '--home', home, 'command', JSON.stringify({ action: 'land-train-run', id })], { detached: true, stdio: 'ignore' });
  child.on('error', reject);
  child.on('spawn', () => { child.unref(); resolve(); });
});

// Takes a train off the list. A running one stops before its next merge or update, since each needs its entry.
export function removeTrain(home, id) {
  updateLocked(trainsFile(home), (all) => { delete all[id]; });
}

export async function runTrain({ home, id, host }) {
  const train = readTrains(home)[id];
  if (train?.status !== 'running') return null;
  let events = true;
  // False once the person stopped the train.
  const save = (car = null, change = {}) => {
    if (car) Object.assign(car, change);
    let kept = false;
    updateLocked(trainsFile(home), (all) => {
      kept = Boolean(all[id]);
      if (kept) all[id] = { ...train, updatedAt: nowSeconds() };
    });
    return kept;
  };
  const gh = async (args) => {
    const r = await host.exec('gh', args).catch((error) => ({ code: 1, stdout: '', stderr: String(error?.message ?? error) }));
    return { ...r, why: r.stderr.trim().split('\n')[0] || 'GitHub did not answer' };
  };
  const json = async (args) => {
    const r = await gh(args);
    try { return r.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
  };
  const read = async (car) => (await json(['api', 'graphql', '-f', `query=${detailsQuery('train', [car.id])}`]))?.data?.nodes?.[0] ?? null;
  const ours = async (car, sha) => {
    const commit = await json(['api', `repos/${train.repo}/commits/${sha}`, '--jq', '{parents: [.parents[].sha], committer: .committer.login, verified: .commit.verification.verified}']);
    if (!isBranchUpdate(commit, car.head)) return false;
    const where = await json(['api', `repos/${train.repo}/compare/${encodeURIComponent(train.base)}...${commit.parents[1]}`, '--jq', '{status}']);
    return where?.status === 'identical' || where?.status === 'behind';
  };
  const pause = async (car) => {
    const heard = events ? await waitForPrEvent(host.exec, car.url, CHECK_EVENTS, EVENT_S) : null;
    if (!heard) { events = false; await host.sleep(POLL_MS); }
    else if (heard === 'event') await host.sleep(SETTLE_MS);
  };

  // Resolves to null once the PR landed, or to why the train stops there.
  async function land(car, first) {
    let expected = null, update = !first, updates = 0, misses = 0;
    const until = Date.now() + WAIT_MS;
    while (Date.now() < until) {
      if (!save()) return 'stopped';
      const pr = await read(car);
      if (!pr) {
        if (++misses > MAX_MISSES) return 'GitHub did not answer';
        await host.sleep(POLL_MS);
        continue;
      }
      misses = 0;
      if (pr.state === 'OPEN' && pr.headRefOid !== car.head) {
        if (!updates || !await ours(car, pr.headRefOid)) return 'Has new commits: look at them first';
        save(car, { head: pr.headRefOid });
      }
      expected ??= expectedChecks(pr);
      const step = nextStep(pr, { base: train.base, expected, update });
      if (step.stop) return step.stop;
      if (step.do === 'landed') return null;
      if (step.do === 'wait') { save(car, { status: 'ci' }); await pause(car); continue; }
      if (step.do === 'update') {
        if (++updates > MAX_UPDATES) return `${train.base} keeps moving`;
        if (!save(car, { status: 'updating' })) return 'stopped';
        const r = await gh(['pr', 'update-branch', String(car.number), '--repo', train.repo]);
        if (r.code !== 0) return r.why;
        update = false;
        await host.sleep(SETTLE_MS);
        continue;
      }
      if (!save(car, { status: 'merging' })) return 'stopped';
      const r = await gh(['pr', 'merge', String(car.number), '--repo', train.repo, mergeFlag(pr.repository), '--match-head-commit', car.head]);
      // A merge can fail to answer and still be done, or be told a moment late; only GitHub's word that it merged counts.
      let after = await read(car);
      for (let i = 0; r.code === 0 && after?.state !== 'MERGED' && i < 10; i++) { await host.sleep(SETTLE_MS); after = await read(car); }
      if (after?.state === 'MERGED') return null;
      if (r.code === 0) return 'GitHub has not merged it yet';
      if (after?.state !== 'OPEN' || after.headRefOid === car.head) return r.why;
    }
    return 'Its checks took too long';
  }

  for (const [i, car] of train.cars.entries()) {
    if (!save(car, { status: 'checking' })) return null;
    const why = await land(car, i === 0);
    if (why) {
      train.status = 'paused';
      return save(car, { status: 'paused', note: why }) ? train : null;
    }
    if (!save(car, { status: 'landed' })) return null;
  }
  train.status = 'landed';
  save();
  return train;
}
