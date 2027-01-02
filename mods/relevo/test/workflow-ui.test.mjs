import './fake/register.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { calls, fake, resetFake } from './fake/herdr.mjs';
import { fakeCx, flush, find, click, text } from './fake/ui.mjs';
const { Workflow, openWorkflow } = await import('../workflow.js');
beforeEach(() => { resetFake(); fake.stored['relevo.runs.mode'] = 'sessions'; });
const agent = (address, title) => ({ address, title, status: 'idle', app: 'codex' });
async function setup() { fake.props = { goalId: 'g', overlay: 'o' }; const v = new Workflow(), cx = fakeCx(); v.init({}, cx); await flush(); return { v, cx }; }

test('opens a native workflow overlay and renders task creation without sending commands', async () => {
  openWorkflow('g'); assert.deepEqual(fake.runs.findLast(([name]) => name === 'pane.split')[1], { direction: 'right', mod: 'relevo', props: { role: 'workflow', goalId: 'g' } });
  assert.equal(fake.overlays.length, 0, 'a run is a pane, not a floating window');
  const { v } = await setup(); const tree = v.render();
  assert.match(text(tree), /New task/); assert.ok(find(tree, 'workflow-start-new')); assert.equal(fake.execs.length, 0);
  assert.ok(find(tree, 'workflow-dialog')); v.close();
});

test('create validates two connected agents and sends the explicit task contract', async () => {
  const { v, cx } = await setup(); fake.agents = [agent('agent:one', 'One'), agent('agent:two', 'Two')];
  v.form.title.set_value('Implement search'); v.form.root.set_value('/work/app'); v.form.criteria.set_value('Search works'); v.executor = 'agent:one'; v.reviewer = 'agent:two';
  v.setupReuseNotice = 'Old reuse notice'; v.setupReuseWarning = 'Old reuse warning';
  fake.exec = async (_cmd, args) => { const payload = JSON.parse(args.at(-1)); assert.equal(payload.action, 'create'); assert.equal(payload.task.root, '/work/app'); assert.equal(payload.task.executor.address, 'agent:one'); assert.equal(payload.task.maxRounds, 2); assert.equal(payload.task.maxMinutes, 20); fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 'created-task', goalId: 'g', title: 'Implement search', state: 'planned' }], events: [], preferences: [], engine: { enabled: false } }); return { stdout: '{"doc":{},"result":{"taskId":"created-task"}}' }; };
  v.create(cx); await flush(); assert.equal(fake.execs.length, 1); assert.equal(v.error, null); assert.equal(v.selected, 'created-task'); assert.equal(v.form.title.value(), '');
  assert.equal(v.setupReuseNotice, null); assert.equal(v.setupReuseWarning, null); v.close();
});

test('agent setup searches the selected repository and prevents choosing one agent for both roles', async () => {
  const { v, cx } = await setup();
  fake.agents = [
    { ...agent('builder', 'Build session'), cwd: '/work/app' },
    { ...agent('reviewer', 'Independent review'), cwd: '/work/app' },
    { ...agent('foreign', 'Other project'), cwd: '/work/elsewhere' },
  ];
  v.taskSetupOpen = true; v.form.root.set_value('/work/app'); v.executor = 'builder';
  let tree = v.render();
  assert.equal(find(tree, 'workflow-reviewer-builder').isDisabled, true);
  assert.equal(find(tree, 'workflow-reviewer-foreign'), null);
  v.form.reviewerSearch.type('independent', cx);
  tree = v.render();
  assert.ok(find(tree, 'workflow-reviewer-reviewer'));
  assert.equal(find(tree, 'workflow-reviewer-builder'), null);
  click(find(tree, 'workflow-reviewer-reviewer'), cx);
  assert.equal(v.reviewer, 'reviewer');
  v.form.root.type('/work/elsewhere', cx);
  assert.equal(v.executor, ''); assert.equal(v.reviewer, '');
  assert.equal(fake.execs.length, 0, 'selecting and searching never dispatches work');
  v.close();
});

test('reuse copies only this run’s latest successful setup after an explicit click', async () => {
  const { v, cx } = await setup();
  const old = { id: 'old', goalId: 'g', title: 'Earlier result', state: 'accepted', root: '/work/app',
    executor: { address: 'builder', label: 'Builder' }, reviewer: { address: 'reviewer', label: 'Reviewer' },
    maxRounds: 4, maxMinutes: 33, checks: [['npm', 'test']] };
  v.tasks = [old, { ...old, id: 'other-goal', goalId: 'other', root: '/wrong/goal', maxRounds: 1 }];
  v.explicitNew = true;
  fake.agents = [{ ...agent('builder', 'Builder'), cwd: '/work/app' }, { ...agent('reviewer', 'Reviewer'), cwd: '/work/app' }];
  v.form.title.set_value('New title'); v.form.criteria.set_value('New outcome');
  let tree = v.render();
  assert.ok(find(tree, 'workflow-previous-setup')); assert.ok(find(tree, 'workflow-use-previous-setup'));
  const preview = text(find(tree, 'workflow-previous-setup'));
  assert.match(preview, /Previous setup · app · Builder \+ Reviewer/);
  assert.ok(!preview.includes('/work/app') && !preview.includes('Earlier result'));
  assert.match(find(tree, 'workflow-use-previous-setup').tip, /Earlier result.*\/work\/app.*4 attempts.*33 minutes/);
  click(find(tree, 'workflow-use-previous-setup'), cx); tree = v.render();
  assert.equal(v.form.title.value(), 'New title'); assert.equal(v.form.criteria.value(), 'New outcome');
  assert.equal(v.form.root.value(), '/work/app'); assert.equal(v.executor, 'builder'); assert.equal(v.reviewer, 'reviewer');
  assert.equal(v.form.maxRounds.value(), '4'); assert.equal(v.form.maxMinutes.value(), '33'); assert.equal(v.checkPreset, 'npm-test');
  assert.match(text(tree), /Previous setup applied\. Review repository and agents before creating\./);
  assert.equal(v.taskAdvancedOpen, false, 'known presets do not expand limits and dependencies automatically');
  assert.equal(fake.execs.length, 0); v.close();
});

test('reuse never silently restores disconnected agents and accepts a reviewed result as successful', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'needs-you', goalId: 'g', title: 'Reviewed result', state: 'needs_you', root: '/work/app',
    executor: { address: 'missing-builder', label: 'Old builder' }, reviewer: { address: 'reviewer', label: 'Reviewer' },
    maxRounds: 3, maxMinutes: 28, checks: [['pnpm', 'lint']], checksResult: [{ code: 0 }], revision: 'r2',
    attempts: [{ role: 'reviewer', state: 'reported', revision: 'r2', report: { status: 'completed' } }] }];
  v.explicitNew = true;
  fake.agents = [{ ...agent('reviewer', 'Reviewer'), cwd: '/work/app' }];
  assert.ok(find(v.render(), 'workflow-use-previous-setup'));
  click(find(v.render(), 'workflow-use-previous-setup'), cx);
  assert.equal(v.executor, ''); assert.equal(v.reviewer, 'reviewer');
  assert.match(v.setupReuseWarning, /Old builder.*unavailable/);
  assert.equal(v.checkPreset, 'custom'); assert.equal(v.form.checks.value(), 'pnpm lint');
  assert.equal(v.taskAdvancedOpen, true, 'custom checks open for direct review');
  v.form.root.type('/work/other', cx);
  assert.equal(v.setupReuseNotice, null); assert.equal(v.setupReuseWarning, null);
  assert.equal(fake.execs.length, 0); v.close();
});

test('task check presets send explicit argv and preserve custom JSON while switching presets', async () => {
  const { v, cx } = await setup(); fake.agents = [agent('agent:one', 'One'), agent('agent:two', 'Two')];
  v.form.title.set_value('Add coverage'); v.form.root.set_value('/work/app'); v.form.criteria.set_value('Coverage works'); v.executor = 'agent:one'; v.reviewer = 'agent:two';
  const sent = [];
  fake.exec = async (_cmd, args) => { sent.push(JSON.parse(args.at(-1)).task.checks); return { stdout: '{"doc":{},"result":{"taskId":"created"}}' }; };
  v.checkPreset = 'npm-test'; v.create(cx); await flush();
  assert.deepEqual(sent.at(-1), [['npm', 'test']]);
  v.close();
  const next = await setup(); const w = next.v;
  fake.agents = [agent('agent:one', 'One'), agent('agent:two', 'Two')];
  w.form.title.set_value('Custom task'); w.form.root.set_value('/work/app'); w.form.criteria.set_value('Coverage works'); w.executor = 'agent:one'; w.reviewer = 'agent:two';
  w.checkPreset = 'custom'; w.form.checks.set_value('[["pnpm","lint"],["pnpm","test"]]');
  w.checkPreset = 'none'; assert.equal(w.form.checks.value(), '[["pnpm","lint"],["pnpm","test"]]');
  w.checkPreset = 'custom';
  w.create(next.cx); await flush();
  assert.deepEqual(sent.at(-1), [['pnpm', 'lint'], ['pnpm', 'test']]);
  w.close();
});

test('keeps validation and command failures visible and closed views ignore late errors', async () => {
  const { v, cx } = await setup(); v.create(cx); assert.match(v.error, /two different connected agents/);
  fake.agents = [agent('a', 'A'), agent('b', 'B')]; v.form.title.set_value('T'); v.form.root.set_value('/repo'); v.form.criteria.set_value('Expected outcome'); v.executor = 'a'; v.reviewer = 'b'; fake.exec = async () => ({ code: 1, stderr: 'offline' });
  v.create(cx); await flush(); assert.match(v.error, /offline/);
  v.close();
});

test('shows activity and evidence actions only on selection and handles Escape', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 'task-1', goalId: 'g', title: 'Build', state: 'running', evidence: [{ id: 'e1', kind: 'report', path: '/tmp/report.md', label: 'Report' }] }], events: [{ goalId: 'g', taskId: 'task-1', type: 'started', detail: 'Started' }] });
  const { v, cx } = await setup(); v.selected = 'task-1'; v.tab = 'Activity';
  assert.match(text(v.render()), /Who did what/);
  click(find(v.render(), 'workflow-event-log'), cx);
  assert.match(text(v.render()), /Started/);
  v.tab = 'Evidence'; let tree = v.render(); assert.ok(find(tree, 'workflow-remove-e1')); assert.ok(find(tree, 'workflow-open-e1'));
  assert.equal(find(tree, 'workflow-path'), null, 'evidence is readable before opening the attachment form');
  click(find(tree, 'workflow-evidence-add'), cx); tree = v.render(); assert.ok(find(tree, 'workflow-attach-report'));
  click(find(tree, 'workflow-new-task'), cx); tree = v.render(); assert.ok(find(tree, 'workflow-title'));
  v.selected = 'task-1'; v.h.is_focused = () => false; tree = v.render();
  const escape = find(tree, 'workflow-dialog').handlers['on_key_down'];
  v.form.title.set_value('Unsent title');
  escape({ key: 'escape' }, cx);
  assert.equal(fake.closedOverlays.length, 0); assert.equal(v.form.title.value(), 'Unsent title');
  v.h.is_focused = () => true;
  escape({ key: 'escape' }, cx);
  assert.equal(fake.runs.some(([name]) => name === 'pane.close'), false, 'Escape never closes the pane'); v.close();
});

test('blocked and review states remain reachable and shortcuts do not steal input keys', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [
    { id: 'blocked', goalId: 'g', title: 'Blocked task', state: 'blocked' },
    { id: 'review', goalId: 'g', title: 'In review', state: 'needs_review' },
  ], events: [] });
  const { v, cx } = await setup(); let tree = v.render();
  assert.ok(find(tree, 'workflow-task-blocked'));
  v.filter = 'In progress'; tree = v.render(); assert.ok(find(tree, 'workflow-task-review'));
  v.selected = 'review'; v.h.is_focused = () => false;
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 'n' }, cx); assert.equal(v.selected, 'review');
  v.h.is_focused = () => true; find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: '?' }, cx);
  assert.ok(find(v.render(), 'shortcut-help-search')); v.close();
});

test('Run shortcut search filters actual window actions and Escape clears then closes help', async () => {
  const { v, cx } = await setup();
  click(find(v.render(), 'workflow-focus-queue'), cx);
  v.shortcutHelp.input.type('evidence', cx);
  let help = find(v.render(), 'shortcut-help');
  assert.match(text(help), /Evidence 3/); assert.ok(!text(help).includes('New task'));
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 'escape' }, cx);
  assert.equal(v.showHelp, true); assert.equal(v.shortcutHelp.query, '');
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 'escape' }, cx);
  assert.equal(v.showHelp, false); assert.equal(fake.closedOverlays.length, 0);
  assert.equal(fake.execs.length, 0); v.close();
});

test('exhausted blocked work offers a review and a follow-up draft without retry or resume commands', async () => {
  const old = { id: 'blocked', goalId: 'g', title: 'Implement search', state: 'blocked', root: '/repo', criteria: 'Search works',
    executor: { address: 'builder', label: 'Builder' }, reviewer: { address: 'reviewer', label: 'Reviewer' }, checks: [['npm', 'test']],
    checksResult: [{ argv: ['npm', 'test'], code: 0 }], round: 1, maxRounds: 1, maxMinutes: 12, revision: 'rev-1', dependsOn: ['prerequisite', 'blocked'],
    attempts: [
      { id: 'impl', role: 'executor', state: 'reported', report: { status: 'completed', summary: 'Added search behavior.' } },
      { id: 'review-1', role: 'reviewer', state: 'reported', revision: 'rev-1', report: { status: 'changes_requested', summary: 'Search ignores case and has no empty state.' } },
      { id: 'review-2', role: 'reviewer', state: 'reported', revision: 'rev-1', report: { status: 'changes_requested', summary: 'Latest finding: preserve the query when returning from results.' } },
    ] };
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [
    { id: 'prerequisite', goalId: 'g', title: 'Prerequisite', state: 'needs_you' }, old,
  ], events: [] });
  const { v, cx } = await setup(); v.selected = old.id;
  let tree = v.render();
  assert.equal(find(tree, 'workflow-action-retry-review'), null);
  assert.equal(find(tree, 'workflow-action-start'), null);
  assert.equal(find(tree, 'workflow-action-resume'), null);
  assert.ok(find(tree, 'workflow-prepare-follow-up'));
  assert.equal(find(tree, 'workflow-review-findings'), null, 'findings use the existing result navigation action');
  assert.equal((text(tree).match(/Findings/g) ?? []).length, 1);
  assert.ok(!text(tree).includes('Added search behavior.'), 'executor success does not obscure blocked reviewer findings on the overview');
  assert.match(text(tree), /Reviewer asked for changes/);
  assert.match(text(tree), /Latest finding: preserve the query/);
  click(find(tree, 'workflow-prepare-follow-up'), cx);
  tree = v.render();
  assert.ok(find(tree, 'workflow-title')); assert.ok(find(tree, 'workflow-create'));
  assert.equal(v.form.title.value(), 'Follow up: Implement search');
  assert.equal(v.form.root.value(), '/repo');
  assert.match(v.form.criteria.value(), /Search works/);
  assert.match(v.form.criteria.value(), /Latest reviewer findings: Latest finding: preserve the query/);
  assert.equal(v.form.checks.value(), 'npm test');
  assert.equal(v.form.maxRounds.value(), '1'); assert.equal(v.form.maxMinutes.value(), '12');
  assert.equal(v.executor, 'builder'); assert.equal(v.reviewer, 'reviewer');
  assert.deepEqual(v.dependsOn, ['prerequisite'], 'preserve prior prerequisites and never make the blocked source its own prerequisite');
  assert.equal(fake.execs.length, 0, 'preparing and inspecting a follow-up never sends or starts work');
  assert.deepEqual(v.tasks.find((task) => task.id === old.id), old, 'the blocked task remains in the task list unchanged');
  v.close();
});

test('retry controls appear only while coordinator attempt budgets and state guards allow them', async () => {
  const { v } = await setup();
  const base = { id: 'task', title: 'Task', root: '/repo', revision: 'rev', checksResult: [{ code: 0 }], maxRounds: 2,
    attempts: [{ id: 'review', role: 'reviewer', state: 'reported', revision: 'older-revision', report: { status: 'changes_requested', summary: 'Fix it.' } }] };
  v.tasks = [{ ...base, state: 'blocked', round: 1 }]; v.selected = 'task';
  let tree = v.render(); assert.ok(find(tree, 'workflow-action-retry-review')); assert.ok(find(tree, 'workflow-action-start'));
  v.tasks = [{ ...base, state: 'blocked', round: 2, attempts: [base.attempts[0], { ...base.attempts[0], id: 'review-2' }, { ...base.attempts[0], id: 'review-3' }] }];
  tree = v.render(); assert.equal(find(tree, 'workflow-action-retry-review'), null); assert.equal(find(tree, 'workflow-action-start'), null);
  v.tasks = [{ ...base, state: 'blocked', round: 1, attempts: [{ ...base.attempts[0], delivery: 'uncertain' }] }];
  tree = v.render(); assert.ok(find(tree, 'workflow-action-retry-review'), 'the coordinator permits review retry when a report exists and its retry budget remains'); assert.equal(find(tree, 'workflow-action-start'), null);
  v.tasks = [{ ...base, state: 'blocked', round: 1, paused: true }];
  tree = v.render(); assert.equal(find(tree, 'workflow-action-start'), null); assert.ok(find(tree, 'workflow-action-resume'));
  v.tasks = [{ ...base, state: 'blocked', round: 2, attempts: [{ ...base.attempts[0] }, { ...base.attempts[0], id: 'review-2' }, { ...base.attempts[0], id: 'review-3', state: 'running' }] }];
  tree = v.render(); assert.equal(find(tree, 'workflow-prepare-follow-up'), null, 'do not offer a follow-up while an attempt can still report');
  v.tasks = [{ ...base, state: 'blocked', round: 2, attempts: [{ ...base.attempts[0] }, { ...base.attempts[0], id: 'review-2' }, { ...base.attempts[0], id: 'review-3', delivery: 'uncertain' }] }];
  tree = v.render(); assert.equal(find(tree, 'workflow-prepare-follow-up'), null, 'resolve uncertain delivery before drafting more work');
  v.close();
});

test('preferences stay pending until accepted and show unavailable metrics with no accepted tasks', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [], events: [], preferences: [
    { id: 'p1', status: 'pending', scope: 'goal', scopeId: 'g', text: 'Keep changes focused' },
  ] });
  const { v } = await setup(); v.tab = 'Preferences'; const tree = v.render();
  assert.match(text(tree), /unavailable/); assert.match(text(tree), /Undecided · Keep changes focused Edit Use Don't use/); assert.match(text(tree), /Accepted guidance applies/); v.close();
});

test('reopening selects the first goal task, while explicit New task survives refresh polling', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [
    { id: 'needs-you', goalId: 'g', title: 'Needs decision', state: 'needs_you' },
    { id: 'planned', goalId: 'g', title: 'Later', state: 'planned' },
  ], events: [], preferences: [], engine: { enabled: false } });
  const { v, cx } = await setup();
  assert.equal(v.selected, 'needs-you');
  click(find(v.render(), 'workflow-new-task'), cx);
  assert.equal(v.explicitNew, true); assert.equal(v.selected, null);
  v.load(cx); await flush(); assert.equal(v.selected, null); assert.ok(find(v.render(), 'workflow-title'));
  v.close();
});

test('every task state produces native-compatible children, including absent optional controls', async () => {
  const {v}=await setup();
  const check=(node)=>{ assert.notEqual(node,null,'native GPUI does not accept null children'); assert.notEqual(node,undefined); for(const child of node?.items??[])check(child); };
  for(const state of ['planned','running','needs_review','needs_you','blocked','accepted','cancelled']) {
    v.tasks=[{id:'native-check',goalId:'g',title:'Task',state,criteria:'Expected result',attempts:[],checksResult:[],messages:[],evidence:[]}];v.selected='native-check';
    for(const tab of ['Overview','Activity','Changes','Evidence','Preferences','Tools']) {v.tab=tab;check(v.render());}
  }
  v.close();
});

test('the first screen explains the decision and keeps sessions and messaging secondary', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'result', goalId: 'g', title: 'Search', state: 'needs_you', round: 1, maxRounds: 2,
    executor: { address: 'builder' }, reviewer: { address: 'reviewer' }, revision: 'current',
    checksResult: [{ code: 0 }], attempts: [{ role: 'executor', report: { summary: 'Search implemented' } }] }];
  v.selected = 'result'; let tree = v.render();
  assert.match(text(tree), /Needs me/); assert.match(text(tree), /Search implemented/);
  assert.match(text(tree), /✓ Tests 1 check passed/);
  assert.ok(find(tree, 'workflow-decide-accept')); assert.ok(find(tree, 'workflow-tab-Changes'));
  assert.equal(find(tree, 'workflow-inspect-result'), null); assert.equal(find(tree, 'workflow-inspect-evidence'), null);
  assert.ok(find(tree, 'workflow-tab-Evidence'));
  assert.equal(find(tree, 'workflow-message'), null); assert.equal(find(tree, 'workflow-focus-executor'), null);
  assert.equal(find(tree, 'workflow-decision'), null);
  click(find(tree, 'workflow-details-toggle'), cx); tree = v.render();
  assert.equal(find(tree, 'workflow-message'), null);
  click(find(tree, 'workflow-task-tools'), cx); tree = v.render();
  assert.ok(find(tree, 'workflow-tool-executor'));
  click(find(tree, 'workflow-tool-message'), cx); assert.ok(find(v.render(), 'workflow-message'));
  click(find(v.render(), 'workflow-tools-back'), cx); tree = v.render();
  click(find(tree, 'workflow-tab-Changes'), cx); assert.equal(v.tab, 'Changes');
  assert.ok(find(v.render(), 'workflow-decide-accept'), 'decision remains reachable after reading reports');
  assert.equal(fake.execs.length, 0); v.close();
});

test('check summary distinguishes partial evidence, failure and a fresh implementation round', async () => {
  const { v } = await setup();
  const task = { id: 'checks', goalId: 'g', title: 'Verify result', state: 'blocked',
    checks: [['node', '--test'], ['npm', 'run', 'lint']], checksResult: [{ code: 0 }], attempts: [] };
  v.tasks = [task]; v.selected = task.id;
  assert.match(text(v.render()), /Tests · 1 of 2 checks passed · incomplete/);
  task.checksResult.push({ code: 1 });
  assert.match(text(v.render()), /✗ Tests 1 of 2 checks failed: npm run lint/);
  task.state = 'running'; task.attempts = [{ role: 'executor', state: 'running' }];
  assert.match(text(v.render()), /Tests · awaiting tests/);
  assert.equal(fake.execs.length, 0, 'summarizing evidence never starts work');
  v.close();
});

test('requesting changes previews the next effect and requires explicit feedback submission', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'result', goalId: 'g', title: 'Search', state: 'needs_you', round: 1, maxRounds: 2, revision: 'current' }];
  v.selected = 'result'; click(find(v.render(), 'workflow-decide-changes'), cx);
  let tree = v.render(); assert.equal(fake.execs.length, 0);
  assert.match(text(tree), /Starts 2nd try \(last\): write, then review/);
  assert.equal(find(tree, 'workflow-send-changes').isDisabled, true);
  assert.equal(find(tree, 'workflow-decide-accept'), null, 'the change request replaces the decision buttons');
  v.form.decision.set_value('Handle empty results');
  fake.exec = async (_command, args) => {
    assert.deepEqual(JSON.parse(args.at(-1)), { action: 'decide', taskId: 'result', outcome: 'changes', text: 'Handle empty results', revision: 'current' });
    return { stdout: '{}' };
  };
  click(find(v.render(), 'workflow-send-changes'), cx); await flush();
  assert.equal(fake.execs.length, 1); assert.equal(v.form.decision.value(), '');
  assert.equal(v.requestChangesFor, null); v.close();
});

test('optional notes cancel without sending and an exhausted task prepares an explicit follow-up', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'result', goalId: 'g', title: 'Search', state: 'needs_you', round: 2, maxRounds: 2 }]; v.selected = 'result';
  assert.equal(find(v.render(), 'workflow-decide-changes').isDisabled, false);
  click(find(v.render(), 'workflow-decision-note-toggle'), cx); v.form.decision.set_value('Unsent thought');
  click(find(v.render(), 'workflow-decision-note-cancel'), cx);
  assert.equal(v.form.decision.value(), ''); assert.equal(find(v.render(), 'workflow-decision'), null);
  click(find(v.render(), 'workflow-decide-changes'), cx); v.form.decision.set_value('Add an empty state');
  assert.match(text(v.render()), /prepares a follow-up task for you to start/);
  click(find(v.render(), 'workflow-send-changes'), cx);
  assert.equal(v.selected, null); assert.equal(v.explicitNew, true);
  assert.match(v.form.criteria.value(), /Requested changes: Add an empty state/);
  assert.equal(v.tasks[0].state, 'needs_you');
  assert.equal(fake.execs.length, 0); v.close();
});

test('decision drafts cannot leak from one task into another task', async () => {
  const { v, cx } = await setup();
  const a = { id: 'a' }, b = { id: 'b' };
  v.editDecisionNote(a, false, cx); v.form.decision.set_value('Only for A');
  v.editDecisionNote(b, true, cx); assert.equal(v.form.decision.value(), '');
  v.editDecisionNote(a, false, cx); assert.equal(v.form.decision.value(), 'Only for A'); v.close();
});

test('a run its agent plan limit stopped can be unlocked, and resumed after Stop all', async () => {
  const { v, cx } = await setup();
  const task = { id: 'task', goalId: 'g', title: 'Task', root: '/repo', state: 'blocked', stoppedBy: 'limit', error: 'Plan limit reached', round: 1, maxRounds: 2, checksResult: [],
    attempts: [{ id: 'a1', role: 'executor', address: 'gone', state: 'running', delivery: 'acknowledged' }] };
  v.tasks = [task]; v.selected = 'task';
  click(find(v.render(), 'workflow-inspect-a1'), cx);
  assert.ok(find(v.render(), 'workflow-reconcile-a1').handlers.on_click, 'its terminal is gone');
  assert.equal(find(v.render(), 'workflow-action-resume'), null);
  v.tasks = [{ ...task, paused: true }];
  assert.ok(find(v.render(), 'workflow-action-resume'));

  // At rest it may go on at the reset, in a checkout another run could have taken.
  fake.agents = [{ address: 'gone', status: 'done' }];
  fake.terminals = [{ address: 'gone', state: 'live', labels: { 'agent.stop': 'rate_limit' } }];
  assert.equal(find(v.render(), 'workflow-reconcile-a1').isDisabled, true);
  assert.match(text(v.render()), /close its tab, then unlock/);
  fake.terminals[0].labels['agent.stop'] = '';
  assert.ok(find(v.render(), 'workflow-reconcile-a1').handlers.on_click);

  // A reviewer Relevo opened can't change that checkout, and a run can't open another: its tab stays.
  fake.terminals[0].labels = { 'agent.stop': 'rate_limit', 'relevo.reviewer-session': '11111111-2222-4333-8444-555555555555' };
  v.tasks[0].attempts[0].role = 'reviewer';
  assert.match(text(v.render()), /Go on in its tab and keep it open/);
  assert.ok(find(v.render(), 'workflow-reconcile-a1').handlers.on_click);
  v.tasks[0].reviewOnly = true;
  assert.doesNotMatch(text(v.render()), /can't open another reviewer/);

  // Herdr can still list a closed terminal, with the labels it had.
  fake.agents = [];
  fake.terminals = [{ address: 'gone', state: 'ended', labels: { 'agent.stop': 'rate_limit' } }];
  assert.ok(find(v.render(), 'workflow-reconcile-a1').handlers.on_click);
  v.close();
});

test('a run cancelled while its agent waits at a plan limit can be unlocked once its tab is closed', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'task', goalId: 'g', title: 'Task', root: '/repo', state: 'cancelled', paused: true, round: 1, maxRounds: 2, checksResult: [],
    attempts: [{ id: 'a1', role: 'executor', address: 't1', state: 'running', delivery: 'uncertain', endedAt: '2026-01-02T12:10:00Z' }] }];
  v.selected = 'task';
  fake.agents = [{ address: 't1', status: 'done' }];
  fake.terminals = [{ address: 't1', state: 'live', labels: { 'agent.stop': 'rate_limit' } }];
  click(find(v.render(), 'workflow-inspect-a1'), cx);
  assert.equal(find(v.render(), 'workflow-reconcile-a1').isDisabled, true);
  fake.agents = [{ address: 't1', status: 'working' }];
  fake.terminals[0].labels = {};
  assert.equal(find(v.render(), 'workflow-reconcile-a1').isDisabled, true);
  fake.agents = []; fake.terminals = [];
  assert.ok(find(v.render(), 'workflow-reconcile-a1').handlers.on_click);
  v.close();
});

test('number shortcuts follow the visible tab order and Escape keeps an input draft', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'result', goalId: 'g', title: 'Result', state: 'needs_you' }]; v.selected = 'result';
  v.h.is_focused = () => true;
  for (const [index, tab] of ['Overview', 'Changes', 'Evidence', 'Activity', 'Preferences'].entries()) {
    find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: String(index + 1) }, cx);
    assert.equal(v.tab, tab);
  }
  v.tab = 'Overview'; v.editDecisionNote(v.tasks[0], true, cx); v.form.decision.set_value('Keep this feedback');
  let focused = false; v.h.is_focused = () => focused; v.h.focus = () => { focused = true; };
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 'escape' }, cx);
  assert.equal(focused, true); assert.equal(v.form.decision.value(), 'Keep this feedback');
  assert.equal(v.requestChangesFor, 'result'); assert.equal(fake.closedOverlays.length, 0);
  assert.equal(fake.execs.length, 0); v.close();
});

test('compact review preserves full context on demand without dispatching or implying missing evidence passed', async () => {
  const { v, cx } = await setup();
  const title = 'Review the complete result '.repeat(12);
  const reviewerSummary = 'A detailed independent report that belongs in Result.';
  v.tasks = [{ id: 'result', goalId: 'g', title, state: 'needs_you', attempts: [
    { id: 'review', role: 'reviewer', report: { status: 'blocked', summary: reviewerSummary } },
  ] }]; v.selected = 'result'; v.engine = { enabled: true };
  let tree = v.render();
  assert.match(text(tree), /Tests · not configured ✗ Reviewer stuck/);
  assert.ok(!text(tree).includes(reviewerSummary));
  assert.ok(!text(find(tree, 'workflow-outcome-header')).includes(title), 'long assignments are disclosed instead of dominating the first screen');
  assert.equal(find(tree, 'workflow-engine-stop'), null);
  click(find(tree, 'workflow-tools-toggle'), cx); tree = v.render();
  assert.ok(find(tree, 'workflow-engine-stop')); assert.ok(find(tree, 'workflow-tab-Preferences'));
  click(find(tree, 'workflow-details-toggle'), cx); assert.ok(text(v.render()).includes(title));
  click(find(v.render(), 'workflow-tab-Changes'), cx); assert.ok(text(v.render()).includes(reviewerSummary));
  assert.equal(fake.execs.length, 0); v.close();
});

test('acceptance from reports immediately advances to the next decision without a navigation click', async () => {
  const a = { id: 'a', goalId: 'g', title: 'First', state: 'needs_you', revision: 'r1' };
  const b = { id: 'b', goalId: 'g', title: 'Second', state: 'needs_you', revision: 'r2' };
  const file = '/home/test/.config/herdr-app/relevo-workflow/state.json';
  fake.files[file] = JSON.stringify({ tasks: [a, b] });
  const { v, cx } = await setup(); v.tab = 'Changes';
  fake.exec = async () => { const doc = { tasks: [{ ...a, state: 'accepted' }, b] }; fake.files[file] = JSON.stringify(doc); return { stdout: JSON.stringify({ doc }) }; };
  click(find(v.render(), 'workflow-decide-accept'), cx); await flush();
  assert.equal(v.selected, 'b'); assert.equal(v.tab, 'Overview'); assert.equal(v.filter, 'Needs me');
  assert.match(text(v.render()), /Acceptance saved/); assert.equal(find(v.render(), 'workflow-task-a'), null);
  assert.ok(find(v.render(), 'workflow-task-b')); v.close();
});

test('accepting the last task shows completion, persists across reopening, and keeps history accessible', async () => {
  const a = { id: 'a', goalId: 'g', title: 'First', state: 'needs_you', revision: 'r1' };
  const file = '/home/test/.config/herdr-app/relevo-workflow/state.json';
  fake.files[file] = JSON.stringify({ tasks: [a] }); const { v, cx } = await setup();
  fake.exec = async () => { const doc = { tasks: [{ ...a, state: 'accepted' }] }; fake.files[file] = JSON.stringify(doc); return { stdout: JSON.stringify({ doc }) }; };
  click(find(v.render(), 'workflow-decide-accept'), cx); await flush();
  assert.equal(v.selected, null); assert.match(text(v.render()), /You're all caught up/);
  assert.equal(find(v.render(), 'workflow-tab-Overview'), null); assert.equal(find(v.render(), 'workflow-title'), null);
  click(find(v.render(), 'workflow-view-history'), cx); assert.equal(v.selected, 'a');
  assert.match(text(v.render()), /Accepted and saved in History/); v.close();
  const reopened = await setup(); assert.equal(reopened.v.selected, null); assert.match(text(reopened.v.render()), /You're all caught up/); reopened.v.close();
});

test('filters keep selection consistent and failed work remains actionable rather than completed', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'a', state: 'accepted', title: 'Accepted' }, { id: 'b', state: 'failed', title: 'Failed' }];
  v.selectFilter('Completed', cx); assert.equal(v.selected, 'a');
  v.selectFilter('Needs me', cx); assert.equal(v.selected, 'b');
  v.selectFilter('In progress', cx); assert.equal(v.selected, null); assert.match(text(v.render()), /No work in progress/); v.close();
});

test('task creation discloses setup only when needed and keeps the draft through validation', async () => {
  const { v, cx } = await setup();
  assert.ok(find(v.render(), 'workflow-title')); assert.ok(find(v.render(), 'workflow-criteria'));
  assert.equal(find(v.render(), 'workflow-root'), null); assert.equal(find(v.render(), 'workflow-checks'), null);
  v.form.title.set_value('Add search'); v.form.criteria.set_value('Find matching items');
  click(find(v.render(), 'workflow-create'), cx);
  assert.ok(find(v.render(), 'workflow-root')); assert.equal(v.form.title.value(), 'Add search');
  assert.equal(fake.execs.length, 0);
  fake.agents = [agent('a', 'A'), agent('b', 'B')];
  v.form.root.set_value('/work'); v.executor = 'a'; v.reviewer = 'b'; v.checkPreset = 'custom'; v.form.checks.set_value('npm "test');
  v.create(cx); assert.ok(find(v.render(), 'workflow-checks'));
  assert.equal(v.form.criteria.value(), 'Find matching items'); assert.equal(fake.execs.length, 0); v.close();
});

test('Tools search and skill preview never send until explicit queue confirmation', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'a', goalId: 'g', title: 'Search', state: 'needs_you', executor: { address: 'builder' } }]; v.selected = 'a';
  click(find(v.render(), 'workflow-task-tools'), cx);
  v.form.toolSearch.type('fix', cx);
  let tree = v.render(); assert.equal(find(tree, 'workflow-tool-result'), null);
  assert.ok(find(tree, 'workflow-tool-skill-fix'));
  click(find(tree, 'workflow-tool-skill-fix'), cx);
  assert.match(text(v.render()), /Recipient: builder/); assert.match(text(v.render()), /may change the pending result/);
  assert.equal(fake.execs.length, 0);
  click(find(v.render(), 'workflow-tool-cancel'), cx); assert.equal(find(v.render(), 'workflow-tool-confirm'), null);
  click(find(v.render(), 'workflow-tool-skill-fix'), cx);
  fake.exec = async (_command, args) => {
    assert.deepEqual(JSON.parse(args.at(-1)), { action: 'skill', taskId: 'a', skill: 'fix-ci', mode: 'queue' });
    return { stdout: '{}' };
  };
  click(find(v.render(), 'workflow-tool-confirm'), cx); await flush();
  assert.equal(fake.execs.length, 1); assert.equal(v.toolPreview, null); v.close();
});

test('Tools keyboard escape returns to the result, isolates task previews and protects typing', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'a', title: 'A', state: 'running' }, { id: 'b', title: 'B', state: 'accepted' }]; v.selected = 'a';
  v.h.is_focused = () => false;
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 't' }, cx); assert.equal(v.tab, 'Overview');
  v.h.is_focused = () => true;
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 't' }, cx); assert.equal(v.tab, 'Tools');
  click(find(v.render(), 'workflow-tool-skill-review'), cx); assert.ok(find(v.render(), 'workflow-tool-confirm'));
  v.selected = 'b'; assert.equal(find(v.render(), 'workflow-tool-confirm'), null);
  assert.equal(find(v.render(), 'workflow-tool-skill-review').isDisabled, true);
  assert.equal(find(v.render(), 'workflow-tool-message').isDisabled, true);
  v.h.is_focused = () => false;
  find(v.render(), 'workflow-dialog').handlers.on_key_down({ key: 'escape' }, cx);
  assert.equal(v.tab, 'Overview'); assert.equal(fake.closedOverlays.length, 0); assert.equal(fake.execs.length, 0); v.close();
});

test('Activity distinguishes actual delivery and reports without inventing autonomous agent calls', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'a', title: 'A', state: 'blocked', attempts: [
    { id: 'one', role: 'executor', address: 'builder', delivery: 'acknowledged', state: 'reported', prompt: 'Exact assignment', report: { status: 'completed', summary: 'Implementation report' } },
    { id: 'two', role: 'reviewer', address: 'reviewer', delivery: 'uncertain', state: 'running', prompt: 'Review assignment' },
  ] }]; v.selected = 'a'; v.tab = 'Activity';
  let tree = v.render();
  assert.match(text(tree), /1\. Writer/); assert.match(text(tree), /Report: Completed/);
  assert.match(text(tree), /2\. Reviewer/); assert.match(text(tree), /Delivery uncertain/);
  assert.match(text(tree), /No acceptance recorded/); assert.ok(!text(tree).includes('Exact assignment'));
  click(find(tree, 'workflow-prompt-toggle-one'), cx); assert.match(text(v.render()), /Exact assignment/);
  assert.equal(fake.execs.length, 0); v.close();
});

test('message drafts remain bound to the selected task and clear only after success', async () => {
  const { v, cx } = await setup();
  v.tasks = [{ id: 'a', title: 'A', state: 'running' }, { id: 'b', title: 'B', state: 'running' }]; v.selected = 'a'; v.openTools(cx);
  click(find(v.render(), 'workflow-tool-message'), cx); v.form.message.set_value('Only A');
  v.selected = 'b'; click(find(v.render(), 'workflow-tool-message'), cx); assert.equal(v.form.message.value(), '');
  v.form.message.set_value('Only B'); v.selected = 'a'; click(find(v.render(), 'workflow-tool-message'), cx); assert.equal(v.form.message.value(), 'Only A');
  fake.exec = async () => ({ code: 1, stderr: 'offline' });
  click(find(v.render(), 'workflow-message-queue'), cx); await flush(); assert.equal(v.form.message.value(), 'Only A');
  fake.exec = async () => ({ stdout: '{}' });
  click(find(v.render(), 'workflow-message-queue'), cx); await flush(); assert.equal(v.form.message.value(), ''); v.close();
});

test('a new prompt-only run opens agent setup directly without a plan or dispatch', async () => {
  const { newGoal, saveGoal, emptyGoals } = await import('../lib/goals.js');
  const goal = { ...newGoal('g', 'Add keyboard search'), criteria: 'Add keyboard search\nKeep the existing filters.' };
  fake.focused = { cwd: '/work/app' };
  fake.panes = [{ cwd: '/work/app' }, { cwd: '/work/other' }];
  fake.files['/home/test/.config/herdr-app/relevo-goals.json'] = JSON.stringify(saveGoal(emptyGoals(), goal, 0));
  const { v, cx } = await setup();
  assert.equal(v.tab, 'Overview'); assert.equal(v.taskSetupOpen, true);
  assert.equal(v.form.title.value(), goal.title); assert.equal(v.form.criteria.value(), goal.criteria);
  assert.equal(fake.execs.length, 0);
  assert.match(text(v.render()), /Start run/);
  assert.doesNotMatch(text(v.render()), /WORK QUEUE/);
  assert.equal(v.form.root.value(), '/work/app');
  assert.ok(find(v.render(), 'workflow-change-repository'));
  click(find(v.render(), 'workflow-change-repository'), cx);
  click(find(v.render(), 'workflow-repository-1'), cx);
  assert.equal(v.form.root.value(), '/work/other');
  assert.ok(find(v.render(), 'workflow-change-repository'));
  assert.equal(find(v.render(), 'workflow-criteria'), null, 'the saved prompt is summarized without asking for it twice');
  click(find(v.render(), 'workflow-edit-prompt'), cx);
  assert.ok(find(v.render(), 'workflow-criteria'));
  v.form.criteria.set_value('Edited prompt');
  v.load(cx); await flush();
  assert.equal(v.form.criteria.value(), 'Edited prompt', 'refresh never reseeds an edited draft');
  v.close();
});

test('a result link selects its exact task once and cannot select a task from another run', async () => {
  const path = '/home/test/.config/herdr-app/relevo-workflow/state.json';
  const state = { tasks: [
    { id: 'first', goalId: 'g', title: 'First result', state: 'needs_you' },
    { id: 'second', goalId: 'g', title: 'Second result', state: 'needs_you' },
    { id: 'foreign', goalId: 'other', title: 'Other run', state: 'needs_you' },
  ], events: [] };
  fake.files[path] = JSON.stringify(state);
  openWorkflow('g', 'second'); fake.props = fake.runs.findLast(([name]) => name === 'pane.split')[1].props;
  const v = new Workflow(), cx = fakeCx(); v.init({}, cx); await flush();
  assert.equal(v.selected, 'second'); assert.equal(v.filter, 'Needs me');
  v.selected = 'first'; state.tasks[0].title = 'Updated result'; fake.files[path] = JSON.stringify(state);
  v.load(cx); await flush(); assert.equal(v.selected, 'first', 'polling does not steal selection back'); v.close();
  fake.props = { goalId: 'g', taskId: 'foreign' };
  const other = new Workflow(); other.init({}, cx); await flush();
  assert.equal(other.selected, 'first'); assert.equal(fake.execs.length, 0); other.close();
});

test('a new run reuses the agents of the last task in its repository and Start creates and starts at once', async () => {
  const { newGoal, saveGoal, emptyGoals } = await import('../lib/goals.js');
  const goal = { ...newGoal('g', 'Add keyboard search'), criteria: 'Add keyboard search' };
  fake.focused = { cwd: '/work/app' }; fake.panes = [{ cwd: '/work/app' }];
  fake.agents = [{ ...agent('agent:one', 'Codex'), cwd: '/work/app' }, { ...agent('agent:two', 'Claude'), cwd: '/work/app' }];
  fake.files['/home/test/.config/herdr-app/relevo-goals.json'] = JSON.stringify(saveGoal(emptyGoals(), goal, 0));
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 'old', goalId: 'other', title: 'Earlier', state: 'accepted', root: '/work/app',
    executor: { address: 'agent:one' }, reviewer: { address: 'agent:two' }, checks: [], maxRounds: 3, maxMinutes: 15 }], events: [], preferences: [], engine: { enabled: false } });
  const { v, cx } = await setup();
  assert.equal(v.executor, 'agent:one'); assert.equal(v.reviewer, 'agent:two');
  assert.equal(v.taskSetupOpen, false, 'resolved setup stays folded');
  assert.match(text(find(v.render(), 'workflow-task-setup')), /app · Codex → Claude/);
  let payload;
  fake.exec = async (_cmd, args) => { payload = JSON.parse(args.at(-1)); return { stdout: '{"doc":{},"result":{"taskId":"new"}}' }; };
  v.render().handlers.on_key_down({ key: 'enter', modifiers: { platform: true } }, cx); await flush();
  assert.equal(payload.action, 'create'); assert.equal(payload.start, true);
  assert.equal(payload.task.maxRounds, 3); assert.equal(payload.task.maxMinutes, 15);
  v.close();
});

test('Save for later creates without starting', async () => {
  const { v, cx } = await setup(); fake.agents = [agent('agent:one', 'One'), agent('agent:two', 'Two')];
  v.form.title.set_value('Later'); v.form.root.set_value('/work/app'); v.form.criteria.set_value('Works'); v.executor = 'agent:one'; v.reviewer = 'agent:two';
  let payload;
  fake.exec = async (_cmd, args) => { payload = JSON.parse(args.at(-1)); return { stdout: '{"doc":{},"result":{"taskId":"new"}}' }; };
  click(find(v.render(), 'workflow-create'), cx); await flush();
  assert.equal(payload.action, 'create'); assert.equal(payload.start, undefined);
  v.close();
});

test('the decision shows the whole agent summary behind one toggle and opens the diff with a way back', async () => {
  const long = `${'Detail. '.repeat(200)}Final line`;
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 't', goalId: 'g', title: 'Result', state: 'needs_you', revision: 'r1', root: '/work/app',
    executor: { address: 'agent:one' }, reviewer: { address: 'agent:two' }, checks: [], checksResult: [], evidence: [], round: 1, maxRounds: 2,
    attempts: [{ id: 'a1', role: 'executor', state: 'reported', report: { status: 'completed', summary: long } }] }], events: [], preferences: [], engine: { enabled: false } });
  const { v, cx } = await setup();
  assert.doesNotMatch(text(v.render()), /Final line/);
  click(find(v.render(), 'workflow-summary-toggle'), cx);
  assert.match(text(v.render()), /Final line/);
  fake.exec = async (cmd) => ({ stdout: cmd === 'git' ? '/work/app\n' : '' });
  click(find(v.render(), 'workflow-decision-diff'), cx); await flush();
  const split = fake.runs.find(([name]) => name === 'pane.split');
  assert.deepEqual(split[1].props.back, { goalId: 'g', taskId: 't' });
  v.close();
});

test('Command-Enter from the prompt or the change request field acts like the shortcut on the window', async () => {
  const { v, cx } = await setup(); fake.agents = [agent('agent:one', 'One'), agent('agent:two', 'Two')];
  v.form.title.set_value('Search'); v.form.root.set_value('/work/app'); v.form.criteria.set_value('Works\n'); v.executor = 'agent:one'; v.reviewer = 'agent:two';
  const payloads = [];
  fake.exec = async (_cmd, args) => { payloads.push(JSON.parse(args.at(-1))); return { stdout: '{"doc":{},"result":{"taskId":"new"}}' }; };
  v.form.criteria.submit({ secondary: true }, cx); await flush();
  assert.equal(payloads[0].action, 'create'); assert.equal(payloads[0].start, true); assert.equal(payloads[0].task.criteria, 'Works');
  v.close();

  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 't', goalId: 'g', title: 'Result', state: 'needs_you', revision: 'r1', root: '/work/app',
    executor: { address: 'agent:one' }, reviewer: { address: 'agent:two' }, checks: [], checksResult: [], evidence: [], round: 1, maxRounds: 3, attempts: [] }], events: [], preferences: [], engine: { enabled: false } });
  const second = await setup();
  second.v.editDecisionNote(second.v.tasks[0], true, second.cx);
  second.v.form.decision.set_value('Handle empty input\n');
  second.v.form.decision.submit({ secondary: true }, second.cx); await flush();
  assert.equal(payloads.at(-1).action, 'decide'); assert.equal(payloads.at(-1).outcome, 'changes');
  second.v.close();
});

test('agents are named by program and tab, not their changing terminal title, and a preloaded setup stays folded', async () => {
  const { newGoal, saveGoal, emptyGoals } = await import('../lib/goals.js');
  fake.focused = { cwd: '/work/lab' }; fake.panes = [{ cwd: '/work/lab' }];
  fake.agents = [
    { address: 't1', title: 'lab | main | Ready', tab_name: '1', program: { name: 'Codex' }, status: 'idle', cwd: '/work/lab' },
    { address: 't2', title: 'Review task setup', tab_name: 'Review · Team Haiku', program: { name: 'Claude Code' }, status: 'idle', cwd: '/work/lab' },
  ];
  fake.files['/home/test/.config/herdr-app/relevo-goals.json'] = JSON.stringify(saveGoal(emptyGoals(), { ...newGoal('g', 'Check'), criteria: 'Check' }, 0));
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 'old', goalId: 'other', title: 'Earlier', state: 'accepted', root: '/work/lab',
    executor: { address: 't1' }, reviewer: { address: 't2' }, checks: [['node', '--test']], maxRounds: 2, maxMinutes: 5 }], events: [], preferences: [], engine: { enabled: false } });
  const { v } = await setup();
  assert.match(text(find(v.render(), 'workflow-task-setup')), /^lab · Codex → Claude Code · Review · Team Haiku$/);
  assert.equal(v.taskAdvancedOpen, false);
  v.close();
});

test('a run pane registers itself, is reused when opened again and closes with its own pane', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [
    { id: 'a', goalId: 'g', title: 'First', state: 'needs_you' }, { id: 'b', goalId: 'g', title: 'Second', state: 'needs_you' }], events: [], preferences: [], engine: { enabled: false } });
  fake.focused = { pane: 'run-pane' }; fake.panes = [{ pane: 'run-pane', mod: 'relevo' }];
  fake.props = { goalId: 'g' };
  const v = new Workflow(), cx = fakeCx(); v.init({}, cx); await flush();
  cx.timers.find((timer) => timer.ms === 300)?.fn(cx);
  assert.deepEqual(fake.stored['relevo.runs.open'], { g: 'run-pane' });
  fake.runs.length = 0;
  openWorkflow('g', 'b');
  assert.deepEqual(fake.runs, [['pane.focus', { pane: 'run-pane' }]], 'no second pane for the same run');
  v.render(); assert.equal(v.selected, 'b');
  click(find(v.render(), 'workflow-close'), cx);
  assert.deepEqual(fake.runs.at(-1), ['pane.close', { pane: 'run-pane' }]);
  v.close(); assert.deepEqual(fake.stored['relevo.runs.open'], {});
});

test('a run window left open from an earlier version can still be closed', async () => {
  fake.props = { goalId: 'g', overlay: 'old-window' };
  const v = new Workflow(), cx = fakeCx(); v.init({}, cx); await flush();
  click(find(v.render(), 'workflow-close'), cx);
  assert.deepEqual(fake.closedOverlays, ['old-window']); v.close();
});

test('the decision bar sits outside the scrolling content and the summary renders as markdown', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 't', goalId: 'g', title: 'Result', state: 'needs_you', revision: 'r1', root: '/work/app',
    executor: { address: 'a', label: 'Codex' }, reviewer: { address: 'b', label: 'Claude' }, checks: [], checksResult: [], evidence: [], round: 1, maxRounds: 2,
    attempts: [{ id: 'x', role: 'executor', state: 'reported', report: { status: 'completed', summary: 'Uses `workflowItems`.' } }] }], events: [], preferences: [], engine: { enabled: false } });
  const { v } = await setup(); const tree = v.render();
  const scroll = find(tree, 'workflow-panel-Overview-t');
  assert.ok(find(tree, 'workflow-decision-card'));
  assert.equal(find(scroll, 'workflow-decision-card'), null);
  assert.equal(find(tree, 'workflow-summary-x').kind, 'textview');
  assert.match(text(find(tree, 'workflow-status-chips')), /Codex → Claude · 1st try of 2/);
  v.close();
});

test('a run pane reloaded with the mod finds its registered pane even without focus', async () => {
  fake.stored['relevo.runs.open'] = { g: 'kept-pane' };
  fake.focused = { pane: 'terminal-pane' }; fake.panes = [{ pane: 'kept-pane', mod: 'relevo' }, { pane: 'terminal-pane' }];
  fake.props = { goalId: 'g' };
  const v = new Workflow(), cx = fakeCx(); v.init({}, cx); await flush();
  cx.timers.find((timer) => timer.ms === 300)?.fn(cx);
  assert.equal(v.pane, 'kept-pane'); assert.ok(find(v.render(), 'workflow-close')); v.close();
});

test('own worktree mode creates the checkout, opens its writer and starts once it is ready; the reviewer opens later', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  v.form.title.set_value('Fix search'); v.form.root.set_value('/work/app'); v.form.criteria.set_value('Search works');
  assert.match(text(find(v.render(), 'workflow-task-setup')), /app · own worktree · Codex → /);
  assert.equal(find(v.render(), 'workflow-create'), null, 'a worktree run starts; it is not saved for later');
  const payloads = [];
  fake.exec = async (_cmd, args) => {
    const payload = JSON.parse(args.at(-1)); payloads.push(payload);
    if (payload.action === 'prepare-worktree') return { code: 0, stdout: JSON.stringify({ result: { path: '/home/test/.herdr/worktrees/app/fix-search-abc123', branch: 'run/fix-search-abc123', base: '/work/app', copied: 0 } }) };
    return { code: 0, stdout: '{"doc":{},"result":{"taskId":"new"}}' };
  };
  click(find(v.render(), 'workflow-start-new'), cx); await flush();
  assert.deepEqual(payloads[0], { action: 'prepare-worktree', root: '/work/app', title: 'Fix search' });
  const opened = () => fake.runs.filter(([name, args]) => ['tab.new', 'space.new'].includes(name) && args.folder === '/home/test/.herdr/worktrees/app/fix-search-abc123');
  v.launch.openedAt -= 2000; v.launchTick(cx);
  assert.deepEqual(opened().map(([, args]) => args.tab ?? args.name), ['Writer · fix-search'], 'one tab; the role first, so a cut name still tells them apart');
  fake.agents = [{ address: 't9', tab_name: 'Writer · fix-search', status: 'blocked' }];
  v.launchTick(cx);
  const card = text(find(v.render(), 'workflow-launch-card'));
  assert.match(card, /Writer \S+ · waits on a question in its tab/); assert.match(card, /Reviewer \S+ · opens to review/);
  fake.agents[0].status = 'idle'; v.launchTick(cx); await flush();
  const create = payloads.find((payload) => payload.action === 'create');
  assert.equal(create.start, true); assert.equal(create.task.root, '/home/test/.herdr/worktrees/app/fix-search-abc123');
  assert.deepEqual(create.task.worktree, { branch: 'run/fix-search-abc123', base: '/work/app' });
  assert.equal(create.task.executor.address, 't9'); assert.equal(create.task.executor.label, 'Codex');
  const { accountOf } = await import('../accounts.js');
  assert.equal(create.task.reviewer, undefined); assert.equal(create.task.reviewLater.label, accountOf(create.task.reviewLater.account).label);
  assert.equal(opened().length, 1, 'the reviewer is not opened at the start');
  v.close();
});

test('run agents start with their model, in auto mode and with access to the report folder', async () => {
  const { runAgentArgs } = await import('../workflow.js');
  const reports = '/h/relevo-workflow/reports';
  assert.deepEqual(runAgentArgs('codex', 'executor', '/h'), ['--sandbox', 'danger-full-access', '--ask-for-approval', 'on-request', '--add-dir', reports]);
  const codexRev = runAgentArgs('codex', 'reviewer', '/h', '/wt');
  assert.equal(codexRev.includes('workspace-write'), false, 'a Codex reviewer cannot write the checkout');
  assert.throws(() => runAgentArgs('agy', 'reviewer', '/h'), /needs its checkout/);
  const reviewer = runAgentArgs('personal', 'reviewer', '/h', '/wt'), executor = runAgentArgs('personal', 'executor', '/h');
  assert.deepEqual(reviewer.slice(0, 4), ['--add-dir', reports, '--permission-mode', 'dontAsk']);
  assert.deepEqual(reviewer.slice(-2), ['--tools', 'Read,Write,Grep,Glob']);
  assert.equal(executor.includes('--tools'), false);
  const settings = JSON.parse(executor[executor.indexOf('--settings') + 1]);
  assert.equal(settings.sandbox, undefined, 'builds that need the network or a cache outside the worktree run; RUN_SANDBOX turns it back on');
  assert.ok(settings.permissions.deny.includes('Edit(//h/relevo-workflow/*.*)'), 'state and locks are not editable');
  assert.ok(!settings.permissions.deny.some((rule) => rule.includes('reports')), 'reports stay writable');
  assert.deepEqual(executor.slice(0, 4), ['--add-dir', reports, '--permission-mode', 'auto']);
});

test('a worktree launch starts with no first message, accepts a working agent and Start resumes a stalled wait', async () => {
  const { launchArgv } = await import('../accounts.js');
  const { SHELL_DISPATCH, shellArgs, shellScript } = await import('../lib/session-env.js');
  const argv = launchArgv('codex', null, ['-m', 'x']);
  assert.ok(argv.includes(SHELL_DISPATCH));
  assert.equal(shellScript(argv), 'codex "$1" "$2"');
  assert.deepEqual(shellArgs(argv), ['-m', 'x']);
  assert.equal(argv[0], '/usr/bin/env');
  for (const name of ['CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_CHILD_SESSION']) assert.ok(argv.join(' ').includes(`-u ${name} `), name);
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  v.launch = { stage: 'stalled', fields: { goalId: 'g', title: 'T', root: '/work/app', criteria: 'c', checks: [], dependsOn: [], maxRounds: 2, maxMinutes: 5 },
    accounts: { executor: 'codex', reviewer: 'personal' }, at: 0, openedAt: 0,
    worktree: { path: '/wt', branch: 'run/t-1', base: '/work/app' }, tabs: { executor: 't-1 · build' } };
  const payloads = [];
  fake.exec = async (cmd, args) => { if (cmd === 'hc') return null; payloads.push(JSON.parse(args.at(-1))); return { code: 0, stdout: '{"doc":{},"result":{"taskId":"new"}}' }; };
  v.create(cx, { start: true });
  assert.equal(v.launch.stage, 'waiting'); assert.equal(payloads.length, 0, 'no second worktree');
  v.launchTick(cx); assert.match(text(find(v.render(), 'workflow-launch-card')), /Writer \S+ · waits on a question in its tab/);
  fake.agents = [{ address: 't1', tab_name: 't-1 · build', status: 'working' }];
  v.launchTick(cx); await flush();
  assert.equal(payloads[0].action, 'create'); assert.equal(payloads[0].task.root, '/wt');
  v.close();
});

test('an accepted worktree run offers a draft PR, and removing it closes its tabs first', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 't', goalId: 'g', title: 'Notes', state: 'accepted', revision: 'r', root: '/wt',
    executor: { address: 'a', label: 'Codex' }, reviewer: { address: 'b', label: 'Personal' }, checks: [], checksResult: [], evidence: [], round: 1, maxRounds: 2, attempts: [],
    worktree: { path: '/wt', branch: 'run/notes-1', base: '/work/app', commit: 'a'.repeat(40) } }], events: [], preferences: [], engine: { enabled: false } });
  fake.spaces = [{ id: 's', tabs: [{ id: 'tab-build', name: 'notes-1 · build' }, { id: 'tab-review', name: 'notes-1 · review' }, { id: 'other', name: 'notes-10 · build' }] }];
  const payloads = [];
  fake.exec = async (_cmd, args) => { const p = JSON.parse(args.at(-1)); payloads.push(p);
    return { code: 0, stdout: JSON.stringify(p.action === 'worktree-status' ? { result: { exists: true, dirty: false, ahead: 1 } } : { result: {} }) }; };
  const { v, cx } = await setup(); v.selected = 't';
  v.launchTick(cx); await flush();
  assert.deepEqual(payloads[0], { action: 'worktree-status', taskId: 't' });
  const tree = v.render();
  assert.match(text(find(tree, 'workflow-worktree')), /run\/notes-1 · committed aaaaaaa/);
  click(find(tree, 'workflow-worktree-pr'), cx); await flush();
  assert.equal(payloads.at(-1).action, 'worktree-pr');
  v.launchTick(cx); await flush();
  click(find(v.render(), 'workflow-worktree-remove'), cx); await flush();
  assert.deepEqual(fake.runs.filter(([name]) => name === 'tab.close').map(([, args]) => args.id), ['tab-build', 'tab-review']);
  assert.equal(payloads.at(-1).action, 'worktree-remove');
  v.close();
});

test('worktree setup skips an account at its limit by default and marks it in the picker', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v } = await setup();
  v.form.root.set_value('/work/app');
  v.quotas = { codex: { h5: { pct: 100 }, d7: null } };
  const { executor } = v.runAccounts();
  assert.notEqual(executor, 'codex');
  v.taskSetupOpen = true; v.form.title.set_value('t'); v.form.criteria.set_value('c');
  assert.match(text(find(v.render(), 'workflow-executor-account-codex')), /^X Codex 100%$/);
  v.quotas = { codex: { updated: 1, h5: null, d7: null } };
  assert.match(text(find(v.render(), 'workflow-executor-account-codex')), /^X Codex$/, 'ended windows show no number');
  v.close();
});

test('the task list follows the shown task when its state moves it to another list', async () => {
  const { v } = await setup();
  const base = { id: 't', goalId: 'g', title: 'Run', attempts: [], checks: [], checksResult: [], evidence: [] };
  v.explicitNew = false;
  v.applyState({ tasks: [{ ...base, state: 'running' }], events: [], preferences: [], engine: { enabled: true } });
  v.selected = 't'; v.filter = 'In progress';
  v.applyState({ tasks: [{ ...base, state: 'needs_you' }], events: [], preferences: [], engine: { enabled: true } });
  assert.equal(v.selected, 't'); assert.equal(v.filter, 'Needs me');
  v.close();
});

test('a run terminal stuck on the Codex update prompt is skipped once, and other prompts are left alone', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  const { codexUpdatePrompt } = await import('../workflow-runs.js');
  const update = 'Update available · 0.167.0 → 0.167.1\n› 1. Update now (runs `brew upgrade --cask codex`)\n  2. Skip\n  enter continue · esc skip';
  assert.equal(codexUpdatePrompt(update), true);
  assert.equal(codexUpdatePrompt('Do you trust the files in this folder?\n  enter continue · esc skip'), false);
  v.launch = { stage: 'waiting', fields: { goalId: 'g', title: 'T', root: '/work/app' }, accounts: { executor: 'codex', reviewer: 'personal' }, at: Date.now(), openedAt: 0,
    worktree: { path: '/wt', branch: 'run/t-1', base: '/work/app' }, tabs: { executor: 't-1 · build' } };
  fake.terminals = [{ address: 't1', cwd: '/wt' }, { address: 't7', cwd: '/wt' }, { address: 't9', cwd: '/elsewhere' }];
  const calls = [];
  fake.exec = async (cmd, args) => { calls.push([cmd, ...args].join(' '));
    return args[0] === 'read' ? { stdout: args[1] === 't1' ? update : 'Do you trust the files in this folder?' } : null; };
  v.launchTick(cx); await flush();
  v.launchTick(cx); await flush();
  assert.deepEqual(calls.filter((line) => line.startsWith('hc keys')), ['hc keys t1 esc'], 'only the update prompt, only once');
  assert.equal(calls.some((line) => /read t9/.test(line)), false, 'other folders are not read');
  v.close();
});

test('an agent started from a core that came from a Claude session gets none of its variables, and keeps the shell\'s own', async () => {
  const { execFileSync } = await import('node:child_process');
  const { shellArgv } = await import('../accounts.js');
  const { shellArgs, shellScript } = await import('../lib/session-env.js');
  const argv = shellArgv('printf "%s|%s|%s|%s|%s" "${CLAUDE_CONFIG_DIR-unset}" "${CLAUDE_CODE_CHILD_SESSION-unset}" "${CLAUDE_JOB_DIR-unset}" "${CLAUDE_CODE_USE_BEDROCK-unset}" "$1"', 'a b');
  const [env, ...rest] = argv;
  const shAt = rest.indexOf('/bin/sh');
  const inherited = { PATH: process.env.PATH, HOME: '/nonexistent', CLAUDE_CONFIG_DIR: '/x/.claude-work', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_JOB_DIR: '/x/.claude/jobs/548a2836', CLAUDE_CODE_USE_BEDROCK: '1' };
  // A plain sh in the login shell's place: the variables go before any shell runs, without sourcing /etc/profile.
  const out = execFileSync(env, [...rest.slice(0, shAt), '/bin/sh', '-c', shellScript(argv), 'sh', ...shellArgs(argv)], { env: inherited, encoding: 'utf8' });
  assert.equal(out, 'unset|unset|unset|1|a b');
});

test('a result waiting on the person shows what nobody could verify beside Accept, and keeps the review itself in Result', async () => {
  const { v } = await setup();
  v.tasks = [{ id: 'result', goalId: 'g', title: 'Multiply', state: 'needs_you', round: 1, maxRounds: 2, revision: 'current',
    executor: { address: 'builder' }, reviewer: { address: 'reviewer' }, checksResult: [{ code: 0 }],
    attempts: [{ id: 'a1', role: 'executor', report: { status: 'completed', summary: 'Multiply works', notProven: ['Large numbers'] } },
      { id: 'a2', role: 'reviewer', report: { status: 'completed', summary: 'Matches the task',
        findings: [{ level: 'minor', where: 'math.js:2', issue: 'Name could be clearer', fix: '' }], notRun: ['node --test'], notProven: ['The output is from this state'] } }] }];
  v.selected = 'result';
  const tree = v.render(), words = text(tree);
  assert.ok(find(tree, 'workflow-review-notes'));
  assert.match(words, /Before you accept The reviewer found minor math\.js:2 Name could be clearer Not checked · 3/);
  find(tree, 'workflow-notes-result-unchecked-head').handlers.on_click({}, { notify() {} });
  assert.match(text(v.render()), /Not checked · 3 • node --test • The output is from this state • Large numbers/);
  assert.doesNotMatch(words, /Matches the task/);
  assert.ok(find(tree, 'workflow-decide-accept'));
  v.close();
});

test('an accepted worktree run in a repository without origin offers only Remove worktree', async () => {
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [{ id: 't', goalId: 'g', title: 'Notes', state: 'accepted', revision: 'r', root: '/wt',
    executor: { address: 'a', label: 'Codex' }, reviewer: { address: 'b', label: 'Personal' }, checks: [], checksResult: [], evidence: [], round: 1, maxRounds: 2, attempts: [],
    worktree: { path: '/wt', branch: 'run/notes-1', base: '/work/app', commit: 'a'.repeat(40) } }], events: [], preferences: [], engine: { enabled: false } });
  fake.exec = async (_cmd, args) => { const p = JSON.parse(args.at(-1));
    return { code: 0, stdout: JSON.stringify(p.action === 'worktree-status' ? { result: { exists: true, dirty: false, ahead: 1, origin: false } } : { result: {} }) }; };
  const { v, cx } = await setup(); v.selected = 't';
  v.launchTick(cx); await flush();
  const tree = v.render();
  assert.equal(find(tree, 'workflow-worktree-pr'), null);
  assert.ok(find(tree, 'workflow-worktree-remove'));
  v.close();
});

test('run setup names the roles in plain words', async () => {
  const { v } = await setup(); v.taskSetupOpen = true;
  const words = text(v.render());
  assert.match(words, /Writes it/); assert.match(words, /Reviews it/);
  assert.doesNotMatch(words, /Implementer|Independent reviewer|Executor/);
  v.close();
});

test('a run agent asking to trust its worktree is named in the run window, and only Trust and continue answers it', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  const { trustKeys } = await import('../workflow-runs.js');
  const claude = 'Quick safety check: Is this a project you created or one you trust?\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel';
  const codex = 'Trust this folder? Codex can read, edit, and run files here.\n› 1. Trust and continue\n  2. Back to Agent Command Center';
  assert.deepEqual([trustKeys(claude), trustKeys(claude.replace('❯ No', '  No').replace('   Yes', ' ❯ Yes')), trustKeys(codex), trustKeys('Update available · 1 → 2\n esc skip')],
    [['down', 'enter'], ['enter'], ['enter'], null]);
  const agy = 'Do you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit\n\n  ↑/↓ Navigate · enter Confirm';
  assert.deepEqual([trustKeys(agy), trustKeys(agy.replace('> Yes', '  Yes').replace('  No', '> No')), trustKeys('> run the tests\nYes, I trust this folder?')],
    [['enter'], ['up', 'enter'], null]);
  v.launch = { stage: 'waiting', fields: { goalId: 'g', title: 'T', root: '/work/app' }, accounts: { executor: 'personal', reviewer: 'codex' }, at: Date.now(), openedAt: 0,
    worktree: { path: '/wt', branch: 'run/t-1', base: '/work/app' }, tabs: { executor: 't-1 · build', reviewer: 't-1 · review' } };
  fake.agents = [{ address: 't2', tab_name: 't-1 · review', status: 'idle' }];
  fake.terminals = [{ address: 't1', cwd: '/wt' }, { address: 't2', cwd: '/wt' }];
  fake.panes = [{ pane: 'p1', terminal: 't1', tab: 'tab-build' }];
  fake.spaces = [{ id: 's', tabs: [{ id: 'tab-build', name: 't-1 · build' }] }];
  const calls = [];
  fake.exec = async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return args[0] === 'read' ? { stdout: claude } : null; };
  v.launchTick(cx); await flush(); v.launchTick(cx); await flush();
  assert.match(text(find(v.render(), 'workflow-launch-card')), /Writer \S+ · asks whether to trust the run's worktree/);
  assert.ok(find(v.render(), 'workflow-launch-open'), "its tab is a click away");
  assert.equal(calls.some((line) => line.startsWith('hc keys')), false, 'nothing is trusted on its own');
  click(find(v.render(), 'workflow-launch-trust'), cx); await flush();
  assert.deepEqual(calls.filter((line) => line.startsWith('hc keys')), ['hc keys t1 down enter']);
  assert.equal(find(v.render(), 'workflow-launch-trust'), null);
  v.close();
});

test('a run reviewer starts without the person\'s hooks, and every run agent writes its status and report without asking', async () => {
  const { runAgentArgs } = await import('../workflow.js');
  const settingsOf = (args) => JSON.parse(args[args.indexOf('--settings') + 1]);
  const reviewer = settingsOf(runAgentArgs('personal', 'reviewer', '/h', '/wt')), executor = settingsOf(runAgentArgs('personal', 'executor', '/h'));
  assert.equal(reviewer.disableAllHooks, true);
  assert.equal(executor.disableAllHooks, undefined, 'the writer keeps them');
  assert.deepEqual(executor.permissions.allow, ['Edit(//h/relevo-workflow/reports/*.json)']);
  assert.deepEqual(reviewer.permissions.allow, ['Edit(//h/relevo-workflow/reports/*.json)']);
  // Codex's hooks belong to its shared background server: switching them off would ask to restart it for every session.
  const codexReviewer = runAgentArgs('codex', 'reviewer', '/h', '/wt');
  assert.equal(codexReviewer.includes('--disable'), false);
  assert.equal(codexReviewer[codexReviewer.indexOf('--ask-for-approval') + 1], 'never', 'a Codex reviewer never stops to ask');
  assert.equal(runAgentArgs('codex', 'executor', '/h')[runAgentArgs('codex', 'executor', '/h').indexOf('--ask-for-approval') + 1], 'on-request');
});

test('the tests a repository declares are read from its files', async () => {
  const { detectChecks, checksLabel } = await import('../lib/run-checks.js');
  const pkg = (test) => JSON.stringify({ scripts: { test } });
  assert.deepEqual([
    detectChecks({ 'package.json': pkg('node --test') }),
    detectChecks({ 'package.json': pkg('vitest run'), 'pnpm-lock.yaml': '' }),
    detectChecks({ 'package.json': pkg('echo "Error: no test specified" && exit 1'), 'go.mod': '' }),
    detectChecks({ 'Cargo.toml': '' }),
    detectChecks({ 'pyproject.toml': '[tool.pytest.ini_options]\n' }),
    detectChecks({ Makefile: 'build:\n\tgo build\ntest:\n\tgo test\n' }),
    detectChecks({ 'pyproject.toml': '[project]\n', 'package.json': '{' }),
  ], [[['npm', 'test']], [['pnpm', 'test']], [['go', 'test', './...']], [['cargo', 'test']], [['pytest']], [['make', 'test']], null]);
  assert.deepEqual([checksLabel([]), checksLabel([['go', 'test', './...']]), checksLabel([['a'], ['b']])], ['no tests', 'go test ./...', '2 checks']);
});

test('a new task starts with the tests its repository declares, and a pick of the person is kept', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  const root = '/work/app';
  fake.exec = async (cmd, args, opts) => (cmd === 'sh' && opts?.cwd === root ? { code: 0, stdout: 'package.json\nyarn.lock\n' } : null);
  fake.files[`${root}/package.json`] = JSON.stringify({ scripts: { test: 'jest' } });
  v.explicitNew = true; v.form.root.set_value(root); v.form.criteria.set_value('Do it');
  v.launchTick(cx); await flush();
  assert.deepEqual(v.checksNow(), [['yarn', 'test']]);
  assert.match(text(find(v.render(), 'workflow-task-setup')), /app · own worktree · .* · yarn test/);
  click(find(v.render(), 'workflow-task-advanced'), cx);
  click(find(v.render(), 'workflow-check-preset-none'), cx);
  v.checksFor = null; v.launchTick(cx); await flush();
  assert.deepEqual(v.checksNow(), [], 'what the person picked stays');
  v.close();
});

test('a run account out of quota is not kept from last time, and a run worktree opens on its own repository', async () => {
  const { v } = await setup();
  fake.stored['relevo.runs.accounts'] = { executor: 'work', reviewer: 'codex' };
  v.quotas = { work: { h5: { pct: 100 }, d7: null } };
  assert.notEqual(v.runAccounts().executor, 'work');
  v.quotas = {};
  assert.deepEqual(v.runAccounts(), { executor: 'work', reviewer: 'codex' });
  v.close();
  const { repoOf } = await import('../workflow-runs.js');
  fake.exec = async (cmd, args) => (cmd === 'git' && args.includes('--git-common-dir') ? { code: 0, stdout: '/work/app/.git\n' } : null);
  assert.equal(await repoOf('/home/test/.herdr/worktrees/app/fix-search-0a1b2c'), '/work/app');
  assert.equal(await repoOf('/work/other'), '/work/other');
});

test('a run asked to fix a pull request starts on a copy of its branch and its task remembers where to push', async () => {
  const { v, cx } = await setup();
  const fixPR = { url: 'https://github.com/me/app/pull/7', number: 7, headRef: 'fix/search', root: '/work/app', prompt: 'Fix pull request #7' };
  v.applyRequest({ fixPR, at: Date.now() + 5 }, cx);
  assert.deepEqual([v.form.root.value(), v.form.criteria.value(), fake.stored['relevo.runs.mode']], ['/work/app', 'Fix pull request #7', 'worktree']);
  v.form.title.set_value('Fix #7');
  assert.match(text(find(v.render(), 'workflow-task-setup')), /app · fixes #7 · /);
  const payloads = [];
  fake.exec = async (cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? '')) return null;
    const p = JSON.parse(args.at(-1)); payloads.push(p);
    return { code: 0, stdout: JSON.stringify(p.action === 'prepare-worktree' ? { result: { path: '/wt/fix-7-abc123', branch: 'run/fix-7-abc123', base: '/work/app', baseCommit: 'c'.repeat(40), baseBranch: 'fix/search', prHead: 'fix/search' } } : { result: { taskId: 't' } }) };
  };
  v.launchWorktreeRun({ goalId: 'g', title: 'Fix #7', root: '/work/app', criteria: 'Fix pull request #7', checks: [], dependsOn: [], maxRounds: 2, maxMinutes: 20 }, cx);
  await flush();
  assert.deepEqual(payloads[0].pr, { headRef: 'fix/search' });
  fake.agents = [{ address: 'w1', tab_name: v.launch.tabs.executor, status: 'idle' }, { address: 'r1', tab_name: v.launch.tabs.reviewer, status: 'idle' }];
  v.launch.stage = 'waiting'; v.launchTick(cx); await flush();
  const created = payloads.find((p) => p.action === 'create').task;
  assert.deepEqual([created.worktree.prHead, created.worktree.prUrl], ['fix/search', fixPR.url]);
  v.close();
});

test('a run on an adopted worktree starts there, a cancelled start leaves it, and a follow-up goes back to the repository', async () => {
  const { v, cx } = await setup();
  const adoptWorktree = { path: '/ext/x', branch: 'feat/x', base: '/work/app', baseBranch: 'main', baseCommit: 'c'.repeat(40), adopted: true };
  const ask = (at) => v.applyRequest({ adoptWorktree, at }, cx);
  ask(Date.now() + 5);
  assert.match(text(find(v.render(), 'workflow-task-setup')), /app · feat\/x \(adopted\) · /);
  const payloads = [];
  fake.exec = async (cmd, args) => {
    if (!/cli\.mjs$/.test(args?.[0] ?? '')) return null;
    const p = JSON.parse(args.at(-1)); payloads.push(p);
    return { code: 0, stdout: JSON.stringify({ result: p.action === 'adopt-worktree' ? adoptWorktree : { taskId: 't' } }) };
  };
  const fields = { goalId: 'g', title: 'Finish x', root: '/work/app', criteria: 'Finish it', checks: [], dependsOn: [], maxRounds: 2, maxMinutes: 20 };
  v.launchWorktreeRun(fields, cx); await flush();
  assert.deepEqual(payloads[0], { action: 'adopt-worktree', path: '/ext/x', base: '/work/app' });
  const tab_name = v.launch.tabs.executor;
  v.cancelLaunch(cx); await flush();
  assert.equal(calls(/worktree remove|branch -D/).length, 0);

  // Started again from the same form, it is still that worktree, and the first start's writer is not taken for the new one.
  fake.agents = [{ address: 'old', tab_name, status: 'idle' }];
  v.launchWorktreeRun(fields, cx); await flush();
  assert.equal(payloads.at(-1).action, 'adopt-worktree');
  v.launchTick(cx); await flush();
  assert.ok(!payloads.some((p) => p.action === 'create'));
  fake.agents.push({ address: 'w1', tab_name, status: 'idle' });
  v.launchTick(cx); await flush();
  const { root, worktree, executor } = payloads.find((p) => p.action === 'create').task;
  assert.deepEqual([root, worktree.branch, worktree.adopted, executor.address], ['/ext/x', 'feat/x', true, 'w1']);

  ask(Date.now() + 15);
  v.followUpFrom({ worktree: { base: '/work/app' } });
  v.launchWorktreeRun(fields, cx); await flush();
  assert.equal(payloads.at(-1).action, 'prepare-worktree');
  v.close();
});

test("a worktree to adopt brings its own tests and the default limits, and comes back with the draft", async () => {
  const adoptWorktree = { path: '/ext/x', branch: 'feat/x', base: '/work/app' };
  const { v, cx } = await setup();
  // What the last setup of another repository left in the form.
  v.useChecks([['make', 'other']]); v.checksPicked = true; v.form.maxRounds.set_value('5'); v.form.maxMinutes.set_value('90');
  fake.exec = async (cmd, args, options) => (cmd === 'sh' && options?.cwd === '/ext/x' ? { code: 0, stdout: 'go.mod\n' } : null);
  v.applyRequest({ adoptWorktree, at: Date.now() + 5 }, cx);
  v.detectChecks(cx); await flush();
  assert.deepEqual([v.checksNow(), v.form.maxRounds.value(), v.form.maxMinutes.value()], [[['go', 'test', './...']], '2', '20']);
  v.close();

  const again = (await setup()).v;
  assert.equal(again.adoptedFor(), null);
  again.resumeDraft(cx);
  assert.deepEqual(again.adoptedFor(), { path: '/ext/x', base: '/work/app', branch: 'feat/x' });
  again.discardDraft(cx);
  assert.equal(again.adoptedTarget, null);
  again.close();
});

test('a new task shows saved setups and prerequisites only when there are some, and counts what is opened', async () => {
  const { RUN_USES, noteUse } = await import('../run-usage.js');
  const { v, cx } = await setup();
  v.explicitNew = true; v.taskSetupOpen = true; v.taskAdvancedOpen = true; v.form.root.set_value('/work/app');
  let tree = v.render();
  assert.equal(find(tree, 'workflow-saved-setups'), null, 'nothing saved for this repository');
  assert.doesNotMatch(text(tree), /Wait for earlier tasks/, 'no task to wait for yet');
  v.applyState({ tasks: [{ id: 'p', goalId: 'g', title: 'First', state: 'needs_you', attempts: [], checks: [], checksResult: [], evidence: [] }], events: [], preferences: [], engine: { enabled: true } });
  v.explicitNew = true; v.selected = null;
  assert.match(text(v.render()), /Wait for earlier tasks/);
  noteUse('plan'); noteUse('plan');
  assert.equal(fake.stored[RUN_USES].plan.n, 2);
  assert.ok(fake.stored[RUN_USES].plan.first <= fake.stored[RUN_USES].plan.last);
  v.close();
  void cx;
});

test('a follow-up of a worktree run starts from the repository and still pushes to its pull request', async () => {
  const { v } = await setup();
  v.prepareBlockedFollowUp({ id: 'f', title: 'Fix #7', root: '/home/test/.herdr/worktrees/app/fix-7-abc123', criteria: 'x'.repeat(15990), checks: [],
    worktree: { path: '/home/test/.herdr/worktrees/app/fix-7-abc123', branch: 'run/fix-7-abc123', base: '/work/app', prHead: 'feat/x', prUrl: 'https://github.com/me/app/pull/7' },
    attempts: [{ role: 'reviewer', report: { status: 'changes_requested', summary: 'Two left', findings: [] } }] }, null);
  assert.equal(v.form.root.value(), '/work/app', 'never a worktree inside the run worktree');
  assert.deepEqual(v.prTarget, { root: '/work/app', headRef: 'feat/x', url: 'https://github.com/me/app/pull/7', number: 7 });
  const { TEXT_MAX } = await import('../lib/run-report.js');
  assert.ok(v.form.criteria.value().length <= TEXT_MAX, 'fits what the coordinator keeps');
  v.close();
});

test('a start the coordinator refuses says why on the card and in a toast; Cancel start closes the tab it opened', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  v.launch = { stage: 'waiting', fields: { goalId: 'g', title: 'Follow up', root: '/work/app', criteria: 'c', checks: [] }, accounts: { executor: 'codex', reviewer: 'personal' },
    at: Date.now(), openedAt: Date.now(), worktree: { path: '/wt', branch: 'run/t-1', base: '/work/app' }, tabs: { executor: 'Writer · t' } };
  fake.agents = [{ address: 't1', tab_name: 'Writer · t', status: 'idle' }];
  fake.exec = async (cmd, args) => (cmd === 'git' ? { code: 0, stdout: '' } : { code: 1, stdout: JSON.stringify({ error: 'Choose a goal, title, repository and expected outcome' }) });
  v.launchTick(cx); await flush();
  assert.equal(v.launch.stage, 'failed');
  assert.match(text(find(v.render(), 'workflow-launch-card')), /^Did not start · Follow up Choose a goal, title, repository and expected outcome/);
  assert.equal(fake.notices.at(-1).level, 'error'); assert.match(fake.notices.at(-1).title, /“Follow up” did not start/);
  assert.ok(find(v.render(), 'workflow-launch-again'));
  fake.spaces = [{ id: 's', tabs: [{ id: 'tb1', name: 'Writer · t' }, { id: 'tb2', name: 'app' }] }];
  click(find(v.render(), 'workflow-launch-cancel'), cx); await flush();
  assert.deepEqual(fake.runs.filter(([name]) => name === 'tab.close').map(([, args]) => args.id), ['tb1']);
  assert.equal(v.launch, null);
  v.close();
});

test('Workflow blurs fields on cancel, Tools Esc, and close, and skips redundant RUN_MODE writes', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  v.tasks = [{ id: 't1', goalId: 'g', title: 'Task', state: 'needs_you', round: 1, maxRounds: 2, attempts: [], checks: [], checksResult: [], evidence: [] }];
  v.selected = 't1';
  v.decisionNoteFor = 't1';
  v.form.decision.focus();
  click(find(v.render(), 'workflow-decision-note-cancel'), cx);
  assert.equal(v.form.decision.focused(), false);
  assert.ok(v.form.decision.blurs >= 1);

  v.tab = 'Tools';
  v.form.toolSearch.focus();
  const root = v.render();
  root.handlers.on_key_down({ key: 'escape', modifiers: {} }, cx);
  assert.equal(v.form.toolSearch.focused(), false);

  // Clicking the already-selected RUN_MODE emits no redundant shared write.
  v.selected = null; v.explicitNew = true; v.tab = 'Overview'; v.taskSetupOpen = true;
  fake.sharedWrites = [];
  click(find(v.render(), 'workflow-mode-worktree'), cx);
  assert.deepEqual(fake.sharedWrites, []);
  click(find(v.render(), 'workflow-mode-sessions'), cx);
  assert.deepEqual(fake.sharedWrites, ['relevo.runs.mode']);

  v.form.criteria.focus();
  v.close();
  assert.equal(v.form.criteria.focused(), false);
  assert.ok(v.form.criteria.blurs >= 1);
});

test('a task whose reviewer failed to open appears under Needs me with failure step and blocked review chip', async () => {
  const { theme } = await import('./fake/herdr.mjs');
  const failed = {
    id: 'rev-fail', goalId: 'g', title: 'Review task', state: 'needs_review',
    reviewLater: { account: 'codex', label: 'Codex' }, reviewer: null,
    reviewerOpenError: 'Codex did not start in Reviewer · run-1',
    executor: { address: 'w1', label: 'Writer' },
    round: 1, maxRounds: 2, checks: [['npm', 'test']], checksResult: [{ argv: ['npm', 'test'], code: 0 }],
    attempts: [{ id: 'a1', role: 'executor', state: 'reported', report: { status: 'completed', summary: 'Implemented feature.' } }],
    messages: [], evidence: [],
  };
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [failed], events: [], preferences: [], engine: { enabled: true } });
  const { v } = await setup();
  const tree = v.render();
  assert.equal(v.filter, 'Needs me');
  assert.ok(find(tree, 'workflow-task-rev-fail'), 'listed under Needs me');
  assert.match(text(tree), /Reviewer did not open\. Try again from Runs\. Codex did not start in Reviewer · run-1/);
  assert.match(text(find(tree, 'workflow-task-rev-fail')), /Stuck$/);
  assert.match(text(find(tree, 'workflow-outcome-header')), /^Stuck/);
  const chip = find(tree, 'workflow-chip-review');
  assert.equal(text(chip), '✗ Reviewer did not open');
  assert.equal(chip.ink, theme().blocked);
  v.close();
});

test('WorkflowRuns picker shows blocked pill, omits 0% for windowless notice, and refuses launchWorktreeRun when an assigned account is blocked', async () => {
  fake.stored['relevo.runs.mode'] = 'worktree';
  const { v, cx } = await setup();
  v.selected = null; v.explicitNew = true; v.tab = 'Overview'; v.taskSetupOpen = true;
  v.form.root.set_value('/work/app');
  const blocked = { updated: Date.now() / 1000, h5: { pct: 20 }, blocked: { kind: 'workspace', reason: 'workspace out of credits' } };
  v.quotas = {
    personal: { updated: Date.now() / 1000, h5: null, d7: null, notice: 'usage limit reported' },
    work: { updated: Date.now() / 1000, h5: { pct: 25 } },
    codex: blocked,
  };
  const tree = v.render();
  assert.match(text(find(tree, 'workflow-executor-account-codex')), /blocked/);
  assert.doesNotMatch(text(find(tree, 'workflow-executor-account-codex')), /20%/);
  assert.doesNotMatch(text(find(tree, 'workflow-executor-account-personal')), /0%/);

  // When an assigned account is blocked, launchWorktreeRun refreshes quotas before creating/adopting a worktree (even when this.quotas is unloaded or stale).
  const blockedRate = { updated: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 20 }, blocked: blocked.blocked } };
  fake.stored['relevo.quota.api'] = { personal: blockedRate, work: blockedRate, codex: blockedRate };
  for (const staleQuotas of [null, { personal: { h5: { pct: 10 } }, work: { h5: { pct: 10 } }, codex: { h5: { pct: 10 } } }]) {
    v.quotas = staleQuotas;
    v.error = null;
    fake.execs.length = 0;
    v.launchWorktreeRun({ goalId: 'g', title: 'Blocked run', root: '/work/app', criteria: 'c', checks: [] }, cx);
    await flush();
    assert.match(v.error ?? '', /is blocked \(workspace out of credits\)/);
    assert.equal(v.launch ?? null, null);
    assert.deepEqual(calls(/prepare-worktree|adopt-worktree/), []);
  }
  for (const entry of Object.values(fake.stored['relevo.quota.api'])) entry.error = 'timed out';
  v.launchWorktreeRun({ goalId: 'g', title: 'Unreadable', root: '/work/app', criteria: 'c', checks: [] }, cx);
  await flush();
  assert.equal(calls(/prepare-worktree/).length, 1, 'a block that can\'t be read again only warns');
  v.close();
});

test('workflow detail renders skipped checks with their reason and allows retrying a blocked review', async () => {
  const reason = "checks not run: the Python environment belongs to the writer's folder";
  const task = {
    id: 'py-skip', goalId: 'g', title: 'Second opinion · api', state: 'blocked', revision: 'rev-1',
    root: '/tmp/snap', executor: { address: 'w1', label: 'Writer' }, reviewer: { address: 'r1', label: 'Reviewer' },
    round: 1, maxRounds: 2, checks: [['pytest']], checksResult: [{ argv: ['pytest'], code: 'skipped', stderr: reason }],
    attempts: [{ id: 'a1', role: 'reviewer', state: 'reported', report: { status: 'blocked', summary: 'Need clarification' } }],
    messages: [], evidence: [],
  };
  fake.files['/home/test/.config/herdr-app/relevo-workflow/state.json'] = JSON.stringify({ tasks: [task], events: [], preferences: [], engine: { enabled: true } });
  const { v, cx } = await setup();
  let tree = v.render();
  assert.ok(find(tree, 'workflow-action-retry-review'), 'Retry review stays available when checks are skipped');
  click(find(tree, 'workflow-tab-Changes'), cx);
  tree = v.render();
  assert.ok(text(tree).includes(`pytest · ${reason}`), 'Tests list shows skipped reason instead of didn\'t finish');
  assert.ok(!text(tree).includes("didn't finish (skipped)"));
  v.close();
});
