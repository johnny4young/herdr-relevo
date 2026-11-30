// What a run's agent reports beyond its status and summary: details, a reviewer's findings by level, what it
// could not prove or run, and how the work is going while it lasts. Agents write it, so every field is cleaned.
export const LEVELS = ['blocker', 'major', 'minor'];
// An attempt's time limit when its task names none.
// What a run's prompt or a request to its writer may hold; the agent gets it whole.
export const TEXT_MAX = 16000;
export const DEFAULT_MAX_MINUTES = 20;
const LINE = 400, ITEMS = 30, STATUS_LINE = 60;

const line = (value, max = LINE) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const list = (value) => (Array.isArray(value) ? value.map((item) => line(item)).filter(Boolean).slice(0, ITEMS) : []);
const atOrAbove = (level, bar) => LEVELS.indexOf(level) <= LEVELS.indexOf(LEVELS.includes(bar) ? bar : 'major');

export function cleanReport(report) {
  const findings = (Array.isArray(report?.findings) ? report.findings : []).map((f) => ({
    level: LEVELS.includes(f?.level) ? f.level : 'major', where: line(f?.where, 200), issue: line(f?.issue), fix: line(f?.fix), ...(line(f?.proof, 800) ? { proof: line(f?.proof, 800) } : {}),
  })).filter((f) => f.issue).slice(0, ITEMS);
  const subject = line(report?.commit?.subject, 100), body = typeof report?.commit?.body === 'string' ? report.commit.body.trim().slice(0, 2000) : '';
  const decidedOnMyOwn = list(report?.decidedOnMyOwn);
  return {
    details: list(report?.details), findings, notProven: list(report?.notProven), notRun: list(report?.notRun),
    ...(decidedOnMyOwn.length ? { decidedOnMyOwn } : {}),
    ...(subject ? { commit: { subject, body } } : {}),
  };
}

const DOC_EXT = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
// True when a diff touches at least one file and every touched file is documentation/prose.
export function isDocsOnlyChange(files) {
  return Array.isArray(files) && files.length > 0 && files.every((f) => DOC_EXT.test(typeof f === 'string' ? f : f?.path ?? ''));
}

export const CONVENTIONAL = /^(feat|fix|docs|refactor|perf|test|build|ci|chore|style|revert)(\([\w./-]+\))?!?: \S/;

// The commit an accepted run lands as. The writer's own message when it gave one; else a subject from its summary,
// typed when the repository writes conventional commits, and its details as the body. Never the run's prompt.
export function commitMessage(task, conventional) {
  const report = [...(task.attempts ?? [])].reverse().find((a) => a.role === 'executor' && a.report)?.report;
  const typed = (s) => (conventional && !CONVENTIONAL.test(s) ? `${task.worktree?.prHead ? 'fix' : 'feat'}: ${s.charAt(0).toLowerCase()}${s.slice(1)}` : s);
  const cut = (s) => (s.length > 72 ? `${s.slice(0, 71).replace(/\s+\S*$/, '')}…` : s).replace(/[.\s]+$/, '');
  if (report?.commit?.subject) return { subject: cut(typed(report.commit.subject)), body: report.commit.body ?? '' };
  const summary = line(report?.summary, 200) || task.title;
  return { subject: cut(typed(summary)), body: (report?.details ?? []).map((d) => `- ${d}`).join('\n').slice(0, 2000) };
}

// A reviewer that lists findings is held to them: changes are requested only for one at or above the bar.
export function reviewStatus(status, findings, bar) {
  if (status === 'blocked' || !findings.length) return status;
  return findings.some((f) => atOrAbove(f.level, bar)) ? 'changes_requested' : 'completed';
}

export const findingLine = (f) => `[${f.level}] ${f.where ? `${f.where}: ` : ''}${f.issue}${f.fix ? ` Fix: ${f.fix}` : ''}`;

// What goes back to the implementer: the findings it must fix, then the rest as optional.
export function feedbackOf(report, bar) {
  const must = report.findings.filter((f) => atOrAbove(f.level, bar)), rest = report.findings.filter((f) => !must.includes(f));
  return [report.summary,
    must.length ? `Must fix:\n${must.map((f) => `- ${findingLine(f)}`).join('\n')}` : '',
    rest.length ? `Optional, below the bar:\n${rest.map((f) => `- ${findingLine(f)}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
}

// done: percent of the whole task; left: minutes the agent estimates.
export function cleanProgress(raw) {
  const text = line(raw?.line, STATUS_LINE);
  if (!text) return null;
  const within = (value, max) => (Number.isFinite(value) && value >= 0 ? Math.min(max, Math.round(value)) : null);
  return { line: text, done: within(raw.done, 100), left: within(raw.left, 1440) };
}

export function progressLine(progress) {
  if (!progress?.line) return '';
  const left = progress.left == null ? '' : progress.left >= 60 ? `~${Math.floor(progress.left / 60)}h ${progress.left % 60}m left` : `~${progress.left}m left`;
  return [progress.line, progress.done == null ? '' : `${progress.done}%`, left].filter(Boolean).join(' · ');
}

// What a report says beyond its summary, one line each: findings by level, then what was decided or not verified.
export const reportNotes = (report) => [
  ...(report?.findings ?? []).map(findingLine),
  ...(report?.decidedOnMyOwn ?? []).map((item) => `Decided: ${item}`),
  ...(report?.notRun ?? []).map((item) => `Not run: ${item}`),
  ...(report?.notProven ?? []).map((item) => `Not proven: ${item}`),
];
