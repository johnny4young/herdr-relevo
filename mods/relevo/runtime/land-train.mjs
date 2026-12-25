// Lands the PRs of a train one by one, in a process of its own: a train outlives Reviews, and exec's 10 minutes.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readRegularJson, updateLocked } from './store.mjs';
import { detailsQuery } from '../lib/github.js';
import { mergeFlag } from '../lib/land.js';
import { CHECK_EVENTS, waitForPrEvent } from '../lib/gh-events.js';
import { TRAINS_FILE, checkNames, isBranchUpdate, nextStep, sameChange, stalled } from '../lib/land-train.js';

const POLL_MS = 20000, EVENT_S = 60, SETTLE_MS = 3000;
// Per PR: its checks can take an hour, and a base others merge to moves more than once.
const WAIT_MS = 2 * 3600e3, UPDATE_MS = 120000, MAX_UPDATES = 5, MAX_MISSES = 5;
const KEPT = 86400;
const REPO = /^[\w.-]+\/[\w.-]+$/, OID = /^[0-9a-f]{40}$/, NODE_ID = /^[\w=-]+$/;

const trainsFile = (home) => path.join(home, TRAINS_FILE);
export function readTrains(home) {
  const read = readRegularJson(trainsFile(home));
  return read.status === 'ok' ? read.data : {};
}
const nowSeconds = () => Math.round(Date.now() / 1000);

// Saves the confirmed train and starts its runner. Only what the person saw goes in: the PRs, their order, heads and checks.
export async function startTrain({ home, payload, launch }) {
  const { id, repo, base, prs } = payload;
  const valid = /^[\w-]{1,40}$/.test(id ?? '') && REPO.test(repo ?? '') && typeof base === 'string' && base && Array.isArray(prs) && prs.length > 1
    && prs.every((p) => NODE_ID.test(p.id ?? '') && Number.isSafeInteger(p.number) && OID.test(p.head ?? '')
      && Array.isArray(p.checks) && p.checks.every((name) => typeof name === 'string'));
  if (!valid) throw Error('A Land Train needs a repository and two or more pull requests');
  const at = nowSeconds();
  const train = { id, repo, base, status: 'running', at, updatedAt: at,
    cars: prs.map((p) => ({ id: p.id, number: p.number, title: String(p.title ?? '').slice(0, 200), url: `https://github.com/${repo}/pull/${p.number}`, head: p.head, checks: p.checks, status: 'queued', note: null })) };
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
  const compare = (from, to) => `repos/${train.repo}/compare/${encodeURIComponent(from)}...${to}`;
  const diff = async (from, to) => {
    const r = await gh(['api', '-H', 'Accept: application/vnd.github.diff', compare(from, to)]);
    return r.code === 0 ? r.stdout : null;
  };
  // The update this train asked for: GitHub's merge of a commit of the base, with the PR's change as it was confirmed.
  const ours = async (car, sha) => {
    const commit = await json(['api', `repos/${train.repo}/commits/${sha}`, '--jq', '{parents: [.parents[].sha], committer: .committer.login, verified: .commit.verification.verified}']);
    if (!isBranchUpdate(commit, car.head)) return false;
    const from = commit.parents[1], where = await json(['api', compare(train.base, from), '--jq', '{status}']);
    if (where?.status !== 'identical' && where?.status !== 'behind') return false;
    return sameChange(await diff(from, car.head), await diff(from, sha));
  };
  const pause = async (car) => {
    const heard = events ? await waitForPrEvent(host.exec, car.url, CHECK_EVENTS, EVENT_S) : null;
    if (!heard) { events = false; await host.sleep(POLL_MS); }
    else if (heard === 'event') await host.sleep(SETTLE_MS);
  };

  // Resolves to null once the PR landed, or to why the train stops there. `asked`: when this train asked GitHub to update
  // the branch, until that one new head is in. Any other new head stops it.
  async function land(car, first) {
    let asked = null, fresh = first, updates = 0, misses = 0;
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
        if (!asked || !await ours(car, pr.headRefOid)) return 'Has new commits: look at them first';
        asked = null;
        save(car, { head: pr.headRefOid });
      }
      const step = nextStep(pr, { base: train.base, expected: car.checks });
      if (step.stop) return step.stop;
      if (step.do === 'landed') return null;
      if (asked) {
        if (Date.now() - asked > UPDATE_MS) return 'GitHub did not update its branch';
        await host.sleep(SETTLE_MS);
        continue;
      }
      // Checks that started after the person confirmed count too.
      if (!updates) car.checks = [...car.checks, ...checkNames(pr).filter((name) => !car.checks.includes(name))];
      if (!fresh || pr.mergeStateStatus === 'BEHIND') {
        const where = await json(['api', compare(train.base, car.head), '--jq', '{behind_by}']);
        if (!Number.isInteger(where?.behind_by)) return 'GitHub did not say if it is behind its base';
        fresh = true;
        if (where.behind_by > 0) {
          if (++updates > MAX_UPDATES) return `${train.base} keeps moving`;
          if (!save(car, { status: 'updating' })) return 'stopped';
          // GitHub refuses it when the head is no longer the one confirmed.
          const r = await gh(['api', '-X', 'PUT', `repos/${train.repo}/pulls/${car.number}/update-branch`, '-f', `expected_head_sha=${car.head}`]);
          if (r.code !== 0) return r.why;
          asked = Date.now();
          await host.sleep(SETTLE_MS);
          continue;
        }
      }
      if (nextStep(pr, { base: train.base, expected: car.checks }).do !== 'merge') { save(car, { status: 'ci' }); await pause(car); continue; }
      if (!save(car, { status: 'merging' })) return 'stopped';
      const r = await gh(['pr', 'merge', String(car.number), '--repo', train.repo, mergeFlag(pr.repository), '--match-head-commit', car.head]);
      // A merge can fail to answer and still be done, or be told a moment late; only GitHub's word that it merged counts.
      let after = await read(car);
      for (let i = 0; r.code === 0 && after?.state !== 'MERGED' && i < 10; i++) { await host.sleep(SETTLE_MS); after = await read(car); }
      if (after?.state === 'MERGED') return null;
      return r.code === 0 ? 'GitHub has not merged it yet' : r.why;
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
