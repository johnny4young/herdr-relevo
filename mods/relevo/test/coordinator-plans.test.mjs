import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_MINUTES } from '../lib/run-report.js';
import {
  MAX_PLANS,
  assertStartablePlanSnapshot,
  isSamePlanRequest,
  selectGoalSteps,
  validateCreatePlanPayload,
} from '../runtime/coordinator-plans.mjs';

test('validateCreatePlanPayload accepts 1-20 unique step IDs and rejects invalid payloads', () => {
  assert.equal(MAX_PLANS, 200);
  assert.equal(
    validateCreatePlanPayload({ planId: 'p1', goalId: 'g1', goalVersion: 1, stepIds: ['s1', 's2'] }),
    'p1',
  );
  assert.throws(
    () => validateCreatePlanPayload({ planId: '', goalId: 'g1', goalVersion: 1, stepIds: ['s1'] }),
    /Choose a plan ID, goal version and 1–20 unique goal steps/,
  );
  assert.throws(
    () => validateCreatePlanPayload({ planId: 'p1', goalId: 'g1', goalVersion: 0, stepIds: ['s1'] }),
    /Choose a plan ID, goal version and 1–20 unique goal steps/,
  );
  assert.throws(
    () => validateCreatePlanPayload({ planId: 'p1', goalId: 'g1', goalVersion: 1, stepIds: [] }),
    /Choose a plan ID, goal version and 1–20 unique goal steps/,
  );
  assert.throws(
    () => validateCreatePlanPayload({ planId: 'p1', goalId: 'g1', goalVersion: 1, stepIds: ['s1', 's1'] }),
    /Choose a plan ID, goal version and 1–20 unique goal steps/,
  );
  assert.throws(
    () => validateCreatePlanPayload({
      planId: 'p1', goalId: 'g1', goalVersion: 1,
      stepIds: Array.from({ length: 21 }, (_, i) => `s${i}`),
    }),
    /Choose a plan ID, goal version and 1–20 unique goal steps/,
  );
});

test('selectGoalSteps preserves goal step order and rejects inactive, stale, criteria-less or done steps', () => {
  const goalsDoc = {
    goals: [{
      id: 'g1',
      version: 3,
      state: 'active',
      criteria: 'Ship cleanly',
      steps: [
        { id: 's1', title: 'First', state: 'todo' },
        { id: 's2', title: 'Second', state: 'working' },
        { id: 's3', title: 'Done', state: 'done' },
      ],
    }],
  };

  const selected = selectGoalSteps(goalsDoc, { goalId: 'g1', goalVersion: 3, stepIds: ['s2', 's1'] });
  assert.deepEqual(selected.steps.map((s) => s.id), ['s1', 's2']);

  assert.throws(
    () => selectGoalSteps(goalsDoc, { goalId: 'g1', goalVersion: 2, stepIds: ['s1'] }),
    /The goal changed or is not active/,
  );
  assert.throws(
    () => selectGoalSteps({ goals: [{ ...goalsDoc.goals[0], state: 'completed' }] }, { goalId: 'g1', goalVersion: 3, stepIds: ['s1'] }),
    /The goal changed or is not active/,
  );
  assert.throws(
    () => selectGoalSteps({ goals: [{ ...goalsDoc.goals[0], criteria: '   ' }] }, { goalId: 'g1', goalVersion: 3, stepIds: ['s1'] }),
    /The goal needs expected criteria/,
  );
  assert.throws(
    () => selectGoalSteps(goalsDoc, { goalId: 'g1', goalVersion: 3, stepIds: ['s3'] }),
    /Choose existing goal steps that are not already done/,
  );
});

test('isSamePlanRequest handles reordered stepIds, realpath canonicalization, defaults, mismatches and missing roots', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-plans-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realRoot = path.join(base, 'repo');
  const linkRoot = path.join(base, 'repo-link');
  fs.mkdirSync(realRoot);
  fs.symlinkSync(realRoot, linkRoot);

  const plan = { id: 'p1', goalId: 'g1', goalVersion: 2, stepIds: ['s1', 's2'], taskIds: ['t1', 't2'] };
  const doc = {
    tasks: [
      {
        id: 't1', planId: 'p1', goalId: 'g1', goalStep: { id: 's1' }, root: realRoot,
        executor: { address: 'exec-1', label: 'exec-1' },
        reviewer: { address: 'rev-1', label: 'Rev' },
        checks: [], maxRounds: 2, maxMinutes: DEFAULT_MAX_MINUTES,
      },
      {
        id: 't2', planId: 'p1', goalId: 'g1', goalStep: { id: 's2' }, root: realRoot,
        executor: { address: 'exec-1', label: 'exec-1' },
        reviewer: { address: 'rev-1', label: 'Rev' },
        checks: [], maxRounds: 2, maxMinutes: DEFAULT_MAX_MINUTES,
      },
    ],
  };

  const samePayload = {
    planId: 'p1', goalId: 'g1', goalVersion: 2, stepIds: ['s2', 's1'],
    root: linkRoot,
    executor: { address: 'exec-1' },
    reviewer: { address: 'rev-1', label: 'Rev' },
  };
  assert.equal(isSamePlanRequest(doc, plan, samePayload), true);
  assert.equal(isSamePlanRequest(doc, plan, { ...samePayload, maxRounds: 3 }), false);
  assert.equal(isSamePlanRequest(doc, plan, { ...samePayload, checks: [['npm', 'test']] }), false);
  assert.equal(isSamePlanRequest(doc, plan, { ...samePayload, root: path.join(base, 'missing') }), false);
  assert.equal(isSamePlanRequest(doc, plan, { ...samePayload, root: undefined }), false);
  assert.equal(
    isSamePlanRequest(doc, plan, samePayload, { realpath: () => { throw Error('ENOENT'); } }),
    false,
  );
});

test('assertStartablePlanSnapshot detects goal drift, step drift and paused tasks', () => {
  const plan = { id: 'p1', goalId: 'g1', goalVersion: 2, stepIds: ['s1', 's2'], taskIds: ['t1', 't2'] };
  const goal = {
    id: 'g1', version: 2, state: 'active', criteria: 'Ship cleanly',
    steps: [
      { id: 's1', title: 'Step 1', state: 'todo' },
      { id: 's2', title: 'Step 2', state: 'todo' },
    ],
  };
  const tasks = [
    { id: 't1', paused: false, goalStep: { id: 's1', title: 'Step 1', criteria: 'Ship cleanly' } },
    { id: 't2', paused: false, goalStep: { id: 's2', title: 'Step 2', criteria: 'Ship cleanly' } },
  ];

  assert.doesNotThrow(() => assertStartablePlanSnapshot(plan, goal, tasks, { resumePaused: false }));

  assert.throws(
    () => assertStartablePlanSnapshot(plan, { ...goal, version: 3 }, tasks, { resumePaused: false }),
    /The goal changed or is not active/,
  );
  assert.throws(
    () => assertStartablePlanSnapshot(
      plan,
      { ...goal, steps: [{ id: 's1', title: 'Renamed', state: 'todo' }, goal.steps[1]] },
      tasks,
      { resumePaused: false },
    ),
    /The plan no longer matches the goal steps/,
  );
  assert.throws(
    () => assertStartablePlanSnapshot(plan, { ...goal, criteria: 'Changed' }, tasks, { resumePaused: false }),
    /The plan no longer matches the goal steps/,
  );

  const pausedTasks = [tasks[0], { ...tasks[1], paused: true }];
  assert.throws(
    () => assertStartablePlanSnapshot(plan, goal, pausedTasks, { resumePaused: false }),
    /One or more planned tasks are paused/,
  );
  assert.doesNotThrow(() => assertStartablePlanSnapshot(plan, goal, pausedTasks, { resumePaused: true }));
});
