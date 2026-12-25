// Lands the PRs of a train one by one, in a process of its own: a train outlives Reviews, and exec's 10 minutes.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readRegularJson, updateLocked } from './store.mjs';
import { detailsQuery, parseGraphqlResponse } from '../lib/github.js';
import { mergeFlag } from '../lib/land.js';
import { CHECK_EVENTS, waitForPrEvent } from '../lib/gh-events.js';
import { TRAINS_FILE, checkNames, isBranchUpdate, nextStep, openChecks, readWhole, sameChange, stalled } from '../lib/land-train.js';

const POLL_MS = 20000, EVENT_S = 60, SETTLE_MS = 3000;
// Per PR: its checks can take an hour, and a base others merge to moves more than once.
const WAIT_MS = 2 * 3600e3, MISSING_MS = 5 * 60000, MERGED_MS = 120000, UPDATE_MS = 120000, MAX_UPDATES = 5, MAX_MISSES = 5;
const KEPT = 86400;
const SLEPT = 'The computer slept', NO_ANSWER = 'GitHub did not answer in full', NEW = 'Has new commits: look at them first';
// Past this the host cuts what a command says.
const DIFF_MAX = 8 * 1024 * 1024;
const REPO = /^[\w.-]+\/[\w.-]+$/, OID = /^[0-9a-f]{40}$/, NODE_ID = /^[\w=-]+$/;

const trainsFile = (home) => path.join(home, TRAINS_FILE);
export function readTrains(home) {
  const read = readRegularJson(trainsFile(home));
  return read.status === 'ok' ? read.data : {};
}
const nowSeconds = () => Math.round(Date.now() / 1000);

// Saves the confirmed train and starts its runner. Only what the person saw goes in: the PRs, their order, heads, checks and age.
export async function startTrain({ home, payload, launch }) {
  const { id, repo, base, prs } = payload;
  const valid = /^[\w-]{1,40}$/.test(id ?? '') && REPO.test(repo ?? '') && typeof base === 'string' && base && Array.isArray(prs) && prs.length > 1
    && prs.every((p) => NODE_ID.test(p.id ?? '') && Number.isSafeInteger(p.number) && OID.test(p.head ?? '') && Number.isFinite(Date.parse(p.seen))
      && Array.isArray(p.checks) && p.checks.every((name) => typeof name === 'string'));
  if (!valid) throw Error('A Land Train needs a repository and two or more pull requests');
  const at = nowSeconds();
  const train = { id, repo, base, status: 'running', at, updatedAt: at,
    cars: prs.map((p) => ({ id: p.id, number: p.number, title: String(p.title ?? '').slice(0, 200), url: `https://github.com/${repo}/pull/${p.number}`, head: p.head, checks: p.checks, seen: p.seen, status: 'queued', note: null })) };
  updateLocked(trainsFile(home), (all) => {
    const same = Object.values(all).filter((x) => x.repo === repo && x.status === 'running');
    if (same.some((x) => !stalled(x))) throw Error(`A Land Train is already running in ${repo}`);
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
  let events = true, over = false;
  // False once the train is over: the person stopped it, or it was quiet for so long that Relevo already said it stopped.
  const save = (car = null, change = {}) => {
    if (over) return false;
    if (car) Object.assign(car, change);
    updateLocked(trainsFile(home), (all) => {
      over = !all[id] || stalled(all[id]);
      if (!all[id]) return;
      const next = train.cars.find((c) => c.status !== 'landed');
      if (over && next && next.status !== 'paused') Object.assign(next, { status: 'paused', note: SLEPT });
      if (over) train.status = next ? 'paused' : 'landed';
      all[id] = { ...train, updatedAt: nowSeconds() };
    });
    return !over;
  };
  const gh = async (args) => {
    const r = await host.exec('gh', args).catch((error) => ({ code: 1, stdout: '', stderr: String(error?.message ?? error) }));
    return { ...r, why: r.stderr.trim().split('\n')[0] || 'GitHub did not answer' };
  };
  const json = async (args) => {
    const r = await gh(args);
    try { return r.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
  };
  const read = async (car) => {
    const r = await gh(['api', 'graphql', '-f', `query=${detailsQuery('train', [car.id])}`]);
    const pr = parseGraphqlResponse(r.stdout, r.code)?.data?.nodes?.[0];
    return readWhole(pr) ? pr : null;
  };
  const compare = (from, to) => `repos/${train.repo}/compare/${encodeURIComponent(from)}...${to}`;
  const diff = async (from, to) => {
    const r = await gh(['api', '-H', 'Accept: application/vnd.github.diff', compare(from, to)]);
    return { text: r.code === 0 ? r.stdout : null, tooLarge: /HTTP 406|too_large|exceeded the maximum/.test(r.stderr) || r.stdout.length >= DIFF_MAX };
  };
  // The update this train asked for: GitHub's merge of a commit of the base, with the PR's change as it was confirmed.
  // '' when it is, why it isn't, or null when GitHub didn't let us tell.
  const notOurs = async (car, sha) => {
    const commit = await json(['api', `repos/${train.repo}/commits/${sha}`, '--jq', '{parents: [.parents[].sha], committer: .committer.login, verified: .commit.verification.verified}']);
    if (!commit) return null;
    if (!isBranchUpdate(commit, car.head)) return NEW;
    const from = commit.parents[1], where = await json(['api', compare(train.base, from), '--jq', '{status}']);
    if (!where?.status) return null;
    if (where.status !== 'identical' && where.status !== 'behind') return NEW;
    const before = await diff(from, car.head), after = await diff(from, sha);
    if (before.tooLarge || after.tooLarge) return 'Its diff is too large to compare after the update';
    if (before.text === null || after.text === null) return null;
    return sameChange(before.text, after.text) ? '' : 'The update changed its diff: look at it first';
  };
  const pause = async (car) => {
    const heard = events ? await waitForPrEvent(host.exec, car.url, CHECK_EVENTS, EVENT_S) : null;
    if (!heard) { events = false; await host.sleep(POLL_MS); }
    else if (heard === 'event') await host.sleep(SETTLE_MS);
  };

  // Resolves to null once the PR landed, or to { note, detail? }: why the train stops there, and GitHub's own words.
  // `asked`: when this train asked GitHub to update the branch, until that one new head is in. Any other new head stops it.
  async function land(car, first) {
    let asked = null, fresh = first, updates = 0, misses = 0, missingFrom = null;
    const until = Date.now() + WAIT_MS;
    for (;;) {
      if (!save()) return { note: SLEPT };
      const pr = await read(car), moved = pr?.state === 'OPEN' && pr.headRefOid !== car.head;
      if (moved && !asked) return { note: NEW };
      const other = moved ? await notOurs(car, pr.headRefOid) : '';
      if (other) return { note: other };
      const where = pr?.state === 'OPEN' && other !== null && !asked && (!fresh || pr.mergeStateStatus === 'BEHIND') ? await json(['api', compare(train.base, car.head), '--jq', '{behind_by}']) : { behind_by: 0 };
      // One call that failed says nothing about the PR: ask again, and merge nothing meanwhile.
      if (!pr || other === null || !Number.isInteger(where?.behind_by)) {
        if (++misses > MAX_MISSES) return { note: NO_ANSWER };
        await host.sleep(POLL_MS);
        continue;
      }
      misses = 0;
      if (moved) {
        asked = null;
        save(car, { head: pr.headRefOid });
      }
      const step = nextStep(pr, { base: train.base, expected: car.checks, seen: car.seen });
      if (step.stop) return { note: step.stop };
      if (step.do === 'landed') return null;
      if (asked) {
        if (Date.now() - asked > UPDATE_MS) return { note: 'GitHub did not update its branch' };
        await host.sleep(SETTLE_MS);
        continue;
      }
      // Checks that started after the person confirmed count too.
      if (!updates) car.checks = [...car.checks, ...checkNames(pr).filter((name) => !car.checks.includes(name))];
      fresh = true;
      if (where.behind_by > 0) {
        if (++updates > MAX_UPDATES) return { note: `${train.base} keeps moving` };
        if (!save(car, { status: 'updating' })) return { note: SLEPT };
        // GitHub refuses it when the head is no longer the one confirmed.
        const r = await gh(['api', '-X', 'PUT', `repos/${train.repo}/pulls/${car.number}/update-branch`, '-f', `expected_head_sha=${car.head}`]);
        if (r.code !== 0) return { note: 'Its branch was not updated', detail: r.why };
        asked = Date.now();
        await host.sleep(SETTLE_MS);
        continue;
      }
      if (nextStep(pr, { base: train.base, expected: car.checks, seen: car.seen }).do !== 'merge') {
        const { waiting, missing, running } = openChecks(pr, car.checks), names = (list) => list.slice(0, 3).map((name) => `“${name}”`).join(', ');
        missingFrom = missing.length && !running ? missingFrom ?? Date.now() : null;
        if (missingFrom !== null && Date.now() - missingFrom > MISSING_MS) return { note: `${names(missing)} didn't run${updates ? ' on the updated branch' : ''}` };
        if (Date.now() > until) return { note: waiting.length ? `It waited too long for ${names(waiting)}` : 'GitHub took too long to call it ready' };
        save(car, { status: 'ci' });
        await pause(car);
        continue;
      }
      if (!save(car, { status: 'merging' })) return { note: SLEPT };
      const r = await gh(['pr', 'merge', String(car.number), '--repo', train.repo, mergeFlag(pr.repository), '--match-head-commit', car.head]);
      // A merge can fail to answer and still be done, or be told a moment late; only GitHub's word that it merged counts.
      const from = Date.now();
      let after = await read(car);
      for (let i = 0; after?.state !== 'MERGED' && i < 10 && Date.now() - from < MERGED_MS; i++) { await host.sleep(SETTLE_MS); after = await read(car); }
      if (after?.state === 'MERGED') return null;
      if (!after) return { note: 'GitHub did not say if it merged: look at it there', detail: r.code === 0 ? null : r.why };
      return r.code === 0 ? { note: 'GitHub has not merged it yet' } : { note: 'It did not merge', detail: r.why };
    }
  }

  for (const [i, car] of train.cars.entries()) {
    if (!save(car, { status: 'checking' })) break;
    const why = await land(car, i === 0);
    if (over) break;
    if (why) train.status = 'paused';
    if (!save(car, why ? { status: 'paused', ...why } : { status: 'landed' }) || why) break;
  }
  if (!over && train.status === 'running') {
    train.status = 'landed';
    save();
  }
  return readTrains(home)[id] ?? null;
}
