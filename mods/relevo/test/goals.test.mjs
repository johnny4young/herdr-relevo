import './fake/register.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fake, resetFake, calls, theme } from './fake/herdr.mjs';
import { fakeCx, flush, find, text, click } from './fake/ui.mjs';
const { emptyGoals, newGoal, saveGoal, parseGoals, groupSources, evidenceState } = await import('../lib/goals.js');
const { goalsPath, writeGoal, readGoals } = await import('../goals-store.js');
const { GoalEditor, openGoal } = await import('../goals-editor.js');
const { Inbox } = await import('../inbox.js');
const { InboxButton } = await import('../toolbar.js');
const { GOAL_MODE } = await import('../inbox-goals.js');

const a = 'a'.repeat(40), b = 'b'.repeat(40);
const key = 'pr:https://github.com/acme/app/pull/1';
const goal = (id = 'g1', sources = [key]) => ({ ...newGoal(id, 'Usable search', sources), owner: 'Human', priority: 1 });
const commit = (g = goal()) => saveGoal(emptyGoals(), g, 0);
beforeEach(() => { resetFake(); fake.write = async (path, value, expected) => {
  if ((fake.files[path] ?? null) !== expected) throw Error('stale file');
  fake.files[path] = value;
}; });

test('metadata survives reopen and stale writers cannot overwrite newer human edits', async () => {
  await writeGoal(goal(), 0);
  const first = (await readGoals()).doc.goals[0];
  await writeGoal({ ...first, decision: 'Keep query?' }, 1);
  await assert.rejects(writeGoal({ ...first, title: 'Old title' }, 1), /changed/);
  assert.equal((await readGoals()).doc.goals[0].decision, 'Keep query?');
});

test('CAS failure and corrupt input preserve bytes and report failure', async () => {
  fake.files[goalsPath()] = '{broken';
  await assert.rejects(writeGoal(goal(), 0));
  assert.equal(fake.files[goalsPath()], '{broken');
  fake.files[goalsPath()] = null;
  fake.write = async () => { throw Error('disk full'); };
  await assert.rejects(writeGoal(goal(), 0), /disk full/);
  assert.equal(fake.files[goalsPath()], null);
});

test('unsupported schemas, duplicate work and oversize content fail closed', () => {
  assert.throws(() => parseGoals('{"version":2}'));
  assert.throws(() => saveGoal(commit(), goal('g2'), 0), /Duplicate/);
  assert.throws(() => saveGoal(emptyGoals(), { ...goal(), title: 'x'.repeat(241) }, 0));
});

test('one source appears once; waiting work takes priority over declared priority', () => {
  let doc = commit({ ...goal('g1'), priority: 0 });
  doc = saveGoal(doc, { ...goal('g2', ['local:t2']), priority: 3 }, 0);
  const grouped = groupSources(doc, [{ key, blocked: false }, { key, blocked: false }, { key: 'local:t2', blocked: true }, { key: 'local:t3' }]);
  assert.deepEqual(grouped.groups.map((g) => g.goal.id), ['g2', 'g1']);
  assert.equal(grouped.groups[1].items.length, 1);
  assert.equal(grouped.unlinked.length, 1);
});

test('evidence requires the same source and exact revision, with explicit freshness', () => {
  const e = { source: key, revision: a, kind: 'video', url: 'https://example.com/demo', label: 'Demo' };
  assert.match(evidenceState(e, [{ key, revision: a }], true), /Matches/);
  assert.match(evidenceState(e, [{ key, revision: b }], true), /Outdated/);
  assert.equal(evidenceState(e, [{ key, revision: a }], false), 'Unverified');
  assert.equal(evidenceState(e, [{ key: 'other', revision: a }], true), 'Unverified');
  assert.throws(() => commit({ ...goal(), evidence: [{ ...e, url: 'javascript:alert(1)' }] }));
});

test('saving intent never sends messages, approves or merges', async () => {
  fake.props = { source: { key, title: 'PR 1', revision: a } };
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  editor.fields.title.set_value('Better search'); editor.fields.criteria.set_value('Keep the search usable'); editor.response.set_value('Keep the query visible');
  editor.save(cx); editor.save(cx); await flush();
  const doc = (await readGoals()).doc;
  assert.equal(doc.goals.length, 1); assert.equal(doc.goals[0].decisions.length, 1);
  assert.deepEqual(doc.goals[0].decisions[0].revisions, [{ source: key, revision: a }]);
  assert.deepEqual(fake.execs, []);
});

test('new run saves one prompt-backed record then opens planned task setup without dispatch', async () => {
  openGoal(); fake.props = { ...fake.overlays.at(-1).props, overlay: 'new-run' };
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  let promptFocus = 0; editor.fields.criteria.focus = () => { promptFocus++; };
  cx.timers.at(-1).fn(cx); assert.equal(promptFocus, 1);
  let tree = editor.render();
  assert.ok(find(tree, 'goal-field-criteria')); assert.equal(find(tree, 'goal-field-title'), null);
  assert.match(text(find(tree, 'goal-save')), /Choose agents/);
  click(find(tree, 'new-run-title-toggle'), cx); tree = editor.render();
  assert.ok(find(tree, 'goal-field-title'));
  click(find(tree, 'new-run-title-toggle'), cx); tree = editor.render();
  assert.equal(find(tree, 'goal-field-title'), null);
  editor.fields.criteria.set_value('Improve search\nKeep keyboard navigation intact.');
  click(find(tree, 'goal-save'), cx); await flush();
  const saved = (await readGoals()).doc.goals[0];
  assert.equal(saved.title, 'Improve search'); assert.equal(saved.criteria, 'Improve search\nKeep keyboard navigation intact.');
  assert.deepEqual(saved.steps, []); assert.equal(saved.state, 'active');
  assert.deepEqual(fake.closedOverlays, ['new-run']);
  assert.equal(fake.runs.findLast(([name]) => name === 'pane.split')[1].mod, 'relevo');
  assert.equal(fake.runs.findLast(([name]) => name === 'pane.split')[1].props.role, 'workflow');
  assert.equal(fake.runs.findLast(([name]) => name === 'pane.split')[1].props.goalId, saved.id);
  assert.deepEqual(fake.execs, []);
  assert.match(text(editor.render()), /New run/);
  editor.close();
});

test('new run accepts an optional title and requires the prompt before writing', async () => {
  fake.props = { mode: 'run', overlay: 'new-run' };
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  editor.fields.title.set_value('Search cleanup'); editor.fields.criteria.set_value('Keep the original review flow.');
  editor.save(cx); await flush();
  assert.equal((await readGoals()).doc.goals[0].title, 'Search cleanup');
  assert.equal((await readGoals()).doc.goals[0].criteria, 'Keep the original review flow.');

  resetFake(); fake.props = { mode: 'run', overlay: 'new-run' };
  const empty = new GoalEditor(), emptyCx = fakeCx(); empty.init({}, emptyCx); await flush();
  empty.fields.title.set_value('Title without prompt'); empty.save(emptyCx); await flush();
  assert.match(empty.error, /Enter a prompt/); assert.equal(fake.files[goalsPath()], undefined);
  assert.deepEqual(fake.overlays, []); empty.close(); editor.close();
});

test('a run named by its prompt says so until the person writes its title', async () => {
  const save = async (more, set) => {
    fake.props = { mode: 'run', overlay: 'run', ...more };
    const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
    for (const [key, value] of Object.entries(set)) editor.fields[key].set_value(value);
    editor.save(cx); await flush(); editor.close();
    return (await readGoals()).doc.goals.at(-1);
  };
  const made = await save({}, { criteria: 'Fix the login\nand more' });
  assert.deepEqual([made.title, made.titled], ['Fix the login', false]);
  const edited = await save({ goalId: made.id }, { criteria: 'Something else' });
  assert.deepEqual([edited.title, edited.titled], ['Fix the login', false]);
  assert.equal((await save({ goalId: made.id }, { title: 'Login' })).titled, true);
  assert.equal((await save({ goalId: made.id }, { criteria: 'Again' })).titled, true);
});

test('a failed new run write keeps the prompt open and does not open task setup', async () => {
  fake.props = { overlay: 'new-run', mode: 'run' }; fake.write = async () => { throw Error('disk full'); };
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  editor.fields.criteria.set_value('Fix the search results'); editor.save(cx); await flush();
  assert.match(editor.error, /disk full/); assert.deepEqual(fake.overlays, []);
  assert.deepEqual(fake.closedOverlays, []); assert.equal(editor.fields.criteria.value(), 'Fix the search results');
  editor.close();
});

test('attaching evidence rechecks HEAD and a changed PR never receives that evidence', async () => {
  fake.props = { source: { key, title: 'PR 1', revision: a } };
  fake.exec = () => ({ stdout: JSON.stringify({ headRefOid: b }) });
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  editor.fields.title.set_value('Better search'); editor.link.set_value('https://example.com/demo');
  editor.save(cx); await flush();
  assert.match(editor.error, /PR changed/); assert.equal(fake.files[goalsPath()], undefined);
});

test('leader selectors exclude plain terminals and never launch an agent', async () => {
  fake.terminals = [{ address: 't1', state: 'live' }];
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  assert.equal(find(editor.render(), 'goal-lead-t1'), null);
  assert.deepEqual(calls(/^hc run/), []);
});

async function inbox() {
  fake.exec = (cmd) => cmd === 'gh' ? { stdout: JSON.stringify({ data: { viewer: { login: 'me', pullRequests: { nodes: [] } }, search: { nodes: [] } } }) } : null;
  const view = new Inbox(), cx = fakeCx(); view.init({}, cx); await flush();
  return { view, cx };
}

test('Runs routes original PR review/actions to Reviews', async () => {
  const { view, cx } = await inbox();
  fake.layout = { id: 'root', children: [
    { id: 'panel', hidden: false }, { id: 'panel-body', active: 'inbox' }, { id: 'panel-bar', hidden: true },
  ] };
  view.mine = [{ url: key.slice(3), repo: 'acme/app', number: 1, title: 'Search', reasons: ['CI failing'], skills: [], hot: true, updatedAt: new Date().toISOString(), headRefOid: a }];
  view.clones['acme/app'] = '/work/app';
  fake.stored[GOAL_MODE] = true;
  let tree = view.render(cx);
  assert.equal(find(tree, `pr-${key.slice(3)}`), null);
  click(find(new InboxButton().render(), 'reviews-toggle'), cx);
  tree = view.render(cx);
  assert.equal(text(find(tree, 'leg-me')), 'NEEDS ME 1');
  assert.ok(find(tree, `pr-${key.slice(3)}`));
  assert.ok(find(tree, `review-pr-${key.slice(3)}`));
  assert.equal(find(tree, `source-link-${key}`), null);
  view.sel = `pr-${key.slice(3)}`;
  click(find(view.render(cx), `more-pr-${key.slice(3)}`), cx);
  assert.ok(find(view.render(cx), `source-link-${key}`));
});

test('two blocked agents in one repo retain separate actionable questions', async () => {
  const { view } = await inbox();
  const sources = view.goalSources({ requested: [], mine: [], ready: [], local: [
    { kind: 'blocked', top: '/work/app', agent: { address: 't1' } },
    { kind: 'blocked', top: '/work/app', agent: { address: 't2' } },
  ] });
  assert.equal(sources.length, 2);
});

test('an agent left to wait for its reset keeps its place in a goal, and hides no other card of its folder', async () => {
  const { view } = await inbox();
  const sources = view.goalSources({ requested: [], mine: [], ready: [], local: [
    { kind: 'waiting-reset', top: '/work/app', agent: { address: 't1' } },
    { kind: 'diff', top: '/work/app', agent: { address: 't2' } },
  ] });
  const stopped = view.goalSources({ requested: [], mine: [], ready: [], local: [{ kind: 'stopped', top: '/work/app', agent: { address: 't1' } }] });
  assert.equal(sources.length, 2);
  assert.equal(sources[0].key, stopped[0].key);
  assert.deepEqual([sources[0].blocked, stopped[0].blocked], [false, true]);
});

test('Reviews keyboard order follows visible priority and hides previous cards as selection advances', async () => {
  const { view, cx } = await inbox();
  view.h.is_focused = () => true;
  const ci = (state) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] } });
  const pr = (i, extra) => ({ url: `https://github.com/acme/app/pull/${i}`, repo: 'acme/app', number: i, title: `PR ${i}`, reasons: [], skills: [], updatedAt: new Date().toISOString(), ...extra });
  const id = (i) => `pr-https://github.com/acme/app/pull/${i}`;
  // Listed quiet, ready, running, failing: the keyboard goes by whose turn it is instead.
  view.mine = [pr(1), pr(2, { reasons: ['new, CI passed'], fresh: true, ...ci('SUCCESS') }), pr(3, ci('PENDING')), pr(4, { reasons: ['CI failing'] }), pr(5, { reasons: ['CI failing'] })];
  fake.stored[GOAL_MODE] = false;
  view.render(cx);
  assert.deepEqual(view.nav.map((n) => n.id), [id(4), id(5), id(3), id(2)]);
  view.expanded['now-open'] = true; view.render(cx);
  assert.deepEqual(view.nav.map((n) => n.id), [id(4), id(5), id(3), id(2), id(1)]);
  view.sel = id(2);
  const tree = view.render(cx);
  assert.equal(find(tree, id(4)), null);
  assert.ok(find(tree, id(3)));
  assert.ok(find(tree, id(2)));
});

test('linked quiet PR stays visible while saved evidence details stay out of its queue card', async () => {
  const { view, cx } = await inbox();
  view.goalDoc = commit({ ...goal(), evidence: [{ source: key, revision: a, kind: "video", label: "Demo", url: "https://example.com/demo" }] });
  view.prsAt = Date.now() / 1000; view.error = "offline";
  view.openPRs = [{ url: key.slice(3), repo: 'acme/app', number: 1, title: 'Quiet PR', headRefOid: a, updatedAt: new Date().toISOString() }];
  fake.stored[GOAL_MODE] = false; view.sel = `pr-${key.slice(3)}`;
  const tree = view.render(cx);
  assert.ok(find(tree, `pr-${key.slice(3)}`));
  assert.doesNotMatch(text(tree), /Unverified|Demo|Criteria:/);
  click(find(tree, `more-pr-${key.slice(3)}`), cx);
  assert.ok(find(view.render(cx), `source-link-${key}`));
  assert.equal(view.goalProjection.groups[0].items.length, 1);
});

test('metadata cap counts UTF-8 bytes so a valid write remains readable by the app', () => {
  const doc = emptyGoals();
  doc.goals = Array.from({ length: 50 }, (_, i) => ({ ...newGoal(`g${i}`, 'Title'), version: 1,
    owner: '界'.repeat(1800), lead: '界'.repeat(1800), decision: '界'.repeat(1800), recommendation: '界'.repeat(1800), criteria: '界'.repeat(1800) }));
  const raw = JSON.stringify(doc);
  assert.ok(raw.length < 700000);
  assert.throws(() => parseGoals(raw), /full/);
});

test('old goals remain editable without a migration; malformed plans fail closed', () => {
  const legacy = goal(); delete legacy.steps; delete legacy.state;
  assert.equal(parseGoals(JSON.stringify(commit(legacy))).goals[0].title, legacy.title);
  for (const changed of [{ state: 'approved' }, { steps: [{ id: 's', title: 'Try it', state: 'guessed' }] },
    { steps: Array(2).fill({ id: 's', title: 'Try it', state: 'todo' }) }]) {
    assert.throws(() => commit({ ...goal(), ...changed }), /Invalid/);
  }
});

test('closing requires resolved decisions and manually validated steps, without external actions', async () => {
  const g = { ...goal(), steps: [{ id: 's', title: 'Keep PR actions', state: 'review' }] };
  await writeGoal(g, 0);
  const before = fake.files[goalsPath()];
  await assert.rejects(writeGoal({ ...g, state: 'completed' }, 1), /validate the plan steps/);
  assert.equal(fake.files[goalsPath()], before);
  await assert.rejects(writeGoal({ ...g, steps: [], state: 'completed', decision: 'Accept?' }, 1), /Resolve the pending decision/);
  await writeGoal({ ...g, state: 'completed', steps: [{ ...g.steps[0], state: 'done' }] }, 1);
  let saved = (await readGoals()).doc.goals[0];
  assert.equal(saved.state, 'completed');
  await writeGoal({ ...saved, state: 'active' }, saved.version);
  saved = (await readGoals()).doc.goals[0];
  assert.equal(saved.state, 'active'); assert.deepEqual(fake.execs, []);
});

test('editor persists plan changes and can discard an accidentally added step', async () => {
  await writeGoal(goal(), 0); fake.props = { goalId: 'g1' };
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  editor.panel = 'plan'; click(find(editor.render(), 'goal-add-step'), cx);
  const step = editor.steps[0]; step.input.set_value('Try original review');
  click(find(editor.render(), `goal-step-${step.id}-review`), cx);
  click(find(editor.render(), 'goal-add-step'), cx);
  click(find(editor.render(), `goal-step-remove-${editor.steps[1].id}`), cx);
  editor.save(cx); await flush();
  assert.deepEqual((await readGoals()).doc.goals[0].steps, [{ id: step.id, title: 'Try original review', state: 'review' }]);
  assert.deepEqual(fake.execs, []); editor.close();
});

const samplePR = (number, extra = {}) => ({ url: `https://github.com/acme/app/pull/${number}`, repo: 'acme/app', number,
  title: `PR ${number}`, reasons: [], skills: [], updatedAt: new Date().toISOString(), headRefOid: a, ...extra });

test('linked addressed PR stays folded, retains undo, and returns after new GitHub activity', async () => {
  const { view, cx } = await inbox(), pr = samplePR(1);
  view.goalDoc = commit(); view.mine = [pr]; view.openPRs = [pr];
  const markedAt = Date.parse(pr.updatedAt) / 1000;
  view.addressed[pr.url] = markedAt;
  fake.stored[GOAL_MODE] = false;
  view.expanded['now-open'] = true;
  let tree = view.render(cx);
  assert.equal(find(tree, `pr-${pr.url}`), null);
  assert.equal(view.nowEntries(theme(), view.shown()).some((e) => e.id === `pr-${pr.url}`), false);
  click(find(tree, 'view-maintenance'), cx); tree = view.render(cx);
  assert.match(text(find(tree, 'maintenance-done')), /^1 marked addressed or landed/);
  click(find(tree, 'maintenance-done'), cx); tree = view.render(cx);
  click(find(tree, `pr-${pr.url}`), cx); tree = view.render(cx);
  assert.equal(view.sel, `pr-${pr.url}`);
  assert.ok(find(tree, `undo-${pr.url}`));
  assert.equal(view.nav.filter((n) => n.id === `pr-${pr.url}`).length, 1);
  view.mine = [{ ...pr, updatedAt: new Date((markedAt + 10) * 1000).toISOString() }];
  tree = view.render(cx);
  assert.equal(find(tree, 'maintenance-done'), null);
  click(find(tree, 'view-now'), cx); tree = view.render(cx);
  assert.ok(find(tree, `pr-${pr.url}`));
});

test('drafts keep Ready for review and Open PR and Enter does not launch a review skill', async () => {
  const { view, cx } = await inbox(), pr = samplePR(1, { isDraft: true, skills: ['review'] });
  view.goalDoc = commit(); view.drafts = [pr]; view.openPRs = [pr]; view.clones[pr.repo] = '/work/app';
  fake.stored[GOAL_MODE] = false;
  let tree = view.render(cx);
  assert.equal(find(tree, `pr-${pr.url}`), null);
  assert.match(text(find(tree, 'now-open')), /^1 waiting on others/);
  assert.equal(view.nav.some((n) => n.id === `pr-${pr.url}`), false);
  click(find(tree, 'now-open'), cx); tree = view.render(cx);
  assert.ok(find(tree, `ready-${pr.url}`)); assert.equal(find(tree, `open-${pr.url}`), null);
  view.sel = `pr-${pr.url}`; tree = view.render(cx);
  assert.ok(find(tree, `ready-${pr.url}`)); assert.ok(find(tree, `open-${pr.url}`));
  assert.equal(view.goalProjection.sources.length, 1);
  const before = fake.execs.length;
  view.nav.find((n) => n.id === `pr-${pr.url}`).go(); await flush();
  assert.deepEqual(fake.execs.slice(before), [`open ${pr.url}`]);
});

test('local addressed work keeps undo and review in Reviews', async () => {
  const { view, cx } = await inbox();
  view.local = [{ kind: 'diff', top: '/work/app', agent: { address: 't1', status: 'idle' }, files: 1, add: 2, del: 0 }];
  view.labelling.t1 = '123:1'; fake.stored[GOAL_MODE] = false;
  let tree = view.render(cx);
  assert.equal(find(tree, 'in-t1'), null);
  assert.equal(fake.stored['relevo.inbox.count'], 0);
  fake.stored['relevo.inbox.view'] = 'maintenance'; tree = view.render(cx);
  click(find(tree, 'maintenance-done'), cx); tree = view.render(cx);
  click(find(tree, 'in-t1'), cx); tree = view.render(cx);
  assert.ok(find(tree, 'review-t1')); assert.ok(find(tree, 'undo-t1'));
});

test('decision-only goals are keyboard reachable and completed goals never hide active work', async () => {
  const { view, cx } = await inbox();
  view.goalDoc = commit({ ...goal('g1', []), decision: 'Keep existing flow?' });
  view.prsAt = Date.now() / 1000; fake.stored[GOAL_MODE] = true;
  let tree = view.render(cx);
  assert.doesNotMatch(text(tree), /Nothing waiting/);
  assert.equal(text(find(tree, 'goal-now-g1')), 'Now your decision: Keep existing flow?');
  assert.equal(text(find(tree, 'runs-leg-me')), 'NEEDS ME 1');
  view.nav.find((n) => n.id === 'goal-g1').go(); tree = view.render(cx);
  assert.equal(text(find(tree, 'run-action-g1')), 'Decide');
  click(find(tree, 'run-action-g1'), cx);
  assert.deepEqual([fake.overlays.at(-1).props.goalId, fake.overlays.at(-1).props.panel], ['g1', 'decision']);
  click(find(tree, 'runs-back'), cx);
  fake.stored[GOAL_MODE] = false; view.render(cx);
  view.nav.find((n) => n.id === 'decision-g1').go();
  assert.equal(fake.overlays.at(-1).props.goalId, 'g1');
  view.goalDoc = commit({ ...goal(), state: 'completed' }); view.mine = [samplePR(1, { hot: true, reasons: ['CI failing'] })];
  tree = view.render(cx);
  assert.ok(find(tree, `pr-${key.slice(3)}`));
  fake.stored[GOAL_MODE] = true;
  tree = view.render(cx);
  assert.equal(find(tree, 'goal-g1'), null);
  assert.match(text(find(tree, 'runs-closed-fold')), /1 older finished run/);
  click(find(tree, 'runs-closed-fold'), cx);
  assert.match(text(find(view.render(cx), 'goal-now-g1')), /^Now closed · (just now|\d+[mhd] ago) · \w{3} \d+, \d\d:\d\d$/, 'a closed run says when');
});

test('closing a run cancels its open tasks after confirmation and folds it', async () => {
  const { view, cx } = await inbox();
  fake.files[goalsPath()] = JSON.stringify(commit({ ...goal('g1', []), decision: 'Ship it?' }));
  view.goalDoc = (await readGoals()).doc;
  view.workflowTasks = [{ id: 'k1', goalId: 'g1', state: 'needs_you', title: 'A' }, { id: 'k2', goalId: 'g1', state: 'blocked', title: 'B' },
    { id: 'k3', goalId: 'g1', state: 'accepted', title: 'C' }];
  fake.stored[GOAL_MODE] = true; view.sel = 'goal-g1';
  let tree = view.render(cx);
  click(find(tree, 'goal-close-g1'), cx); tree = view.render(cx);
  assert.match(text(tree), /Cancel 2 open tasks and close this run\?/);
  assert.ok(find(tree, 'goal-action-g1').fill, "the row's own action keeps the fill");
  assert.equal(find(tree, 'goal-close-yes-g1').fill, null, 'so its confirmation is outlined');
  assert.equal(calls(/cli\.mjs/).length, 0);
  click(find(tree, 'goal-close-yes-g1'), cx); await flush();
  const cancels = calls(/"action":"cancel"/);
  assert.deepEqual(cancels.map((c) => /"taskId":"(\w+)"/.exec(c)[1]), ['k1', 'k2']);
  const saved = (await readGoals()).doc.goals[0];
  assert.equal(saved.state, 'completed'); assert.equal(saved.decision, '');
  assert.deepEqual(saved.decisions.at(-1).text, 'Ship it?'); assert.equal(saved.decisions.at(-1).resolved, false);
});

test('a failed task cancel keeps the run open and reports it', async () => {
  const { view, cx } = await inbox();
  fake.files[goalsPath()] = JSON.stringify(commit(goal('g1', [])));
  view.goalDoc = (await readGoals()).doc;
  view.workflowTasks = [{ id: 'k1', goalId: 'g1', state: 'running', title: 'A' }];
  fake.exec = (cmd, args) => cmd === 'node' ? { code: 1, stderr: 'locked' } : null;
  fake.stored[GOAL_MODE] = true; view.sel = 'goal-g1';
  click(find(view.render(cx), 'goal-close-g1'), cx);
  click(find(view.render(cx), 'goal-close-yes-g1'), cx); await flush();
  assert.equal((await readGoals()).doc.goals[0].state, 'active');
  assert.match(text(view.render(cx)), /Could not close the run: locked/);
});

test('a ready result hides with its check until it returns a new revision', async () => {
  const { view, cx } = await inbox();
  view.goalDoc = commit(goal('g1', []));
  view.workflowTasks = [{ id: 'k1', goalId: 'g1', state: 'needs_you', title: 'Verify queue', revision: 'r1', round: 1 }];
  view.prsAt = Date.now() / 1000; fake.stored[GOAL_MODE] = false;
  let tree = view.render(cx);
  assert.ok(find(tree, 'result-k1'));
  view.sel = 'result-k1'; tree = view.render(cx);
  click(find(tree, 'addressed-result-k1'), cx); tree = view.render(cx);
  assert.equal(find(tree, 'result-k1'), null);
  click(find(tree, 'view-maintenance'), cx); tree = view.render(cx);
  assert.match(text(find(tree, 'maintenance-done')), /^1 marked addressed or landed/);
  click(find(tree, 'maintenance-done'), cx); tree = view.render(cx);
  click(find(tree, 'result-k1'), cx); tree = view.render(cx);
  assert.ok(find(tree, 'undo-result-k1'));
  assert.equal(view.workflowTasks[0].state, 'needs_you');
  view.workflowTasks = [{ ...view.workflowTasks[0], revision: 'r2', round: 2 }];
  assert.equal(find(view.render(cx), 'maintenance-done'), null);
  click(find(view.render(cx), 'view-now'), cx);
  assert.ok(find(view.render(cx), 'result-k1'));
});

test('run cards keep the next action and editor while hiding lead provenance', async () => {
  const { view, cx } = await inbox();
  fake.agents = [{ address: 't1', status: 'working' }, { address: 't2', status: 'working' }];
  fake.terminals = [{ address: 't1' }, { address: 't2', parent: 't1' }, { address: 't3', parent: 't1' }];
  view.goalDoc = commit({ ...goal(), lead: 't1' }); fake.stored[GOAL_MODE] = true; view.sel = 'goal-g1';
  const tree = view.render(cx);
  assert.ok(find(tree, 'goal-edit-g1'));
  assert.ok(find(tree, 'goal-action-g1'));
  assert.doesNotMatch(text(tree), /observed child agents|Focus lead|Message lead|Criteria:|Outcomes/);
});

test('compact run card keeps current action and Edit without duplicating source review or metadata', async () => {
  const { view, cx } = await inbox(), pr = samplePR(1);
  const detail = { ...goal(), decision: 'Approve the search layout?', recommendation: 'Keep the filter visible.',
    criteria: 'Keyboard navigation and every original review control remain available.',
    decisions: [{ text: 'Earlier feedback stays available.', at: new Date().toISOString(), revisions: [] }],
    evidence: [{ source: key, revision: a, kind: 'report', label: 'QA report', url: 'https://example.com/report' }] };
  view.goalDoc = commit(detail); view.mine = [pr]; view.clones[pr.repo] = '/work/app';
  fake.stored[GOAL_MODE] = true; view.prsAt = Date.now() / 1000;
  const original = JSON.stringify(view.goalDoc);
  view.sel = 'goal-g1';
  const tree = view.render(cx);
  assert.ok(find(tree, 'goal-edit-g1'));
  assert.equal(find(tree, `pr-${pr.url}`), null);
  const nextAction = find(tree, 'goal-action-g1');
  assert.ok(nextAction);
  assert.ok(text(nextAction).length > 0);
  assert.doesNotMatch(text(tree), /Mission details|Criteria:|Saved question:|Saved recommendation:|Latest note:|QA report|Earlier feedback/);
  assert.ok(!text(tree).includes(detail.criteria));
  assert.ok(!text(tree).includes(detail.decisions[0].text));
  assert.ok(!text(tree).includes(detail.recommendation));
  assert.equal(find(tree, 'goal-evidence-g1-0'), null);
  assert.equal(find(tree, 'goal-context-g1'), null);
  assert.equal(JSON.stringify(view.goalDoc), original);
});

test('empty run context stays in Edit and does not add an empty details fold', async () => {
  const { view, cx } = await inbox();
  view.goalDoc = saveGoal(commit(), goal('g2', []), 0); fake.stored[GOAL_MODE] = true;
  let tree = view.render(cx);
  assert.ok(find(tree, 'goal-g1')); assert.ok(find(tree, 'goal-g2'));
  for (const id of ['g1', 'g2']) { view.sel = `goal-${id}`; assert.ok(find(view.render(cx), `goal-edit-${id}`)); }
  tree = view.render(cx);
  assert.equal(find(tree, 'goal-context-g1'), null);
  assert.doesNotMatch(text(tree), /Criteria: Not set|Mission details/);
});

test('Command-Enter inside the prompt saves the run once and drops the line break the textarea inserted', async () => {
  openGoal(); fake.props = { ...fake.overlays.at(-1).props, overlay: 'new-run' };
  const editor = new GoalEditor(), cx = fakeCx(); editor.init({}, cx); await flush();
  editor.fields.criteria.set_value('Read the README\n');
  editor.fields.criteria.submit({ secondary: false }, cx); await flush();
  assert.equal((await readGoals()).doc.goals.length, 0, 'plain Enter only adds a line');
  editor.fields.criteria.submit({ secondary: true }, cx); await flush();
  const doc = (await readGoals()).doc;
  assert.equal(doc.goals.length, 1); assert.equal(doc.goals[0].criteria, 'Read the README');
});

test('the Inbox neither parses nor redraws while the goals and the workflow revision stay the same', async () => {
  const dir = '/home/test/.config/herdr-app/relevo-workflow';
  fake.files[`${dir}/state.json`] = JSON.stringify({ tasks: [{ id: 't1', goalId: 'g', state: 'ready' }], engine: { enabled: true } });
  fake.files[`${dir}/state.rev`] = '3';
  const { view, cx } = await inbox();
  assert.equal(view.workflowTasks[0].state, 'ready');
  const drawn = cx.notified, tasks = view.workflowTasks;
  cx.fire(5000); await flush();
  assert.equal(cx.notified, drawn); assert.equal(view.workflowTasks, tasks, 'the parsed tasks are reused');
  fake.files[`${dir}/state.json`] = JSON.stringify({ tasks: [{ id: 't1', goalId: 'g', state: 'accepted' }], engine: { enabled: true } });
  fake.files[`${dir}/state.rev`] = '4';
  cx.fire(5000); await flush();
  assert.equal(view.workflowTasks[0].state, 'accepted'); assert.ok(cx.notified > drawn);
  fake.files[`${dir}/state.json`] = null; fake.files[`${dir}/state.rev`] = null;
});

test('a run command goes to the node the installer recorded, not the Herdr app PATH', async () => {
  const { runtimeCommand } = await import('../runtime-cli.js');
  fake.files['/home/test/.config/herdr-app/relevo-install/node'] = '/opt/fnm/node-versions/v26/bin/node\n';
  let seen;
  fake.exec = (cmd, args) => { seen = [cmd, args.at(-1)]; return { code: 0, stdout: '{}' }; };
  await runtimeCommand({ action: 'read' });
  assert.deepEqual(seen, ['/opt/fnm/node-versions/v26/bin/node', '{"action":"read"}']);
  fake.files['/home/test/.config/herdr-app/relevo-install/node'] = '/opt/fnm/node-versions/v27/bin/node\n';
  await runtimeCommand({ action: 'read' });
  assert.equal(seen[0], '/opt/fnm/node-versions/v27/bin/node', 'an install while the app is open counts at once');
});

test('a goal file whose log is full keeps saving, with the newest thousand saves', () => {
  const doc = commit();
  doc.history = Array.from({ length: 1000 }, (_, i) => ({ goal: 'g1', version: 1, at: String(i), action: 'updated', state: 'active' }));
  const next = saveGoal(doc, { ...doc.goals[0], owner: 'Lead' }, 1, 'now');
  assert.equal(next.history.length, 1000);
  assert.deepEqual([next.history[0].at, next.history.at(-1).at], ['1', 'now']);
});
