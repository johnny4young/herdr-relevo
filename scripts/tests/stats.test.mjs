import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main, stats } from '../relevo.mjs';
import { dayKey } from '../../mods/relevo/lib/usage.js';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-stats-'));

test('relevo stats reads usage report and workflow state, supporting --json and --days', () => {
  const root = mkTmp();
  const reportFile = path.join(root, 'report.json');
  const wfDir = path.join(root, 'relevo-workflow');
  fs.mkdirSync(wfDir, { recursive: true });
  const today = dayKey(new Date());
  fs.writeFileSync(reportFile, JSON.stringify({
    updated: Math.floor(Date.now() / 1000),
    rows: [
      { day: today, account: 'personal', surface: 'terminal', project: 'dotfiles', kind: 'main', model: 'm', input: 0, write: 2000, read: 18000, output: 500, msgs: 2, pause_write: 0, pauses: 0 },
    ],
    sessions: [],
  }));
  fs.writeFileSync(path.join(wfDir, 'state.json'), JSON.stringify({
    tasks: [{ id: 't1', goalId: 'g1', state: 'blocked', root: '/work/dotfiles', stoppedBy: 'limit', updatedAt: new Date().toISOString() }],
  }));

  const env = { HOME: root, RELEVO_USAGE_REPORT: reportFile };
  const textOut = [];
  assert.equal(main(['stats', '--root', root, '--days', '7'], { env, log: (s) => textOut.push(s) }), 0);
  assert.match(textOut.join('\n'), /90% hit/);
  assert.match(textOut.join('\n'), /plan-limit\s+1/);
  assert.match(textOut.join('\n'), /dotfiles\s+1 stuck/);

  const jsonOut = [];
  assert.equal(main(['stats', '--root', root, '--days', '7', '--json'], { env, log: (s) => jsonOut.push(s) }), 0);
  const parsed = JSON.parse(jsonOut.join('\n'));
  assert.equal(parsed.usage.total.cacheHit, 0.9);
  assert.equal(parsed.stuck.stuckCount, 1);

  fs.rmSync(root, { recursive: true, force: true });
});

test('relevo stats handles missing files cleanly and rejects bad --days', () => {
  const root = mkTmp();
  const env = { HOME: root, RELEVO_USAGE_REPORT: path.join(root, 'missing.json') };
  const out = [];
  assert.equal(main(['stats', '--root', root], { env, log: (s) => out.push(s) }), 0);
  assert.match(out.join('\n'), /\(no usage data in range\)/);
  assert.match(out.join('\n'), /\(no run tasks in range\)/);

  const err = [];
  assert.equal(main(['stats', '--root', root, '--days', '0'], { env, log: (s) => err.push(s) }), 2);
  assert.match(err.join('\n'), /--days must be an integer/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('relevo stats with an empty HOME reads the OS home, not the current folder', (t) => {
  const home = mkTmp(), file = path.join(home, '.local/state/relevo/usage/report.json');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ rows: [], sessions: [] }));
  t.mock.method(os, 'homedir', () => home);
  assert.ok(stats({ root: home, env: { HOME: '' } }).usage);
});
