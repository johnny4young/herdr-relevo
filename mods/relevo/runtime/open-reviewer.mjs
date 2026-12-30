// A run's late reviewer, opened from start to end in one process: a panel that closes meanwhile leaves neither a second
// reviewer nor a terminal nobody looks at. The task keeps who is opening it (`reviewerOpening`) and how it ended.
import { sameProcessOwner, selfProcessIdentity } from './process.mjs';
import { readState, taskById, transaction } from './store.mjs';
import { withLimit } from './host.mjs';
import { reviewerOpening } from '../lib/engine.js';
import { accountOf, guardBinOf, launchArgv, newSessionId, providerFor, runArgsFor, runTab } from '../lib/launch.js';
import { OPENING_LABEL, labelledArgv, leftoverCloses, reviewerLabels, waitForAgent } from '../lib/agent-wait.js';
import { PROVIDERS } from '../lib/providers.js';
import { reviewerChecks } from '../lib/reviewer-sandbox.js';

// Its checks, its tab and the three minutes an agent gets to start. The panel's own exec limit is above it.
export const OPENING_LIMIT_MS = 330000;
const REFUSED = Symbol('refused');
const branchOf = (task) => task.worktree?.branch ?? task.root.split('/').pop();

// `command` runs one coordinator command, as runtime/cli.mjs does, and gives its { code, output }.
export async function openReviewer({ home, taskId, opening, command, host, limitMs = OPENING_LIMIT_MS, self = selfProcessIdentity, ownerAlive = sameProcessOwner, pid = process.pid }) {
  const mark = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let refused = null, left = null;
  // Whether it was saved.
  const own = (change) => {
    try {
      transaction(home, (doc) => {
        const task = doc.tasks.find((x) => x.id === taskId);
        if (task?.reviewerOpening?.mark !== mark) throw REFUSED;
        change(task);
      });
      return true;
    } catch { return false; }
  };
  // One process opens it, however many panels ask. A record whose process is gone is taken over.
  let task;
  try {
    ({ result: task } = transaction(home, (doc) => {
      const found = taskById(doc, taskId), held = found.reviewerOpening;
      if (held && ownerAlive(held)) refused = 'busy';
      else if (found.state !== 'needs_review' || !found.reviewLater || found.reviewer || found.reviewerOpenError || opening !== reviewerOpening(found)) refused = 'stale';
      if (refused) throw REFUSED;
      left = held?.mark ?? null;
      const { started } = self() ?? {};
      found.reviewerOpening = { mark, opening, pid, ...(started ? { started } : {}), at: Date.now(), ask: null };
      return found;
    }));
  } catch (error) { if (error === REFUSED) return { status: refused }; throw error; }

  // The saved state is read first: a terminal it names stays, and so does any when it can't be read.
  const closeOpened = async (which) => {
    try {
      const tasks = readState(home).tasks, current = tasks.find((x) => x.id === taskId) ?? task;
      for (const { address } of await host.labelled(`${OPENING_LABEL}=${which}`)) {
        const terminal = await host.record(address);
        if (terminal?.status !== 'working' && leftoverCloses(terminal, current, tasks)) await host.closePane(address);
      }
    } catch { /* it stays open */ }
  };

  const key = task.reviewLater.account, label = task.reviewLater.label || accountOf(key).label, tab = runTab('reviewer', branchOf(task));
  const open = async (over) => {
    const { reviewerRoot, checkReviewerSandbox } = reviewerChecks({ ...host, exec: host.probe });
    const root = await reviewerRoot(key, task.root);
    const sessionId = providerFor(key) === PROVIDERS.claude ? newSessionId() : null;
    const args = runArgsFor(key, 'reviewer', { home, userHome: host.home(), root, sessionId });
    await checkReviewerSandbox(key, args, root);
    if (over()) return null;
    const address = await host.openTab({ name: task.root.split('/').pop(), folder: task.root, tab,
      argv: labelledArgv(reviewerLabels(key, { sessionId, mark }), launchArgv(key, null, args, { guardBin: guardBinOf(home) })) });
    let asked = null;
    const agent = await waitForAgent({ ...host, sleep: async (ms) => { await host.sleep(ms); if (over()) await new Promise(() => {}); } }, {
      folder: task.root, tab, label, address, reviewer: { key, args, root },
      ask: (trust) => {
        const next = trust?.address ?? null;
        // Not saved, it is tried again at the next look. The checkout goes with it: the trust click checks that.
        if (next !== asked && own((t) => { Object.assign(t.reviewerOpening, { ask: next, root }); })) asked = next;
      },
    });
    if (!agent) throw Error(`${label} did not start in ${tab}: its terminal was closed`);
    return agent.address;
  };

  try {
    if (left) await closeOpened(left);
    const address = await withLimit(limitMs, `${label} did not open in ${Math.round(limitMs / 60000)} minutes`, open);
    const named = await command({ action: 'assign-reviewer', taskId, reviewer: { address, label } });
    // Saved, but its coordinator did not start: the reviewer has its task, so nothing is undone.
    if (named.code !== 0 && !named.output.saved) throw Error(named.output.error);
    return { status: 'opened', ...(named.code !== 0 ? { error: named.output.error } : {}) };
  } catch (error) {
    const reason = String(error?.message ?? error);
    const saved = await command({ action: 'reviewer-open-failed', taskId, opening, mark, error: reason });
    if (saved.code === 0 && !saved.output.result?.stale) return { status: 'failed', error: reason };
    await closeOpened(mark);
    return saved.code === 0 ? { status: 'stale' } : { status: 'unsaved', error: reason };
  } finally {
    if (readableOpening(home, taskId) === mark) own((t) => { delete t.reviewerOpening; });
  }
}

function readableOpening(home, taskId) {
  try { return readState(home).tasks.find((x) => x.id === taskId)?.reviewerOpening?.mark ?? null; } catch { return null; }
}
