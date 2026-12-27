import fs from 'node:fs';
import path from 'node:path';
import { taskById, uid } from './store.mjs';
import { MAX_TASKS } from './archive.mjs';
import { DEFAULT_MAX_MINUTES } from '../lib/run-report.js';
import { text, roomFor } from './validation.mjs';

export const MAX_PLANS = 200;

export function validateCreatePlanPayload(payload) {
  const planId = payload.planId;
  if (!text(planId, 100) || !text(payload.goalId, 100) || !Number.isSafeInteger(payload.goalVersion) || payload.goalVersion < 1 ||
      !Array.isArray(payload.stepIds) || payload.stepIds.length < 1 || payload.stepIds.length > 20 ||
      payload.stepIds.some((id) => !text(id, 100)) || new Set(payload.stepIds).size !== payload.stepIds.length) {
    throw Error('Choose a plan ID, goal version and 1–20 unique goal steps');
  }
  return planId;
}

export function selectGoalSteps(goalsDoc, { goalId, goalVersion, stepIds }) {
  const goal = goalsDoc.goals?.find((item) => item.id === goalId);
  if (!goal || goal.version !== goalVersion || (goal.state ?? 'active') !== 'active') throw Error('The goal changed or is not active. Reopen it before creating this plan.');
  if (!text(goal.criteria, 4000)) throw Error('The goal needs expected criteria before it can be planned');
  const steps = goal.steps ?? [];
  if (!Array.isArray(steps) || steps.length > 20) throw Error('The goal plan is invalid or exceeds 20 steps');
  const selected = new Set(stepIds);
  const ordered = steps.filter((step) => selected.has(step.id));
  if (ordered.length !== selected.size || ordered.some((step) => step.state === 'done')) throw Error('Choose existing goal steps that are not already done');
  return { goal, steps: ordered };
}

export function isSamePlanRequest(doc, plan, payload, { realpath = fs.realpathSync } = {}) {
  const tasks = plan.taskIds.map((id) => doc.tasks.find((task) => task.id === id));
  let root;
  try { root = realpath(payload.root); } catch { return false; }
  return plan.goalId === payload.goalId && plan.goalVersion === payload.goalVersion &&
    plan.stepIds.length === payload.stepIds.length && plan.stepIds.every((id) => payload.stepIds.includes(id)) && tasks.length === payload.stepIds.length &&
    tasks.every((task, index) => task?.planId === payload.planId && task.goalId === payload.goalId && task.goalStep?.id === plan.stepIds[index] &&
      task.root === root && task.executor?.address === payload.executor?.address && task.executor?.label === (payload.executor?.label || payload.executor?.address) &&
      task.reviewer?.address === payload.reviewer?.address && task.reviewer?.label === (payload.reviewer?.label || payload.reviewer?.address) &&
      JSON.stringify(task.checks) === JSON.stringify(payload.checks ?? []) && task.maxRounds === (payload.maxRounds ?? 2) &&
      task.maxMinutes === (payload.maxMinutes ?? DEFAULT_MAX_MINUTES));
}

export function assertStartablePlanSnapshot(plan, goal, tasks, { resumePaused = false } = {}) {
  if (!goal || goal.version !== plan.goalVersion || (goal.state ?? 'active') !== 'active') throw Error('The goal changed or is not active. Reopen it before starting this plan.');
  const selected = new Set(plan.stepIds), currentSteps = (goal.steps ?? []).filter((step) => selected.has(step.id));
  if (currentSteps.length !== selected.size || currentSteps.some((step, index) => step.id !== plan.stepIds[index] || step.state === 'done' ||
      step.id !== tasks[index]?.goalStep?.id || step.title !== tasks[index]?.goalStep?.title || goal.criteria !== tasks[index]?.goalStep?.criteria)) {
    throw Error('The plan no longer matches the goal steps');
  }
  if (tasks.some((task) => task?.paused) && resumePaused !== true) throw Error('One or more planned tasks are paused. Set resumePaused to true to explicitly resume this draft plan.');
}

export async function createPlan(payload, { home, readState, update, clock, validateTask, makeRoom, originSlug, fp, getActor, log }) {
  const planId = validateCreatePlanPayload(payload);
  const existing = (doc) => (doc.plans ?? []).find((plan) => plan.id === planId);
  const before = readState(home), prior = existing(before);
  if (prior) {
    if (!isSamePlanRequest(before, prior, payload)) throw Error('Plan ID is already in use for a different plan');
    return { doc: before, result: { planId, taskIds: prior.taskIds, existing: true } };
  }

  const readGoal = () => selectGoalSteps(JSON.parse(fs.readFileSync(path.join(home, 'relevo-goals.json'), 'utf8')), payload);
  const { goal, steps } = readGoal();
  await makeRoom(steps.length, 1);
  if (readState(home).tasks.length + steps.length > MAX_TASKS) throw Error('Workflow task limit reached; archive tasks before creating this plan');
  const requestedOrder = steps.map((step) => step.id);
  const ids = steps.map(() => uid());
  const repoSlug = await originSlug(payload.root);
  const planTasks = [];
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index], id = ids[index];
    const taskInput = { goalId: payload.goalId, title: step.title,
      criteria: `${goal.criteria.trim()}\n\nStep expected outcome: ${step.title.trim()}`, root: payload.root,
      executor: payload.executor, reviewer: payload.reviewer, checks: payload.checks ?? [],
      dependsOn: index ? [ids[index - 1]] : [], maxRounds: payload.maxRounds, maxMinutes: payload.maxMinutes };
    const task = validateTask(taskInput, { ...before, tasks: [...before.tasks, ...planTasks] }, index ? [ids[index - 1]] : []);
    task.id = id; task.planId = planId; if (repoSlug) task.repoSlug = repoSlug;
    task.goalStep = { id: step.id, title: step.title, criteria: goal.criteria };
    planTasks.push(task);
  }
  await fp(planTasks[0]);
  await getActor(planTasks[0].executor, planTasks[0].root); await getActor(planTasks[0].reviewer, planTasks[0].root);
  return update((doc) => {
    const raced = existing(doc);
    if (raced) {
      if (!isSamePlanRequest(doc, raced, payload)) throw Error('Plan ID is already in use for a different plan');
      return { planId, taskIds: raced.taskIds, existing: true };
    }
    const current = readGoal();
    if (current.goal.version !== goal.version || JSON.stringify(current.goal) !== JSON.stringify(goal)) throw Error('The goal changed while this plan was being created');
    if (doc.tasks.length + planTasks.length > MAX_TASKS) throw Error('Workflow task limit reached; archive tasks before creating this plan');
    for (const step of steps) if (doc.tasks.some((task) => task.goalId === payload.goalId && task.goalStep?.id === step.id && task.state !== 'cancelled')) {
      throw Error(`Goal step already has a noncancelled task: ${step.title}`);
    }
    if ((doc.plans ?? []).length >= MAX_PLANS) throw Error('Workflow plan limit reached; archive plans before continuing');
    // Revalidate against the committed document and current goal before adding any task.
    let previous = null;
    for (const task of planTasks) {
      validateTask({ ...task, dependsOn: previous ? [previous] : [] }, { ...doc, tasks: [...doc.tasks, ...planTasks.filter((candidate) => candidate.id !== task.id)] }, previous ? [previous] : []);
      previous = task.id;
    }
    doc.plans ??= [];
    roomFor(doc, planTasks.length);
    doc.tasks.push(...planTasks);
    doc.plans.push({ id: planId, goalId: payload.goalId, goalVersion: payload.goalVersion, taskIds: ids,
      stepIds: requestedOrder, state: 'planned', createdAt: new Date(clock()).toISOString() });
    for (const task of planTasks) log(doc, task, 'Plan task created', `Goal step: ${task.goalStep.title}`, 'Human');
    return { planId, taskIds: ids, existing: false };
  });
}

export function startPlan(payload, { home, readState, update, log }) {
  const planId = payload.planId;
  if (!text(planId, 100)) throw Error('Choose a plan ID');
  const doc = readState(home), plan = (doc.plans ?? []).find((item) => item.id === planId);
  if (!plan) throw Error('Plan is no longer available');
  if (plan.state === 'started') return { doc, result: { planId, taskIds: plan.taskIds, existing: true } };
  if (plan.state !== 'planned') throw Error('Only a planned workflow can be started');
  const goal = JSON.parse(fs.readFileSync(path.join(home, 'relevo-goals.json'), 'utf8')).goals?.find((item) => item.id === plan.goalId);
  const snapshotTasks = plan.taskIds.map((id) => doc.tasks.find((task) => task.id === id));
  assertStartablePlanSnapshot(plan, goal, snapshotTasks, { resumePaused: payload.resumePaused });
  return update((next) => {
    const current = (next.plans ?? []).find((item) => item.id === planId);
    if (!current) throw Error('Plan is no longer available');
    if (current.state === 'started') return { planId, taskIds: current.taskIds, existing: true };
    if (current.state !== 'planned') throw Error('Only a planned workflow can be started');
    const reread = JSON.parse(fs.readFileSync(path.join(home, 'relevo-goals.json'), 'utf8')).goals?.find((item) => item.id === current.goalId);
    if (!reread || reread.version !== current.goalVersion || JSON.stringify(reread) !== JSON.stringify(goal) || (reread.state ?? 'active') !== 'active') throw Error('The goal changed while this plan was starting');
    const tasks = current.taskIds.map((id) => taskById(next, id));
    if (tasks.some((task, index) => task.planId !== planId || task.state !== 'planned' || (task.paused && payload.resumePaused !== true) || task.goalStep?.id !== current.stepIds[index] ||
        task.goalStep?.title !== (reread.steps ?? []).find((step) => step.id === task.goalStep?.id)?.title || task.goalStep?.criteria !== reread.criteria)) throw Error('Plan tasks changed or are paused; inspect them before starting');
    for (const task of tasks) {
      task.state = 'ready';
      if (payload.resumePaused === true) task.paused = false;
      log(next, task, 'Task started', payload.resumePaused === true ? 'Paused draft explicitly resumed; ready work runs when dependencies and agents are available' : 'Ready work runs when dependencies and agents are available', 'Human');
    }
    current.state = 'started'; next.engine.enabled = true;
    return { planId, taskIds: current.taskIds, existing: false };
  });
}

export function cancelPlan(payload, { home, readState, update, log }) {
  if (!text(payload.planId, 100)) throw Error('Choose a plan ID');
  const before = readState(home), plan = (before.plans ?? []).find((item) => item.id === payload.planId);
  if (!plan) throw Error('Plan is no longer available');
  if (plan.state === 'cancelled') return { doc: before, result: { planId: plan.id, taskIds: plan.taskIds, existing: true } };
  if (plan.state !== 'planned') throw Error('An active plan cannot be cancelled as a draft; cancel or finish its tasks individually.');
  return update((doc) => {
    const current = (doc.plans ?? []).find((item) => item.id === payload.planId);
    if (!current) throw Error('Plan is no longer available');
    if (current.state === 'cancelled') return { planId: current.id, taskIds: current.taskIds, existing: true };
    if (current.state !== 'planned') throw Error('An active plan cannot be cancelled as a draft; cancel or finish its tasks individually.');
    const tasks = current.taskIds.map((id) => taskById(doc, id));
    if (tasks.some((task) => task.planId !== current.id || !['planned', 'cancelled'].includes(task.state))) throw Error('Plan tasks changed; inspect them before cancelling this draft.');
    for (const task of tasks) if (task.state === 'planned') {
      task.state = 'cancelled'; task.paused = true; log(doc, task, 'Task cancelled', 'Draft plan cancelled before start', 'Human');
    }
    current.state = 'cancelled';
    return { planId: current.id, taskIds: current.taskIds, existing: false };
  });
}
