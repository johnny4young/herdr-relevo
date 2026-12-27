import './fake/register.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fake, resetFake, calls, setShared, theme } from './fake/herdr.mjs';
import { fakeCx, flush, find, click, text } from './fake/ui.mjs';
import { newGoal, saveGoal, emptyGoals } from '../lib/goals.js';
import { runBucket, runRow, runShipped, runSummary, taskReason, taskTurn, taskLegs, stuckFindings, statusWords, followUpAvailable } from '../lib/run-panel.js';
import { reviewerOpening } from '../lib/engine.js';
import { inTask } from './fake/life.mjs';
const { Inbox } = await import('../inbox.js');
const { OPENING_LABEL, RUN_LAUNCH } = await import('../run-launch.js');
const { Workflow } = await import('../workflow.js');
const { GOAL_MODE, GOAL_SCOPE } = await import('../inbox-goals.js');
const { goalsPath } = await import('../goals-store.js');
const { MERGED } = await import('../inbox-runs.js');

beforeEach(resetFake);
const t = theme();
const writer = { address: 'w1', label: 'Codex Luna' }, reviewer = { address: 'r1', label: 'Team Haiku' };
const wrote = (summary = 'Ready results sort ahead of failed ones.') => ({ id: 'a1', role: 'executor', state: 'reported', at: '2026-01-01T10:00:00Z', report: { status: 'completed', summary } });
const reviewed = (status = 'completed', extra = {}) => ({ id: 'a2', role: 'reviewer', state: 'reported', at: '2026-01-01T10:10:00Z', report: { status, summary: '', ...extra } });
const task = (id, state, more = {}) => ({ id, goalId: 'g', title: `Task ${id}`, state, root: '/work/app', executor: writer, reviewer, round: 1, maxRounds: 2, ...more });
const ready = (id, more = {}) => task(id, 'needs_you', { revision: `rev-${id}`, attempts: [wrote(), reviewed()], checks: [['npm', 'test']], checksResult: [{ code: 0 }], ...more });
const stuck = (id, more = {}) => task(id, 'blocked', { round: 2, attempts: [wrote(), reviewed('changes_requested'), { ...wrote(), id: 'a3' },
  reviewed('changes_requested', { summary: 'The nav row still overflows.', findings: [{ level: 'major', where: 'ui.js', issue: 'row is cut', fix: '' }] })], ...more });
const writing = (id) => task(id, 'running', { attempts: [{ id: 'a1', role: 'executor', state: 'running', at: '2026-01-01T10:00:00Z' }] });
const goal = newGoal('g', 'Direct work from one Inbox');

const STATE = '/home/test/.config/herdr-app/relevo-workflow/state.json';
const save = (tasks) => { fake.files[STATE] = JSON.stringify({ tasks, events: [], engine: { enabled: true } }); };
async function runs(tasks = [], goals = [goal]) {
  fake.files[goalsPath()] = JSON.stringify(goals.reduce((doc, g) => saveGoal(doc, g, 0), emptyGoals()));
  save(tasks);
  const v = new Inbox(), cx = fakeCx(); v.init({}, cx); await flush();
  fake.stored[GOAL_MODE] = true; v.h.is_focused = () => true; v.render(cx);
  return { v, cx };
}
// The coordinator's answer to a command: the new state, saved and returned.
const answers = (tasks) => { fake.exec = (cmd, args) => { if (!/cli\.mjs$/.test(args[0] ?? '')) return null; save(tasks); return { stdout: JSON.stringify({ doc: { tasks, engine: { enabled: true } }, ...(JSON.parse(args.at(-1)).push ? { result: { pushed: 'c'.repeat(40) } } : {}) }) }; }; };
const decided = () => calls(/"action":"decide"/).map((line) => JSON.parse(line.slice(line.indexOf('{'))));
// The panes opened, without the stamp of a one-time ask.
const windows = () => fake.runs.filter(([name]) => name === 'pane.split').map(([, args]) => { const { at: _at, ...props } = args.props; return props; });
const asked = () => fake.runs.findLast(([name]) => name === 'pane.split')[1].props;

test('a run row says what it does now, by whose turn it is, with its one action', () => {
  const row = (tasks, options) => runRow(goal, runBucket(tasks, 'g'), { engine: { enabled: true }, ...options });
  assert.deepEqual(row([ready('a'), ready('b'), ready('c'), stuck('d'), writing('e')]),
    { group: 'me', turn: 'me', hot: true, now: '3 results wait for your review', action: { kind: 'review', label: 'Review 3' } });
  assert.deepEqual(row([stuck('d'), writing('e')]),
    { group: 'me', turn: 'stuck', hot: true, now: 'stuck: the reviewer rejected it twice', action: { kind: 'why', label: 'See why', taskId: 'd' } });
  assert.equal(row([task('f', 'failed', { error: 'Tests could not start: npm not found\nmore' })]).now, 'stuck: Tests could not start: npm not found');
  assert.deepEqual(row([writing('e'), task('p', 'planned')]), { group: 'flight', turn: 'flight', now: 'an agent is writing "Task e"', action: { kind: 'open', label: 'Open' } });
  assert.equal(row([task('q', 'needs_review', { attempts: [wrote()] })]).now, '"Task q" waits for its reviewer');
  assert.deepEqual(row([task('q', 'running', { paused: true })], { engine: { enabled: false } }).turn, 'open', 'paused work has no spinner');
  assert.equal(row([task('p', 'planned'), task('p2', 'planned')]).now, '2 tasks planned, not started');
  assert.deepEqual(row([task('x', 'accepted'), task('y', 'cancelled')]), { group: 'ready', turn: 'ready', now: 'finished, everything accepted', action: { kind: 'open', label: 'Open' } });
  assert.deepEqual(row([]), { group: 'open', turn: 'open', now: 'needs a plan before agents start', action: { kind: 'plan', label: 'Plan' } });
  assert.equal(row([], { decision: true }).action.kind, 'plan', 'no decision text, nothing to decide');
  assert.equal(runRow({ ...goal, decision: 'Ship it?' }, runBucket([], 'g'), { decision: true }).now, 'your decision: Ship it?');
  assert.deepEqual(row([ready('a')], { error: 'unreadable' }), { group: 'me', turn: 'stuck', now: 'status unavailable', hot: true, action: { kind: 'open', label: 'Open' } });
});

test('Shipped names what reached GitHub: merged, open and draft pull requests, or nothing yet', () => {
  const url = (n) => `https://github.com/acme/app/pull/${n}`;
  const linked = { ...goal, sources: [`pr:${url(38)}`, `pr:${url(43)}`, 'local:/work/app'] };
  assert.deepEqual(runShipped(goal, runBucket([ready('a')], 'g')), { any: false, text: 'nothing yet' });
  const tasks = [task('x', 'accepted', { worktree: { branch: 'run/x', pr: url(42) } }), task('y', 'accepted', { worktree: { branch: 'run/y', pr: url(44) } }),
    task('z', 'needs_you', { worktree: { branch: 'run/z', pr: url(50) } }), { ...task('o', 'accepted', { worktree: { pr: url(60) } }), goalId: 'other' }];
  const open = [{ kind: 'pr', pr: { url: url(43) } }, { kind: 'pr', draft: true, pr: { url: url(45) } }, { kind: 'local', item: {} }];
  assert.equal(runShipped(linked, runBucket(tasks, 'g'), open, { [url(38)]: true, [url(42)]: true }).text,
    '2 pull requests merged: #42, #38 · 1 pull request open: #43 · 1 draft pull request: #45 · 1 pull request opened: #44');
  assert.equal(runShipped(linked, runBucket([], 'g'), [], {}).text, 'nothing yet', 'a linked PR that is no longer open is not claimed as merged');
});

test('task words: turn, short state, summary line, who did what and why it is stuck', () => {
  assert.deepEqual([ready('a'), stuck('d'), writing('e'), task('p', 'planned'), task('r', 'ready'), task('x', 'accepted'), task('c', 'cancelled')].map(taskTurn),
    ['me', 'stuck', 'flight', 'open', 'open', 'done', 'done']);
  assert.equal(taskReason(ready('a')), 'reviewer approved');
  assert.equal(taskReason(ready('a', { round: 2 })), 'approved, 2nd attempt');
  assert.equal(taskReason(task('n', 'needs_you')), 'ready for your review');
  assert.equal(taskReason(stuck('d')), 'rejected twice, no attempts left');
  assert.equal(taskReason(stuck('d', { maxRounds: 3 })), 'rejected twice');
  assert.equal(taskReason(writing('e')), 'Codex Luna is writing it');
  assert.equal(taskReason(task('v', 'needs_review', { attempts: [wrote(), { id: 'a2', role: 'reviewer', state: 'running' }] })), 'Team Haiku is reviewing it');
  const slot = 'Waits for a free slot: 2 tasks run at once.';
  assert.equal(taskReason(task('q', 'ready', { waitsFor: slot })), 'waits for a free slot: 2 tasks run at once');
  assert.equal(taskReason(task('w', 'needs_review', { attempts: [wrote()], waitsFor: 'Waits for Team Haiku to be free.' })), 'waits for Team Haiku to be free');
  assert.equal(taskReason(task('q', 'ready', { waitsFor: slot, paused: true })), 'not started');
  assert.equal(taskReason(task('r', 'running', { attempts: [{ ...wrote(), state: 'running' }], waitsFor: 'Waits for Luna, which needs a permission answer.' })), 'waits for Luna, which needs a permission answer');
  const summary = runSummary(runBucket([ready('a'), ready('b'), ready('c'), stuck('d'), writing('e'), task('p', 'planned'), task('x', 'accepted'), task('y', 'accepted'), task('z', 'cancelled')], 'g'));
  assert.equal(`${summary.head} ${summary.parts.map((part) => part.text).join(' · ')}`, '9 tasks: 3 need you · 1 stuck · 1 in flight · 1 not started · 3 done');
  assert.deepEqual(summary.parts.map((part) => part.hot), [true, true, false, false, false]);
  assert.deepEqual(taskLegs(ready('a', { worktree: { branch: 'run/a' } })).map((leg) => `${leg.state} ${leg.who} ${leg.what}`), [
    'ok Codex Luna wrote it in its own worktree', 'ok Tests npm test passed', 'ok Team Haiku reviewed it: approved, no findings', 'you You accept it, or say what to change']);
  assert.deepEqual(taskLegs(writing('e')).map((leg) => leg.state), ['run', 'wait', 'wait', 'wait']);
  assert.equal(taskLegs(stuck('d')).at(-2).what, 'reviewed it: asked for changes, 1 finding');
  assert.deepEqual(stuckFindings(stuck('d')), ['The nav row still overflows.', '[major] ui.js: row is cut']);
  assert.deepEqual(stuckFindings(task('f', 'failed', { error: 'npm not found' })), ['npm not found']);
  assert.equal(followUpAvailable(stuck('d')), true);
  assert.equal(followUpAvailable(stuck('d', { maxRounds: 3 })), false, 'attempts are left');
  assert.equal(followUpAvailable(ready('a')), false);
});

test('Runs at a glance: header, legend, groups by turn, Now and Shipped, older runs and saved setups folded', async () => {
  const pr = 'https://github.com/acme/app/pull/38';
  const goals = [goal, newGoal('s', 'Ship the interface'), newGoal('f', 'Workflow test'), { ...newGoal('r', 'Status bar', [`pr:${pr}`]) }, newGoal('n', 'Lab smoke'),
    { ...newGoal('old', 'Old run'), state: 'completed' }];
  const of = (id, item) => ({ ...item, goalId: id });
  const { v, cx } = await runs([ready('a'), ready('b'), of('s', stuck('d')), of('f', writing('e')), of('r', task('x', 'accepted'))], goals);
  fake.stored[MERGED] = { [pr]: true };
  fake.stored['relevo.workflow.setups.v1'] = { version: 1, items: [{ id: 's1', name: 'App', purpose: '', root: '/work/app', executor: writer, reviewer, maxRounds: 2, maxMinutes: 20, checks: [] }] };
  let tree = v.render(cx);
  assert.match(text(tree), /^Runs n New run/);
  assert.equal(text(find(tree, 'runs-legend')), 'Needs me 2 In flight 1 Ready 1');
  assert.deepEqual(['me', 'flight', 'ready', 'open'].map((group) => text(find(tree, `runs-leg-${group}`))), ['NEEDS ME 2', 'IN FLIGHT 1', 'READY 1', 'NOT STARTED 1']);
  assert.deepEqual(v.nav.map((entry) => entry.id), ['goal-g', 'goal-s', 'goal-f', 'goal-r', 'goal-n']);
  assert.equal(text(find(tree, 'goal-g')), 'Direct work from one Inbox Review 2 Now 2 results wait for your review Shipped nothing yet');
  assert.equal(find(tree, 'goal-g').fill, null, 'a run that waits on you says so with its disc and words, unshaded');
  assert.equal(find(tree, 'goal-action-g').fill, t.blocked);
  assert.equal(text(find(tree, 'goal-s')), 'Ship the interface See why Now stuck: the reviewer rejected it twice Shipped nothing yet');
  assert.equal(text(find(tree, 'goal-f')), 'Workflow test Now an agent is writing "Task e" Shipped nothing yet');
  assert.equal(text(find(tree, 'goal-r')), 'Status bar Close Now finished, everything accepted Shipped 1 pull request merged: #38');
  assert.equal(text(find(tree, 'goal-n')), 'Lab smoke Plan Now needs a plan before agents start Shipped nothing yet');
  assert.equal(find(tree, 'goal-old'), null);
  assert.equal(text(find(tree, 'runs-closed-fold')), '1 older finished run');
  assert.match(text(find(tree, 'runs-setups')), /^Saved setups · 1 Show$/);
  assert.equal(text(find(tree, 'list-keys')), 'j k move open n new run ? keys');
  click(find(tree, 'runs-setups-show'), cx); tree = v.render(cx);
  assert.match(text(find(tree, 'runs-setups')), /^Saved setups · 1 Hide$/);
  assert.ok(find(tree, 'setup-s1'), 'the setups open in place'); assert.deepEqual(windows(), []);
  v.navKey({ key: 'n' }, cx);
  assert.equal(fake.overlays.at(-1).props.mode, 'run', 'n starts a new run in its planning window');
});

test('Enter or a click opens a run in the panel, never the run window; j, k and Esc walk it', async () => {
  const all = [ready('a'), ready('b', { round: 2 }), stuck('d'), writing('e'), task('p', 'planned'), task('x', 'accepted')];
  const { v, cx } = await runs(all);
  v.navKey({ key: 'j' }, cx); assert.equal(v.sel, 'goal-g');
  v.navKey({ key: 'enter' }, cx);
  let tree = v.render(cx);
  assert.equal(fake.stored[GOAL_SCOPE], 'g'); assert.deepEqual(windows(), []);
  assert.equal(text(find(tree, 'runs-back')), '‹ Runs'); assert.equal(text(find(tree, 'run-title')), 'Direct work from one Inbox');
  assert.equal(text(find(tree, 'run-summary')), '6 tasks: 2 need you · 1 stuck · 1 in flight · 1 not started · 1 done');
  assert.deepEqual(['me', 'stuck', 'flight'].map((turn) => text(find(tree, `run-leg-${turn}`))), ['NEEDS ME 2 x select', 'STUCK 1', 'IN FLIGHT 1']);
  assert.equal(text(find(tree, 'run-rest-fold')), '1 not started · 1 done');
  assert.deepEqual(v.nav.map((entry) => entry.id), ['task-a', 'task-b', 'task-d', 'task-e']);
  assert.equal(v.sel, 'task-a');
  assert.match(text(find(tree, 'task-a')), /^Task a \S+ Review reviewer approved 1st try: Codex Luna → Team Haiku · 10 min · approved$/);
  assert.match(text(find(tree, 'task-b')), /^Task b \S+ Review approved, 2nd attempt/);
  assert.match(text(find(tree, 'task-e')), /^Task e Codex Luna is writing it/);
  assert.equal(find(tree, 'task-p'), null);
  assert.equal(text(find(tree, 'list-keys')), 'j k move open the task esc runs ? keys');
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'j' }, cx); v.navKey({ key: 'k' }, cx);
  assert.equal(v.sel, 'task-b');
  click(find(tree, 'run-rest-fold'), cx); tree = v.render(cx);
  assert.deepEqual(v.nav.map((entry) => entry.id).slice(-2), ['task-p', 'task-x']);
  assert.match(text(find(tree, 'task-p')), /not started/);
  v.navKey({ key: 'escape' }, cx); tree = v.render(cx);
  assert.equal(fake.stored[GOAL_SCOPE], null); assert.equal(v.sel, 'goal-g'); assert.ok(find(tree, 'goal-g'));
  click(find(tree, 'goal-g'), cx);
  assert.equal(fake.stored[GOAL_SCOPE], 'g'); assert.deepEqual(windows(), []);
  click(find(v.render(cx), 'runs-back'), cx);
  assert.equal(fake.stored[GOAL_SCOPE], null);
  assert.equal(calls(/cli\.mjs/).length, 0, 'browsing sends nothing');
});

test('a stuck task, selected, says why in the reviewer words and offers the follow-up the run window prepares', async () => {
  const { v, cx } = await runs([ready('a'), stuck('d'), stuck('m', { maxRounds: 3 })]);
  click(find(v.render(cx), 'goal-action-g'), cx);
  let tree = v.render(cx);
  assert.equal(find(tree, 'task-why-text-d'), null, 'one line until it is selected');
  assert.match(text(find(tree, 'task-d')), /^Task d \S+ See why rejected twice, no attempts left$/);
  click(find(tree, 'task-why-d'), cx); tree = v.render(cx);
  assert.equal(v.sel, 'task-d');
  assert.equal(text(find(tree, 'task-why-text-d')), 'Why The nav row still overflows. [major] ui.js: row is cut');
  assert.equal(text(find(tree, 'task-next-d')), 'Next Try again… Prepare a follow-up', 'its writer is still its own, so it can try again in place');
  click(find(tree, 'task-follow-up-d'), cx);
  assert.deepEqual(windows(), [{ role: 'workflow', goalId: 'g', taskId: 'd', followUp: 'blocked' }]);
  assert.equal(calls(/cli\.mjs/).length, 0, 'preparing sends nothing');
  v.sel = 'task-m'; tree = v.render(cx);
  assert.equal(find(tree, 'task-follow-up-m'), null);
  assert.equal(text(find(tree, 'task-next-m')), 'Next Retry in the run window');

  fake.props = { ...windows()[0], overlay: 'o' }; fake.stored['relevo.runs.mode'] = 'sessions';
  save([stuck('d', { criteria: 'Rows fit' })]);
  const win = new Workflow(), wcx = fakeCx(); win.init({}, wcx); await flush();
  assert.equal(win.form.title.value(), 'Follow up: Task d');
  assert.match(win.form.criteria.value(), /^Rows fit\n\nLatest reviewer findings: The nav row still overflows\.\n\[major\] ui\.js: row is cut$/);
  assert.equal(win.explicitNew, true); assert.equal(calls(/cli\.mjs/).length, 0);
  win.close();
});

test('a task opens with the summary, who did what and the decision; Accept is A then Enter on the revision on screen', async () => {
  const { v, cx } = await runs([ready('a', { worktree: { branch: 'run/a' } }), ready('b')]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx);
  v.navKey({ key: 'enter' }, cx);
  let tree = v.render(cx);
  assert.equal(v.runTask, 'a'); assert.deepEqual(windows(), []);
  assert.equal(text(find(tree, 'task-back')), '‹ Tasks'); assert.equal(text(find(tree, 'task-title')), 'Task a');
  assert.equal(text(find(tree, 'task-summary')), 'Ready results sort ahead of failed ones.');
  assert.equal(text(find(tree, 'task-status')), 'Ready to accept · npm test passed · Team Haiku approved');
  assert.match(text(find(tree, 'task-how')), /^How it went/, 'who did what is always in view');
  assert.deepEqual(['writer', 'tests', 'reviewer', 'you'].map((id) => text(find(tree, `task-leg-${id}`)).replace(/ \d+[mhd]$/, '')), [
    'Codex Luna wrote it in its own worktree', 'Tests npm test passed', 'Team Haiku reviewed it: approved, no findings', 'You accept it, or say what to change now']);
  assert.equal(find(tree, 'task-leg-you').fill, `${t.blocked}12`, "the person's turn is tinted");
  assert.equal(text(find(tree, 'task-accept')), 'a Accept and open draft PR'); assert.equal(find(tree, 'task-accept').fill, t.accent);
  assert.equal(text(find(tree, 'task-changes')), 'r Ask for changes'); assert.equal(text(find(tree, 'task-diff')), 'd See the diff');
  assert.equal(text(find(tree, 'task-effect')), 'Commits to run branch → opens draft PR · Accepting finishes this task. No follow-up task is defined.');
  assert.equal(text(find(tree, 'list-keys')), 'a accept r changes d diff esc tasks ? keys');

  v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), [], 'Enter alone accepts nothing');
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'a' }, cx); await flush();
  assert.deepEqual(decided(), [], 'A only arms');
  assert.equal(text(find(v.render(cx), 'task-accept')), 'Confirm accept');
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), [], 'another key disarms');
  v.navKey({ key: 'a' }, cx);
  v.workflowTasks = [{ ...v.workflowTasks[0], revision: 'rev-new' }, v.workflowTasks[1]]; v.render(cx);
  v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), [], 'a new revision is never accepted on the old confirmation');
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'escape' }, cx);
  assert.equal(v.runTask, 'a', 'Esc first drops the confirmation');
  v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), []);

  answers([{ ...v.workflowTasks[0], state: 'accepted' }, v.workflowTasks[1]]);
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), [{ action: 'decide', taskId: 'a', outcome: 'accept', text: '', revision: 'rev-new', openPR: true }]);
  tree = v.render(cx);
  assert.equal(v.runTask, 'a', 'a worktree task stays in view: its draft pull request is next');
  assert.match(text(find(tree, 'run-notice')), /Accepted and committed to its run branch/);
  assert.equal(find(tree, 'task-accept'), null);
  click(find(tree, 'task-more'), cx);
  assert.deepEqual(windows(), [{ role: 'workflow', goalId: 'g', taskId: 'a' }]);
});

test('on the keyboard A arms Accept, Enter confirms it, and Esc or any other key disarms it', async () => {
  const { v, cx } = await runs([ready('a'), ready('b')]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-a'), cx);
  const label = () => text(find(v.render(cx), 'task-accept'));
  for (const key of ['escape', 'x', 'd', 'down']) {
    v.navKey({ key: 'a' }, cx); assert.equal(label(), 'Confirm accept');
    v.navKey({ key }, cx); assert.equal(label(), 'a Accept', `${key} disarms`);
    v.navKey({ key: 'enter' }, cx); await flush();
    assert.deepEqual(decided(), []); assert.equal(v.runTask, 'a');
  }
  answers([{ ...v.workflowTasks[0], state: 'accepted' }, v.workflowTasks[1]]);
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), [{ action: 'decide', taskId: 'a', outcome: 'accept', text: '', revision: 'rev-a' }]);
});

test('a click on Accept arms, the second confirms; a failed command says so and keeps the task', async () => {
  const { v, cx } = await runs([ready('a'), ready('b')]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-b'), cx);
  click(find(v.render(cx), 'task-accept'), cx); await flush();
  assert.deepEqual(decided(), []);
  fake.exec = (cmd, args) => /cli\.mjs$/.test(args[0] ?? '') ? { code: 1, stdout: '{"error":"Revision changed"}' } : null;
  click(find(v.render(cx), 'task-accept'), cx); await flush();
  assert.equal(decided().length, 1); assert.equal(decided()[0].revision, 'rev-b');
  let tree = v.render(cx);
  assert.equal(text(find(tree, 'run-error')), 'Action needs attention: Revision changed');
  assert.equal(v.runTask, 'b'); assert.ok(find(tree, 'task-accept'));
  answers([v.workflowTasks[0], { ...v.workflowTasks[1], state: 'accepted' }]);
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); await flush(); tree = v.render(cx);
  assert.equal(v.runTask, null, 'back to the tasks, on the next one that waits'); assert.equal(v.sel, 'task-a');
  assert.equal(text(find(tree, 'run-notice')), 'Acceptance saved.');
  assert.equal(text(find(tree, 'run-summary')), '2 tasks: 1 needs you · 1 done');
});

test('Ask for changes is typed in the panel and sent with ⌘↵; with no attempts left it prepares a follow-up instead', async () => {
  const { v, cx } = await runs([ready('a'), ready('b', { round: 2 })]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx); v.navKey({ key: 'enter' }, cx); v.render(cx);
  v.navKey({ key: 'r' }, cx);
  let tree = v.render(cx);
  assert.ok(find(tree, 'task-changes-field')); assert.equal(find(tree, 'task-accept'), null);
  assert.match(text(tree), /Starts 2nd try \(last\): write, then review\./);
  assert.equal(find(tree, 'task-send-changes').isDisabled, true);
  v.runChange.submit({ secondary: true }, cx); await flush();
  assert.deepEqual(decided(), [], 'empty feedback is not sent');
  v.runChange.type('Keep the legend on one line\n', cx);
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); await flush();
  assert.deepEqual(decided(), [], 'typing never accepts');
  v.runChange.submit({ secondary: false }, cx); await flush();
  assert.deepEqual(decided(), [], 'plain Enter is a line break');
  answers([{ ...v.workflowTasks[0], state: 'ready' }, v.workflowTasks[1]]);
  v.runChange.submit({ secondary: true }, cx); await flush();
  assert.deepEqual(decided(), [{ action: 'decide', taskId: 'a', outcome: 'changes', text: 'Keep the legend on one line', revision: 'rev-a' }]);
  assert.equal(v.runTask, null); assert.equal(v.runChange.value(), '');
  assert.equal(text(find(v.render(cx), 'run-notice')), 'Feedback saved. The next result will return for your review.');

  click(find(v.render(cx), 'task-review-b'), cx); click(find(v.render(cx), 'task-changes'), cx);
  tree = v.render(cx);
  assert.match(text(tree), /No attempts left: this prepares a follow-up task for you to start\./);
  v.navKey({ key: 'escape' }, cx);
  assert.equal(v.runChangeFor, null); assert.equal(v.runTask, 'b', 'Esc drops the request, not the task');
  click(find(v.render(cx), 'task-changes'), cx); v.runChange.type('Fix the header', cx);
  click(find(v.render(cx), 'task-send-changes'), cx); await flush();
  assert.equal(decided().length, 1, 'nothing is sent for a spent task');
  assert.deepEqual(windows(), [{ role: 'workflow', goalId: 'g', taskId: 'b', followUp: 'changes', text: 'Fix the header' }]);
});

test('See the diff opens the run window on that task’s result; Esc goes back a level at a time', async () => {
  const { v, cx } = await runs([ready('a'), stuck('d')]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-a'), cx);
  v.navKey({ key: 'd' }, cx);
  assert.deepEqual(windows(), [{ role: 'workflow', goalId: 'g', taskId: 'a', tab: 'Changes' }]);
  click(find(v.render(cx), 'task-diff'), cx);
  assert.equal(windows().length, 2);
  v.navKey({ key: 'escape' }, cx); v.render(cx);
  assert.equal(v.runTask, null); assert.equal(v.sel, 'task-a'); assert.equal(fake.stored[GOAL_SCOPE], 'g');
  v.navKey({ key: 'escape' }, cx); v.render(cx);
  assert.equal(fake.stored[GOAL_SCOPE], null); assert.equal(v.sel, 'goal-g');

  fake.props = { role: 'workflow', goalId: 'g', taskId: 'a', tab: 'Changes', overlay: 'o' }; fake.stored['relevo.runs.mode'] = 'sessions';
  save([ready('a'), stuck('d')]);
  const win = new Workflow(), wcx = fakeCx(); win.init({}, wcx); await flush();
  assert.deepEqual([win.selected, win.tab], ['a', 'Changes']);
  assert.ok(find(win.render(), 'workflow-review-diff'));
  fake.stored['relevo.runs.request'] = { goalId: 'g', taskId: 'd', at: Date.now() + 1000 };
  win.render();
  assert.deepEqual([win.selected, win.tab, win.filter], ['d', 'Overview', 'Needs me'], 'More and Back to decision open the summary');
  win.close();
});

test('a stuck task in detail offers the follow-up, never Accept; a task that vanishes closes its view', async () => {
  const { v, cx } = await runs([stuck('d'), ready('a')]);
  click(find(v.render(cx), 'goal-action-g'), cx); v.render(cx); v.sel = 'task-d'; v.navKey({ key: 'enter' }, cx);
  let tree = v.render(cx);
  assert.equal(v.runTask, 'd'); assert.equal(find(tree, 'task-accept'), null); assert.equal(find(tree, 'task-effect'), null);
  assert.match(text(find(tree, 'task-status')), /^Stuck · /);
  v.expanded['how-d'] = true; tree = v.render(cx);
  assert.equal(text(find(tree, 'task-leg-you')), 'You decide what happens next');
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); v.navKey({ key: 'r' }, cx); await flush();
  assert.deepEqual(decided(), []); assert.equal(v.runChangeFor ?? null, null);
  click(find(tree, 'task-follow-up'), cx);
  assert.deepEqual(windows(), [{ role: 'workflow', goalId: 'g', taskId: 'd', followUp: 'blocked' }]);
  v.workflowTasks = [ready('a')]; tree = v.render(cx);
  assert.equal(v.runTask, null); assert.ok(find(tree, 'task-a'));
});

test('an unreadable task state still draws the runs, as status unavailable', async () => {
  fake.files[goalsPath()] = JSON.stringify(saveGoal(emptyGoals(), goal, 0));
  fake.files[STATE] = '{broken';
  const v = new Inbox(), cx = fakeCx(); v.init({}, cx); await flush();
  fake.stored[GOAL_MODE] = true;
  assert.match(text(v.render(cx)), /status unavailable/);
});

test('a change request left open in Runs does not take the keys of Reviews', async () => {
  const { v, cx } = await runs([ready('a')]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-a'), cx);
  v.navKey({ key: 'r' }, cx); assert.equal(v.runChangeFor, 'a');
  fake.stored[GOAL_MODE] = false; v.render(cx);
  v.navKey({ key: 'm' }, cx);
  assert.equal(v.reviewView(), 'maintenance');
});

test('in a task, keys it does not use keep their default', async () => {
  const { v, cx } = await runs([ready('a')]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-a'), cx);
  let stopped = 0; cx.stop_propagation = () => { stopped++; };
  v.navKey({ key: 'tab' }, cx);
  assert.equal(stopped, 0);
  v.navKey({ key: 'a' }, cx);
  assert.equal(stopped, 1);
});

test('a follow-up asked of the run window is prepared once: a reloaded pane does not refill the draft', async () => {
  const { v, cx } = await runs([stuck('d', { criteria: 'Rows fit' })]);
  click(find(v.render(cx), 'goal-action-g'), cx); v.render(cx);
  click(find(v.render(cx), 'task-follow-up-d'), cx);
  assert.ok(asked().at > 0, 'the ask carries a stamp');
  fake.props = { ...asked(), overlay: 'o' }; fake.stored['relevo.runs.mode'] = 'sessions';
  const open = async () => { const win = new Workflow(), wcx = fakeCx(); win.init({}, wcx); await flush(); return win; };
  let win = await open();
  assert.equal(win.form.title.value(), 'Follow up: Task d'); assert.equal(win.explicitNew, true);
  win.close();
  win = await open();
  assert.equal(win.form.title.value(), '', 'the reload does not write the draft again');
  assert.deepEqual([win.selected, win.explicitNew], ['d', false], 'it only selects the task');
  win.close();
  click(find(v.render(cx), 'task-follow-up-d'), cx);
  fake.props = { ...asked(), overlay: 'o' };
  win = await open();
  assert.equal(win.form.title.value(), 'Follow up: Task d', 'asking again is a new ask');
  assert.ok(fake.stored['relevo.runs.applied'].length <= 20);
  win.close();
});

test('a change request sent as a follow-up stays typed until the run window takes it', async () => {
  const { v, cx } = await runs([ready('b', { round: 2, criteria: 'Rows fit' })]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-b'), cx);
  click(find(v.render(cx), 'task-changes'), cx); v.runChange.type('Fix the header', cx);
  click(find(v.render(cx), 'task-send-changes'), cx); await flush();
  let tree = v.render(cx); await flush();
  assert.equal(text(find(tree, 'run-notice')), 'Sent to the run window.');
  assert.equal(v.runChange.value(), 'Fix the header', 'nothing is lost while the window has not answered');
  assert.ok(find(tree, 'task-changes-field'));
  assert.equal(fake.stored['relevo.runs.followup'], asked().at);

  fake.props = { ...asked(), overlay: 'o' }; fake.stored['relevo.runs.mode'] = 'sessions';
  const win = new Workflow(), wcx = fakeCx(); win.init({}, wcx); await flush();
  assert.match(win.form.criteria.value(), /Requested changes: Fix the header$/);
  assert.equal(fake.stored['relevo.runs.followup'], null, 'the window says it took the follow-up');
  win.close();
  v.render(cx); await flush(); tree = v.render(cx);
  assert.equal(v.runChange.value(), ''); assert.equal(find(tree, 'task-changes-field'), null);
  assert.equal(text(find(tree, 'run-notice')), 'The follow-up is ready in the run window.');
  assert.equal(decided().length, 0, 'a spent task is never sent feedback');
});

test('a notice or an error leaves with the run or task it was said on, whatever moved the view', async () => {
  const other = newGoal('h', 'Another run');
  const { v, cx } = await runs([ready('a'), ready('b'), { ...ready('c'), goalId: 'h' }], [goal, other]);
  const said = () => { const tree = v.render(cx); return [text(find(tree, 'run-notice')), text(find(tree, 'run-error'))]; };
  const say = () => { v.runNotice = 'Acceptance saved.'; v.runError = 'Action needs attention: locked'; };
  click(find(v.render(cx), 'goal-action-g'), cx); v.render(cx);
  say(); assert.deepEqual(said(), ['Acceptance saved.', 'Action needs attention: locked'], 'a redraw in place keeps them');
  fake.stored[GOAL_SCOPE] = 'h';
  assert.deepEqual(said(), ['', ''], 'another run opened from a command');
  say(); v.runTask = 'c';
  assert.deepEqual(said(), ['', ''], 'a task opened');
  say(); fake.stored[GOAL_MODE] = false; v.render(cx); fake.stored[GOAL_SCOPE] = null; fake.stored[GOAL_MODE] = true;
  assert.deepEqual(said(), ['', ''], 'the run closed while Reviews was showing');
  say(); v.navKey({ key: 'j' }, cx);
  assert.deepEqual(said(), ['Acceptance saved.', 'Action needs attention: locked'], 'moving the selection is not leaving');
});

test('a worktree task lists its changed files, and d or a file opens that change in the review pane, not the run window', async () => {
  const wt = { path: '/wt/app-run', base: '/work/app', baseCommit: 'b'.repeat(40), reviewedTree: 'c'.repeat(40), branch: 'run/a' };
  const list = [{ path: 'slug.js', added: 6, removed: 1 }, { path: 'img.png', added: 0, removed: 0, binary: true }];
  const asks = [];
  fake.exec = (cmd, args) => {
    if (cmd === 'git' && args.includes('--show-toplevel')) return { code: 0, stdout: '/work/app\n' };
    if (!/cli\.mjs$/.test(args[0] ?? '')) return null;
    const payload = JSON.parse(args.at(-1)); asks.push(payload.action);
    return payload.action === 'task-diff' ? { code: 0, stdout: JSON.stringify({ result: { taskId: 'a', root: '/work/app', fromCommit: wt.baseCommit, toCommit: wt.reviewedTree, files: 2, added: 6, removed: 1, list } }) } : null;
  };
  const { v, cx } = await runs([ready('a', { worktree: wt })]);
  click(find(v.render(cx), 'goal-action-g'), cx); click(find(v.render(cx), 'task-review-a'), cx);
  v.render(cx); await flush();
  const view = v.render(cx);
  assert.match(text(find(view, 'task-files')), /^2 files changed.*\+6.*−1.*d Review.*slug\.js.*\+6.*−1.*img\.png.*binary/, 'the files show without a click');
  assert.equal(text(find(view, 'task-diff')), 'd Review');
  assert.equal(find(view, 'task-diff').fill, t.solid, 'while it waits on you, Review is a main action');
  assert.equal(text(find(view, 'task-decision')).includes('See the diff'), false, 'the bar leaves the diff to the files');
  v.navKey({ key: 'd' }, cx); await flush();
  assert.deepEqual(asked(), { role: 'review-diff', root: '/work/app', terminal: null, pr: null,
    range: { from: wt.baseCommit, to: wt.reviewedTree, label: 'Task a · as reviewed' } });
  click(find(v.render(cx), 'task-file-0'), cx); await flush();
  assert.equal(asked().range.file, 'slug.js');
  assert.equal(windows().filter((w) => w.role === 'workflow').length, 0);
  v.render(cx); v.render(cx);
  assert.equal(asks.filter((a) => a === 'task-diff').length, 1, 'read once per change it keeps');
});

test('a run that is starting says in Runs what it waits on, and Trust and continue answers only a question still on screen', async () => {
  const { RUN_LAUNCH } = await import('../run-launch.js');
  const claude = ' ❯ No, exit\n   Yes, I trust this folder\n';
  let screen = claude;
  const asks = [];
  fake.exec = (cmd, args) => { if (cmd !== 'hc') return null; asks.push(args.join(' ')); return args[0] === 'read' ? { code: 0, stdout: screen } : { code: 0, stdout: '' }; };
  fake.stored[RUN_LAUNCH] = { goalId: 'g', words: '“t-1 · build” asks whether to trust the run\'s worktree before it starts.', trust: { address: 't1' }, at: Date.now() };
  const { v, cx } = await runs([]);
  const view = v.render(cx);
  assert.match(text(view), /asks whether to trust the run's worktree/);
  click(find(view, 'goal-action-g'), cx); await flush();
  assert.deepEqual(asks, ['read t1 --lines 0', 'keys t1 down enter']);
  screen = 'Ask Claude anything';
  click(find(v.render(cx), 'goal-action-g'), cx); await flush();
  assert.equal(asks.filter((a) => a.startsWith('keys')).length, 1, 'an agent that already started gets no keys');
  fake.stored[RUN_LAUNCH] = { ...fake.stored[RUN_LAUNCH], at: Date.now() - 600000 };
  assert.match(text(v.render(cx)), /needs a plan before agents start/, 'a launch left behind stops showing');
});

test('an accepted run that fixes a pull request offers Push to its branch, and says when GitHub refuses it', async () => {
  const wt = { path: '/wt/fix-7', base: '/work/app', baseCommit: 'b'.repeat(40), branch: 'run/fix-7', prHead: 'fix/search', prUrl: 'https://github.com/me/app/pull/7', commit: 'c'.repeat(40) };
  const asks = [];
  let refuse = false;
  fake.exec = (cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? '')) return null;
    const p = JSON.parse(args.at(-1)); asks.push(p.action);
    if (p.action === 'worktree-push' && refuse) return { code: 1, stdout: JSON.stringify({ error: 'fix/search moved on GitHub since the run started; nothing was pushed' }) };
    return p.action === 'task-diff' ? { code: 0, stdout: JSON.stringify({ result: { root: '/work/app', fromCommit: wt.baseCommit, toCommit: wt.commit, files: 0, list: [] } }) } : null;
  };
  const { v, cx } = await runs([task('a', 'accepted', { worktree: wt, attempts: [wrote(), reviewed()] })]);
  v.expanded['more-run-rest'] = true; v.openRun(goal, cx, 'a'); v.render(cx); v.navKey({ key: 'enter' }, cx); v.render(cx); await flush();
  refuse = true;
  click(find(v.render(cx), 'task-push'), cx); await flush();
  assert.match(text(v.render(cx)), /Not pushed: fix\/search moved on GitHub/);
  assert.equal(asks.filter((a) => a === 'worktree-push').length, 1);
});

test('accepting a pull request fix sends one command that also pushes it, told once here and kept in the task for a panel that closed', async () => {
  const accept = async (more, answer, { closes = false } = {}) => {
    resetFake();
    const sent = [], { v, cx } = await runs([ready('a', { worktree: { path: '/wt/a', branch: 'run/a', ...more } })]);
    fake.exec = (cmd, args, opts) => {
      if (!/cli\.mjs$/.test(args?.[0] ?? '')) return null;
      const { action, push } = JSON.parse(args.at(-1)); sent.push([action, push ?? false, opts?.timeout ?? null]);
      if (closes) { v.close(); cx.dispose(); }
      return { code: answer.error ? 1 : 0, stdout: JSON.stringify(answer) };
    };
    v.decideRun(v.workflowTasks[0], 'accept', cx); await flush();
    return { v, cx, sent };
  };
  const fix = { prHead: 'fix/search' }, once = [['decide', true, 300000]];
  let { v, sent } = await accept(fix, { result: { pushed: 'abc' } });
  assert.deepEqual(sent, once);
  assert.match(v.runNotice, /^Pushed to fix\/search\./);
  ({ v, sent } = await accept(fix, { result: { pushError: 'fix/search moved' } }));
  assert.deepEqual([sent, v.runError], [once, 'Not pushed: fix/search moved']);
  ({ v } = await accept(fix, { result: { commitError: 'hook failed' } }));
  assert.match(v.runNotice, /not committed: hook failed/);
  ({ v } = await accept(fix, { error: 'state locked' }));
  assert.match(v.runError, /state locked/);
  ({ sent } = await accept({}, { result: {} }));
  assert.deepEqual(sent, [['decide', false, null]]);

  const left = await accept(fix, { result: { pushError: 'fix/search moved' } }, { closes: true });
  assert.deepEqual([left.sent, fake.notices, left.v.runError ?? null], [once, [], null], 'a closed panel hears nothing');
  const wt = { path: '/wt/a', branch: 'run/a', prHead: 'fix/search', baseBranch: 'main', baseCommit: 'c'.repeat(40), commit: 'd'.repeat(40), pushError: 'fix/search moved' };
  const next = await runs([task('a', 'accepted', { worktree: wt, attempts: [wrote(), reviewed()] })]);
  next.v.expanded['more-run-rest'] = true; next.v.openRun(goal, next.cx, 'a'); next.v.render(next.cx); next.v.navKey({ key: 'enter' }, next.cx);
  assert.equal(text(find(next.v.render(next.cx), 'task-push-error')), 'Not pushed: fix/search moved');
});

test('a draft pull request opens as a run from scratch is accepted, says why when it can not, and is described by the run', async () => {
  const { draftBody, draftOnAccept, decidePayload } = await import('../lib/workflow-navigation.js');
  const own = { worktree: { branch: 'run/a' } };
  assert.deepEqual([draftOnAccept(own), draftOnAccept({ worktree: { branch: 'run/a', prHead: 'fix/x' } }), draftOnAccept({ worktree: { branch: 'run/a', pr: 'https://x' } }), draftOnAccept({}), draftOnAccept(own, false)],
    [true, false, false, false, false]);
  assert.equal(decidePayload({ id: 'a', revision: 'r', ...own }, 'changes', 'x').openPR, undefined);
  const body = draftBody(ready('a', { criteria: 'Ready results first', checksResult: [{ argv: ['npm', 'test'], code: 0 }],
    attempts: [{ ...wrote(), report: { status: 'completed', summary: 'Sorted ready first', details: ['list.js reorders'], notProven: ['Large lists'] } },
      reviewed('completed', { summary: 'Looks right', findings: [{ level: 'minor', where: 'list.js:3', issue: 'Name it' }] })] }));
  assert.match(body, /^Ready results first\n\n## What changed\nSorted ready first\n- list\.js reorders\n\nChecks: npm test passed\.\n\n## Independent review\nLooks right\n- \[minor\] list\.js:3: Name it\n\n## Not verified\n- Large lists$/);
  answers([{ ...ready('a', own), state: 'accepted' }]);
  fake.exec = ((answer) => (cmd, args) => { const out = answer(cmd, args); if (!out) return out;
    const p = JSON.parse(args.at(-1)); return p.action === 'decide' ? { stdout: JSON.stringify({ ...JSON.parse(out.stdout), result: { prError: 'no origin remote' } }) } : out; })(fake.exec);
  const { v, cx } = await runs([ready('a', own)]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx); v.navKey({ key: 'enter' }, cx); v.render(cx);
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); await flush();
  assert.equal(decided().at(-1).openPR, true);
  assert.match(v.runNotice, /Accepted and committed; the draft pull request didn't open: no origin remote/);
});

test('accepting says when the commit did not land', async () => {
  const own = { worktree: { path: '/wt/app-run', base: '/work/app', branch: 'run/a', prHead: 'feat/x' }, revision: 'r1' };
  answers([{ ...ready('a', own), state: 'accepted' }]); fake.execs = [];
  fake.exec = ((answer) => (cmd, args) => { const out = answer(cmd, args); if (!out) return out;
    return JSON.parse(args.at(-1)).action === 'decide' ? { stdout: JSON.stringify({ ...JSON.parse(out.stdout), result: { commitError: 'Finish or abort the merge' } }) } : out; })(fake.exec);
  const { v, cx } = await runs([ready('a', own)]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx); v.navKey({ key: 'enter' }, cx); v.render(cx);
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx); await flush();
  assert.equal(v.runNotice, 'Accepted, but not committed: Finish or abort the merge');
  assert.ok(!fake.execs.some((line) => line.includes('worktree-push')), 'what was not committed is not pushed');
});

test('a run whose tasks were all cancelled says so, not that it needs a plan, and a second opinion counts its review', async () => {
  const { runCostLine } = await import('../lib/run-compare.js');
  const row = (tasks) => runRow(goal, runBucket(tasks, 'g'), { engine: { enabled: true } });
  assert.deepEqual(row([task('x', 'cancelled')]), { group: 'ready', turn: 'old', now: 'cancelled', action: { kind: 'open', label: 'Open' } });
  assert.equal(row([task('x', 'cancelled'), task('y', 'cancelled')]).now, 'all its tasks cancelled');
  assert.equal(row([task('x', 'accepted'), task('y', 'cancelled')]).now, 'finished, everything accepted');
  const opinion = task('o', 'needs_you', { reviewOnly: true, attempts: [reviewed()], checks: [['npm', 'test']], checksResult: [{ code: 1 }] });
  assert.deepEqual(runCostLine(goal, runBucket([opinion], 'g'), { minutes: 2, total: 0 }).rest, ['1 review', '0 of 1 check passed']);
  assert.deepEqual(runCostLine(goal, runBucket([writing('e')], 'g'), { minutes: 2, total: 0 }).rest, ['1 attempt']);
});

test('a fix run says how many deep review majors are left; Ask to fix marks findings and Send asks for them in full', async () => {
  const pr = { url: 'https://github.com/me/app/pull/7', number: 7 };
  const deep = task('rv', 'needs_you', { goalId: 'other', reviewOnly: true, executor: null, pr, attempts: [reviewed('changes_requested',
    { findings: [{ level: 'major', where: 'src/b.js', issue: 'No test', fix: 'Add one' }, { level: 'major', where: 'src/c.js', issue: 'Leaks the timer' }] })] });
  const fix = ready('a', { worktree: { branch: 'run/a', prHead: 'feat/x', prUrl: pr.url }, attempts: [wrote(), reviewed('completed',
    { findings: [{ level: 'minor', where: 'x.js', issue: 'Name it' }, { level: 'minor', where: 'y.js', issue: 'Trim it' }] })] });
  const { v, cx } = await runs([fix, deep]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx); v.navKey({ key: 'enter' }, cx);
  let tree = v.render(cx);
  assert.equal(text(find(tree, 'task-status')), 'Ready to accept · npm test passed · Team Haiku approved · 2 majors from the deep review left');
  assert.equal(find(tree, 'task-status').ink, t.ansi3, 'in the warning tone, not as approved');
  assert.equal(text(find(tree, 'task-fix-outcome-ask-all')), 'Ask to fix all (2)');
  assert.equal(text(find(tree, 'notes-a-ask-all')), 'Ask to fix all (2)');
  assert.equal(find(tree, 'task-picks'), null, 'nothing marked, no Send');
  assert.equal(find(tree, 'task-accept').fill, t.accent, 'the decision is the one filled button');
  assert.equal(find(tree, 'task-diff').fill, null, 'beside it, the diff is outlined');
  click(find(tree, 'task-fix-outcome-left-0-ask'), cx); tree = v.render(cx);
  assert.equal(find(tree, 'task-picks-send').fill, t.solid, 'with something marked to fix, Send takes the fill');
  assert.equal(find(tree, 'task-accept').fill, null);
  assert.equal(find(tree, 'task-accept').stroke, t.border);
  assert.equal(text(find(tree, 'task-fix-outcome-left-0-ask')), 'To fix');
  assert.equal(v.runChangeFor, null, 'marking opens no text field');
  assert.match(text(find(tree, 'task-picks')), /^1 to fix Starts 2nd try \(last\)/);
  click(find(tree, 'notes-a-ask-all'), cx); tree = v.render(cx);
  assert.equal(text(find(tree, 'notes-a-ask-all')), 'All to fix (2)');
  assert.equal(text(find(tree, 'notes-a-f-0-ask')), 'To fix', 'all marks each one');
  click(find(tree, 'notes-a-f-0-ask'), cx); tree = v.render(cx);
  assert.equal(text(find(tree, 'notes-a-f-0-ask')), 'Ask to fix', 'a second click unmarks');
  assert.equal(text(find(tree, 'notes-a-ask-all')), 'Ask to fix all (2)');
  click(find(tree, 'task-fix-outcome-ask-all'), cx); tree = v.render(cx);
  assert.match(text(find(tree, 'task-picks')), /^3 to fix/);
  v.fixNote.set_value('Keep the public API.');
  answers([{ ...fix, state: 'ready' }, deep]);
  click(find(tree, 'task-picks-send'), cx); await flush();
  assert.equal(decided().at(-1).text, [
    'Fix these 3 findings. Check each against the code first; if one is not a bug or not worth fixing, say why in your report instead.',
    '1. [major] src/b.js — No test\n   Fix: Add one\n   Found by: Team Haiku', '2. [minor] y.js — Trim it', '3. [major] src/c.js — Leaks the timer\n   Found by: Team Haiku',
    'Also: Keep the public API.'].join('\n\n'));
  assert.equal(v.fixPicks, null, 'sent, the marks clear');
});

test('a stuck worktree run shows its findings to mark and tries again in place with them', async () => {
  const wt = { branch: 'run/d', base: '/work/app', path: '/work/app' };
  const { v, cx } = await runs([stuck('d', { worktree: wt, attempts: [wrote(), reviewed('changes_requested', { summary: 'Two left.',
    findings: [{ level: 'major', where: 'ui.js', issue: 'row is cut', fix: 'Wrap it' }, { level: 'minor', where: 'nav.js', issue: 'Name it' }] })] })]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx); v.navKey({ key: 'enter' }, cx);
  let tree = v.render(cx);
  assert.equal(text(find(tree, 'task-why-text-d')), 'Why Two left.', 'the findings show as cards, not again here');
  assert.match(text(find(tree, 'task-picks')), /^All 2 findings to fix One more try in its worktree/);
  assert.equal(find(tree, 'task-picks-clear'), null);
  click(find(tree, 'notes-d-f-1-ask'), cx); tree = v.render(cx);
  assert.match(text(find(tree, 'task-picks')), /^1 to fix/);
  v.fixNote.set_value('Keep it short.');
  answers([{ ...stuck('d', { worktree: wt }), state: 'ready' }]);
  click(find(tree, 'task-picks-send'), cx); await flush();
  const sent = calls(/"action":"retry"/).map((line) => JSON.parse(line.slice(line.indexOf('{'))));
  assert.deepEqual(sent, [{ action: 'retry', taskId: 'd', text: 'Fix this finding. Check each against the code first; if one is not a bug or not worth fixing, say why in your report instead.\n\n1. [minor] nav.js — Name it\n\nAlso: Keep it short.' }]);
  assert.match(v.runNotice, /^Trying again/);
});

test('accepting the last open task of a run goes back to the runs, on that run, with what happened', async () => {
  const wt = { path: '/wt/fix-7', base: '/work/app', baseCommit: 'b'.repeat(40), branch: 'run/fix-7', prHead: 'fix/search', prUrl: 'https://github.com/me/app/pull/7' };
  const accepted = { ...ready('a', { worktree: wt }), state: 'accepted', worktree: { ...wt, commit: 'c'.repeat(40) } };
  answers([accepted]);
  const { v, cx } = await runs([ready('a', { worktree: wt })]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx); v.navKey({ key: 'enter' }, cx); v.render(cx);
  assert.equal(v.runTask, 'a');
  v.navKey({ key: 'a' }, cx); v.navKey({ key: 'enter' }, cx);
  for (let i = 0; i < 4; i++) await flush();
  const tree = v.render(cx);
  assert.equal(fake.stored[GOAL_SCOPE], null, 'the run list, not the task');
  assert.equal(v.sel, 'goal-g', 'on the run just finished');
  assert.match(text(find(tree, 'run-notice')), /^Pushed to fix\/search/);
});

test("the mouse's back button goes up from a task to its run and to the runs, and forward goes back in", async () => {
  const { v, cx } = await runs([ready('a'), ready('b')]);
  v.navKey({ key: 'j' }, cx); v.navKey({ key: 'enter' }, cx); v.render(cx);
  v.navKey({ key: 'enter' }, cx);
  const root = () => find(v.render(cx), 'relevo-inbox');
  assert.equal(v.runTask, 'a');
  root().handlers['on_mouse_down:back']({}, cx);
  assert.deepEqual([v.runTask, fake.stored[GOAL_SCOPE]], [null, 'g']);
  root().handlers['on_mouse_down:back']({}, cx);
  assert.deepEqual([v.runTask, fake.stored[GOAL_SCOPE]], [null, null]);
  root().handlers['on_mouse_down:forward']({}, cx);
  assert.deepEqual([v.runTask, fake.stored[GOAL_SCOPE]], [null, 'g']);
  // Forward is one step: the task left before the run is not reopened.
  root().handlers['on_mouse_down:forward']({}, cx);
  assert.equal(v.runTask, null);
});

test('a pending reviewer trust prompt surfaces in runRow and open runView even when tasks exist, and surfaces refusal errors in #run-error', async () => {
  const { RUN_LAUNCH } = await import('../run-launch.js');
  const { PROVIDERS } = await import('../lib/providers.js');
  const reviewerArgs = PROVIDERS.codex.runArgs({ role: 'reviewer', home: '/home/test/.config/herdr-app', root: '/w/app', config: {} });
  const trust = { address: 't-rev', reviewer: { key: 'codex', args: reviewerArgs, root: '/w/app' } };
  const launch = { goalId: 'g', words: 'Codex asks whether to trust the run\'s worktree.', trust, at: Date.now() };

  // runRow surfaces trust action even when tasks already exist, while non-trust launch stays gated on empty tasks.
  const existing = runBucket([writing('e')], 'g');
  const withTrust = runRow(goal, existing, { engine: { enabled: true }, launch });
  assert.equal(withTrust.group, 'me');
  assert.equal(withTrust.hot, true);
  assert.equal(withTrust.now, launch.words);
  assert.deepEqual(withTrust.action, { kind: 'trust', label: 'Trust and continue', trust });

  const withoutTrust = runRow(goal, existing, { engine: { enabled: true }, launch: { ...launch, trust: null } });
  assert.equal(withoutTrust.group, 'flight');
  assert.equal(withoutTrust.action.kind, 'open');

  // Open runView with existing tasks shows the trust button; refusal renders in #run-error, sends zero keys, and clears trustBusy.
  let resolveCheck;
  let checks = 0;
  fake.exec = (cmd, argv) => (cmd === 'hc' && argv[0] === 'read' ? { code: 0, stdout: 'Trust this folder?\n› 1. Trust and continue\n' } : { code: 0, stdout: '' });
  fake.codexConfigCheck = () => {
    checks += 1;
    return new Promise((resolve) => { resolveCheck = resolve; });
  };
  fake.stored[RUN_LAUNCH] = launch;
  fake.stored[GOAL_SCOPE] = 'g';
  const { v, cx } = await runs([writing('e')]);
  let tree = v.render(cx);
  const btn = find(tree, 'run-action-g');
  assert.ok(btn, 'runView renders Trust and continue above tasks');
  assert.equal(text(btn), 'Trust and continue');

  // Double-click while in flight only starts one re-check.
  click(btn, cx);
  assert.equal(v.trustBusy, true);
  click(btn, cx);
  await flush();
  assert.equal(checks, 1, 'second click while busy does not duplicate re-check');
  assert.equal(find(v.render(cx), 'run-action-g').isDisabled, true);

  resolveCheck({ code: 0, stdout: `${JSON.stringify({ realCwd: '/w/app', trustLevel: 'trusted', layers: [{ type: 'project', disabledReason: null }] })}\n`, stderr: '' });
  await flush();
  tree = v.render(cx);
  assert.equal(v.trustBusy, false, 'trustBusy clears after refusal');
  assert.match(text(find(tree, 'run-error')), /project config/);
  assert.deepEqual(calls(/^hc keys /), [], 'zero keys sent on refusal');

  // After refusal clears, clicking again when clean succeeds and clears #run-error.
  fake.codexConfigCheck = () => ({ code: 0, stdout: `${JSON.stringify({ realCwd: '/w/app', trustLevel: 'trusted', layers: [] })}\n`, stderr: '' });
  click(find(tree, 'run-action-g'), cx);
  await flush();
  tree = v.render(cx);
  assert.equal(find(tree, 'run-error'), null);
  assert.deepEqual(calls(/^hc keys /), ['hc keys t-rev enter']);
});

test('a task whose reviewer did not open is stuck: it says why and offers Try again in the list, the run and the task', async () => {
  const openFailed = task('rfail', 'needs_review', {
    reviewer: null,
    reviewLater: { account: 'codex', label: 'Codex' },
    reviewerOpenError: `Codex did not start in Reviewer · run-1\n${'/long/path'.repeat(20)} (the cause)`,
    checks: [['npm', 'test']],
    checksResult: [{ argv: ['npm', 'test'], code: 0 }],
    attempts: [wrote('Implemented cleanly.')],
  });
  assert.equal(taskTurn(openFailed), 'stuck');
  assert.deepEqual(runRow(goal, runBucket([openFailed], 'g'), { engine: { enabled: true } }), {
    group: 'me', turn: 'stuck', hot: true,
    now: 'stuck: Codex did not start in Reviewer · run-1',
    action: { kind: 'retry-reviewer', label: 'Try again', taskId: 'rfail' },
  });
  assert.equal(taskReason(openFailed), 'Codex did not start in Reviewer · run-1');
  const whole = `Codex did not start in Reviewer · run-1 ${'/long/path'.repeat(20)} (the cause)`;
  assert.deepEqual(stuckFindings(openFailed), [whole], 'the cause can come last');
  const legs = taskLegs(openFailed);
  assert.deepEqual(legs.find((l) => l.id === 'reviewer'), {
    id: 'reviewer', who: 'Codex', at: null, state: 'bad', what: 'did not open',
  });
  assert.deepEqual(legs.find((l) => l.id === 'you'), {
    id: 'you', who: 'You', at: null, now: false, state: 'you', what: 'try opening the reviewer again',
  });
  assert.deepEqual(statusWords(openFailed), {
    head: 'Stuck', tone: 'blocked', text: 'Stuck · npm test passed · reviewer did not open',
  });

  const { v, cx } = await runs([openFailed]);
  let tree = v.render(cx);
  assert.equal(text(find(tree, 'runs-leg-me')), 'NEEDS ME 1');
  assert.equal(text(find(tree, 'goal-action-g')), 'Try again');
  assert.match(text(find(tree, 'goal-now-g')), /stuck: Codex did not start/);

  v.openRun(goal, cx, 'rfail');
  tree = v.render(cx);
  assert.equal(text(find(tree, 'task-why-text-rfail')), `Why ${whole}`);
  assert.equal(text(find(tree, 'task-next-rfail')), 'Next Try again');

  v.resetRun('rfail');
  tree = v.render(cx);
  assert.equal(text(find(tree, 'task-retry-reviewer')), 'Try again');
  assert.equal((text(tree).match(/Try again/g) ?? []).length, 1, 'shown once in the task');
});

// A run waiting for its late reviewer, and the process that opens it, whose own steps open-reviewer.test.mjs tries.
// `open.fails`: why it can't open; `open.wait`: what it waits on; `refuse`: actions the coordinator turns down.
async function lateReviewer(open, more = {}) {
  const waiting = task('t1', 'needs_review', { reviewer: null, reviewLater: { account: 'codex', label: 'Codex' }, waitsFor: 'Opening its reviewer', worktree: { branch: 'run/feat-x' }, attempts: [wrote()], ...more });
  const saved = () => JSON.parse(fake.files[STATE]).tasks;
  const change = (next) => save(saved().map((x, i) => (i ? x : { ...x, ...next })));
  const sent = [], marks = [];
  const answer = (result) => ({ code: 0, stdout: JSON.stringify({ doc: { tasks: saved(), engine: { enabled: true } }, result }) });
  const opening = async (asked) => {
    const mark = `m-${marks.length + 1}`; marks.push(mark);
    change({ reviewerOpening: { mark, opening: asked, pid: 1, at: Date.now(), ask: null, root: '/w/run' } });
    let why = open.fails ?? null;
    try { await open.wait?.(); } catch (error) { why = error.message; }
    change({ reviewerOpening: null });
    if (!why) { change({ reviewer: { address: `r-${mark}`, label: 'Codex' }, waitsFor: null }); return { status: 'opened', ...(open.engine ? { error: open.engine } : {}) }; }
    if (open.refuse?.includes('reviewer-open-failed')) return { status: 'unsaved', error: why };
    if (saved()[0].reviewer || asked !== reviewerOpening(saved()[0])) return { status: 'stale' };
    change({ reviewerOpenError: why, reviewerLeft: mark, waitsFor: null });
    return { status: 'failed', error: why };
  };
  fake.exec = (cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? '')) return { code: 0, stdout: '' };
    const payload = JSON.parse(args.at(-1));
    if (payload.action === 'open-reviewer') { sent.push('open'); if (open.dies?.()) return { code: 137, stdout: '', stderr: '' }; return inTask(undefined, () => opening(payload.opening).then(answer)); }
    if (payload.action !== 'retry-reviewer-open') return { code: 0, stdout: '{}' };
    sent.push(payload.action);
    if (open.refuse?.includes(payload.action)) return { code: 1, stdout: JSON.stringify({ error: 'state locked' }) };
    change({ reviewerOpenError: null, reviewerRetries: (saved()[0].reviewerRetries ?? 0) + 1, waitsFor: 'Opening its reviewer' });
    return answer({ taskId: 't1' });
  };
  const { v, cx } = await runs([waiting]);
  const poll = async (tasks = saved()) => {
    save(tasks.map((x) => ({ ...x, moved: (x.moved ?? 0) + 1 }))); v.goalsKey = null; cx.fire(5000); await flush();
  };
  return { v, cx, sent, marks, waiting, poll, saved, row: () => text(find(v.render(cx), 'goal-now-g')), again: async () => { click(find(v.render(cx), 'goal-action-g'), cx); await flush(); } };
}
const failures = () => fake.notices.filter((n) => n.title === 'The reviewer did not open').length;
const closed = () => fake.runs.filter(([name]) => name === 'pane.close').map(([, args]) => args.pane);
// Terminals in one tab, each with the mark of the opening that made it, if any, and what runs in front of its shell.
const tabs = (...items) => {
  fake.spaces = [{ id: 's', tabs: [{ id: 'tab', name: 'Reviewer · feat-x' }] }];
  fake.panes = items.map(([address]) => ({ terminal: address, tab: 'tab', pane: `pane-${address}` }));
  fake.terminals = items.map(([address, mark, argv]) => ({ address, cwd: '/work/app', state: 'live', pid: 1, foreground: argv ? { pid: 2, argv } : { pid: 1, argv: ['/bin/zsh', '-li'] }, labels: mark ? { [OPENING_LABEL]: mark } : {} }));
};
const fails = async () => { throw Error('Codex did not start'); };

test('a reviewer that does not open says so once, and only Try again opens it again', async () => {
  const open = { fails: 'sandbox refused' }, { sent, waiting, poll, saved, row, again } = await lateReviewer(open);
  assert.match(row(), /stuck: sandbox refused/);
  await poll(); await poll();
  // A read begun before the failure was saved.
  await poll([waiting]);
  assert.deepEqual([sent, failures()], [['open'], 1]);

  await poll([{ ...waiting, reviewerOpenError: 'sandbox refused', waitsFor: null }]);
  open.fails = null;
  await again();
  assert.deepEqual(sent.slice(1), ['retry-reviewer-open', 'open']);
  assert.equal(saved()[0].reviewer.address, 'r-m-2');
});

test('one opening at a time: new work and a retry wait for the one under way, whose failure is not theirs', async () => {
  const gate = Promise.withResolvers(), open = { wait: () => gate.promise };
  const { sent, waiting, poll, saved, again } = await lateReviewer(open, { state: 'running' });
  const first = { ...waiting, state: 'needs_review' }, next = { ...first, attempts: [wrote(), { ...wrote(), id: 'a3' }] };
  await poll([first]);
  await poll([next]);
  assert.deepEqual(sent, ['open']);
  // Another window's opening failed.
  await poll([{ ...next, reviewerOpenError: 'Codex did not start', waitsFor: null }]);
  await again();
  assert.deepEqual(sent, ['open', 'retry-reviewer-open']);

  open.wait = null;
  gate.reject(Error('Codex did not start'));
  await flush();
  assert.deepEqual(sent.slice(2), ['open']);
  assert.deepEqual([saved()[0].reviewer.address, failures()], ['r-m-2', 0]);
});

test("another panel's opening shows here with its trust question, and is asked for once more only when it is past its time", async () => {
  const theirs = { mark: 'x', opening: 'a1:0', pid: 1, at: Date.now(), ask: 't9', root: '/real/w/run' };
  const { v, cx, sent, waiting, poll, saved } = await lateReviewer({ wait: () => new Promise(() => {}) }, { state: 'running' });
  await poll([{ ...waiting, state: 'needs_review', reviewerOpening: theirs }]);
  await poll(); await poll();
  assert.equal(sent.length, 1, 'the coordinator says whose it is');
  save([{ ...saved()[0], reviewerOpening: theirs }]); v.goalsKey = null; cx.fire(5000); await flush();
  const { words, trust } = v.liveLaunch('g');
  assert.equal(words, "Codex asks whether to trust the run's worktree.");
  assert.deepEqual([trust.address, trust.reviewer.key, trust.reviewer.root], ['t9', 'codex', '/real/w/run']);
  assert.ok(trust.reviewer.args.some((x) => String(x).includes('/real/w/run')));
  // Neither another run's launch nor a reviewer with no question hides it.
  v.workflowTasks = [{ ...waiting, id: 't0', reviewerOpening: { ...theirs, ask: null } }, ...v.workflowTasks];
  setShared(RUN_LAUNCH, { goalId: 'other', at: Date.now(), words: 'Starting', steps: [], trust: null });
  assert.equal(v.liveLaunch('g').trust?.address, 't9');
  assert.equal(v.liveLaunch('other').words, 'Starting');
  assert.equal(v.liveLaunch('none'), null);
  setShared(RUN_LAUNCH, null);
});

test('what a failed opening left closes once its task no longer waits on it, and nothing else in its tab does', async () => {
  const { sent, waiting, poll, saved, again } = await lateReviewer({ wait: fails }, { state: 'running' });
  await poll([{ ...waiting, state: 'needs_review' }]);
  assert.deepEqual(sent, ['open']);
  const failed = saved()[0], mine = [['other-window', 'other'], ['split'], ['r-old', 'm-1']];
  assert.equal(failed.reviewerLeft, 'm-1');
  tabs(...mine);
  await poll();
  assert.deepEqual(closed(), [], 'it stays while the task waits for Try again');
  await poll([{ ...failed, reviewerOpenError: null, reviewer: { address: 'r-old', label: 'Codex' } }]);
  assert.deepEqual(closed(), [], 'the reviewer of the task stays');
  await poll([failed]);
  await again();
  assert.deepEqual(closed(), ['pane-r-old']);

  for (const next of [{ state: 'cancelled' }, { state: 'accepted' }, { state: 'running' }]) {
    resetFake();
    const other = await lateReviewer({ wait: fails }, { state: 'running' });
    tabs(...mine);
    await other.poll([{ ...failed, ...next }]);
    assert.deepEqual(closed(), ['pane-r-old'], next.state);
  }
});

test('a panel that closes while a reviewer opens hears nothing: its process goes on, and the next panel finds how it ended', async () => {
  for (const [end, state] of [['resolve', { reviewer: 'r-m-1', error: null }], ['reject', { reviewer: null, error: 'Codex did not start' }]]) {
    resetFake();
    const gate = Promise.withResolvers(), { v, cx, sent, waiting, poll, saved } = await lateReviewer({ wait: () => gate.promise }, { state: 'running' });
    await poll([{ ...waiting, state: 'needs_review' }]);
    v.close(); cx.dispose();
    gate[end](Error('Codex did not start'));
    await flush();
    const [now] = saved();
    assert.deepEqual([sent, failures(), { reviewer: now.reviewer?.address ?? null, error: now.reviewerOpenError ?? null }], [['open'], 0, state]);
    const next = await runs([now]);
    assert.deepEqual(sent, ['open'], 'the next panel opens nothing');
    if (end === 'reject') assert.match(text(find(next.v.render(next.cx), 'goal-now-g')), /stuck: Codex did not start/);
  }
});

test('what a failed opening left stays while an open task uses its agent or another program runs in it', async () => {
  const failed = { reviewer: null, reviewLater: { account: 'codex', label: 'Codex' }, reviewerOpenError: 'Codex did not start', reviewerLeft: 'm-1', attempts: [wrote()] };
  const cancel = async (argv, ...others) => {
    resetFake();
    const { poll, saved } = await lateReviewer({}, failed);
    tabs(['r-left', 'm-1', argv]);
    await poll([{ ...saved()[0], state: 'cancelled' }, ...others]);
    return closed();
  };
  const other = (state, more) => task('t2', state, { goalId: 'other', ...more }), named = { reviewer: { address: 'r-left' } };
  assert.deepEqual(await cancel(null, other('needs_you', named)), []);
  assert.deepEqual(await cancel(null, other('running', { executor: { address: 'r-left' } })), []);
  assert.deepEqual(await cancel(null, other('cancelled', named)), ['pane-r-left']);
  Object.assign(failed, { reviewer: { address: 'r-left' }, worktree: null });
  assert.deepEqual(await cancel(null), [], 'its own reviewer, in a run without a worktree');
  Object.assign(failed, { reviewer: null });
  for (const argv of [['vim', 'codex'], ['bash', 'build.sh'], ['claude'], ['node', 'server.mjs']]) assert.deepEqual(await cancel(argv), [], argv.join(' '));
  for (const argv of [['/opt/homebrew/bin/codex', '-C', '/work/app'], ['node', '/usr/local/bin/codex']]) assert.deepEqual(await cancel(argv), ['pane-r-left'], argv.join(' '));
});

test('a reviewer that opened without its coordinator says that, not that it did not open', async () => {
  const { sent, waiting, poll } = await lateReviewer({ engine: 'The coordinator did not start' }, { state: 'running' });
  await poll([{ ...waiting, state: 'needs_review' }]);
  assert.deepEqual(sent, ['open']);
  assert.deepEqual(fake.notices.map((n) => [n.title, n.body]), [['The reviewer opened, but its review did not start', 'The coordinator did not start']]);
});

test('a failure saved before Relevo restarted still waits for Try again', async () => {
  const { sent, poll } = await lateReviewer({ fails: 'sandbox refused' }, { reviewerOpenError: 'Codex did not start', waitsFor: null });
  await poll();
  assert.deepEqual([sent, failures()], [[], 0]);
});

test('a retry the coordinator refuses opens nothing; one made elsewhere and new written work each open the reviewer', async () => {
  const open = { fails: 'sandbox refused', refuse: ['retry-reviewer-open'] }, { v, cx, sent, waiting, poll, again } = await lateReviewer(open);
  await again();
  assert.match(text(find(v.render(cx), 'run-error')), /state locked/);
  assert.deepEqual(sent, ['open', 'retry-reviewer-open']);
  await poll([{ ...waiting, reviewerRetries: 1 }]);
  assert.deepEqual(sent.slice(2), ['open']);
  await poll([{ ...waiting, reviewerRetries: 1, attempts: [wrote(), { ...wrote(), id: 'a3' }] }]);
  assert.deepEqual(sent.slice(3), ['open']);
});

test('an opening whose process died is asked for once more, and a second one waits for the run state to move', async () => {
  for (const [deaths, sentNow, told] of [[1, 2, 0], [2, 2, 1]]) {
    resetFake();
    let left = deaths;
    const { sent, waiting, poll, saved } = await lateReviewer({ dies: () => left-- > 0 }, { state: 'running' });
    await poll([{ ...waiting, state: 'needs_review' }]);
    assert.deepEqual([sent.length, failures()], [sentNow, told]);
    await poll();
    assert.equal(saved()[0].reviewer.address, 'r-m-1');
  }
});

test('a failure that could not be saved opens the reviewer again when the run state moves', async () => {
  const { sent, waiting, poll } = await lateReviewer({ wait: fails, refuse: ['reviewer-open-failed'] }, { state: 'running' });
  await poll([{ ...waiting, state: 'needs_review' }]);
  assert.deepEqual([sent, failures()], [['open'], 1]);
  await poll();
  assert.equal(sent.length, 2);
});

test('runRow, taskReason, and taskLegs show waiting-for-reset state when a live attempt waits on quota', () => {
  const goal = { id: 'g', title: 'Ship', state: 'open' };
  const waitingTask = {
    id: 't-wait', goalId: 'g', title: 'Fix API', state: 'running', paused: false, round: 1, maxRounds: 2,
    executor: { address: 'e1', label: 'Personal' }, reviewer: { address: 'r1', label: 'Work' },
    waitsFor: 'Waiting for quota reset (15:40)',
    attempts: [{ id: 'a1', role: 'executor', state: 'running', at: '2026-01-02T12:00:00Z', rateLimitedAt: Date.parse('2026-01-02T12:05:00Z'), resetsAt: Date.parse('2026-01-02T15:40:00Z') }],
    checksResult: [],
  };
  const row = runRow(goal, runBucket([waitingTask], 'g'), { engine: { enabled: true } });
  assert.equal(row.group, 'flight');
  assert.match(row.now, /waiting for quota reset \(15:40\)/i);
  assert.equal(taskReason(waitingTask), 'waiting for quota reset (15:40)');
  const legs = taskLegs(waitingTask);
  assert.equal(legs[0].id, 'writer');
  assert.equal(legs[0].what, 'waiting for quota reset (15:40)');
});
