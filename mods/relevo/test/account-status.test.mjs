import './fake/register.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fake, resetFake, theme } from './fake/herdr.mjs';
import { fakeCx, find, click, text } from './fake/ui.mjs';
const { AccountStatus, openAccountStatus } = await import('../account-status.js');
const { AccountMenu } = await import('../account-menu.js');
const { accountNote, quotaFreshness, quotaRingDots, quotaStatusText, tightestWindow } = await import('../lib/account-status.js');
const { ACCOUNTS, CODEX, ROUTING_PAUSED, isRoutingPaused } = await import('../accounts.js');
const { resetClock } = await import('../lib/time.js');
const { meTint } = await import('../ui.js');
const t = theme();
const press = (tree, key, cx = fakeCx(), modifiers = {}) => find(tree, 'account-status-detail').handlers.on_key_down({ key, modifiers }, cx);

beforeEach(() => {
  resetFake();
  fake.focused = { pane: 'p1', cwd: '/work/app' };
  fake.panes = [{ pane: 'p1', cwd: '/work/app' }];
});

test('quota ring uses 20 bounded native dots and freshness distinguishes unknown and stale', () => {
  assert.equal(quotaRingDots(40).length, 20);
  assert.equal(quotaRingDots(40).filter((dot) => dot.active).length, 8);
  assert.equal(quotaRingDots(-10).filter((dot) => dot.active).length, 0);
  assert.equal(quotaRingDots(150).filter((dot) => dot.active).length, 20);
  assert.equal(quotaFreshness(null, 1000), 'unknown');
  assert.equal(quotaFreshness({ updated: 100, h5: { pct: 40 } }, 1900), 'fresh');
  assert.equal(quotaFreshness({ updated: 100, h5: { pct: 40 } }, 2000), 'stale');
});

test('status leaf shows every account, unknown values, focus and a keyboard-accessible details trigger', () => {
  const view = new AccountStatus();
  view.detail = false;
  view.quota = { [ACCOUNTS[0].key]: { updated: Date.now() / 1000, h5: { pct: 45, resets: null } } };
  const tree = view.render();
  assert.ok(find(tree, 'account-status'));
  for (const account of [...ACCOUNTS, CODEX]) assert.ok(find(tree, `account-status-${account.key}`));
  assert.ok(find(tree, `account-status-ring-${ACCOUNTS[0].key}-dot-0`));
  assert.match(find(tree, `account-status-${CODEX.key}`).accessibleLabel, /unavailable/);
  assert.equal(find(tree, `account-status-${ACCOUNTS[0].key}`).tabIndex, 0);
  click(find(tree, `account-status-${ACCOUNTS[0].key}`), fakeCx());
  assert.equal(fake.overlays.at(-1).props.role, 'account-status');
  assert.equal(fake.overlays.at(-1).props.detail, true);
  assert.equal(fake.runs.length, 0, 'opening details never starts a session');
});

test('details show fresh, stale and unavailable accounts as band rows with the reset, plus controls', () => {
  const view = new AccountStatus();
  view.detail = true;
  const now = Date.now() / 1000, current = ACCOUNTS[0], stale = ACCOUNTS[1], unavailable = CODEX;
  const h5 = { pct: 30, resets: now + 3600, pace: 0.5 }, d7 = { pct: 60, resets: now + 86400, pace: 0.4 };
  view.quota = {
    [current.key]: { updated: now - 120, h5, d7 },
    [stale.key]: { updated: now - 3601, h5: { pct: 95, resets: now + 60 }, d7: null },
    [unavailable.key]: null,
  };
  fake.props = { overlay: 'account-popup' };
  const tree = view.render();
  assert.equal(text(find(tree, 'account-status-read')), 'read 2m ago', 'the header says how old the newest reading is');
  assert.equal(text(find(tree, `acct-note-${current.key}`)), 'focused repository');
  assert.equal(text(find(tree, `acct-note-${stale.key}`)), 'stale · read 1h ago');
  assert.equal(text(find(tree, `acct-note-${unavailable.key}`)), '');
  assert.equal(text(find(tree, `account-status-${unavailable.key}-unknown`)), 'Usage unavailable · no reading yet');
  assert.equal(find(tree, `account-status-${unavailable.key}-h5`), null, 'an unknown account draws no bands');
  assert.ok(find(tree, 'account-status-details-scroll'), 'accounts scroll inside the viewport-bounded popup');
  assert.equal(text(find(tree, `account-status-${current.key}-h5`)), `5h 30% · resets ${resetClock(h5)}`);
  assert.equal(text(find(tree, `account-status-${current.key}-d7`)), `Weekly 60% · resets ${resetClock(d7)}`);
  assert.equal(text(find(tree, `account-status-${stale.key}-d7`)), 'Weekly no data');
  assert.match(find(tree, `account-status-${stale.key}-h5`).tip, /stale reading/);
  assert.equal(find(tree, `account-status-card-${stale.key}`).fill, meTint(t), 'an account at 80% or over is tinted');
  assert.equal(find(tree, `account-status-card-${current.key}`).fill, null);
  assert.ok(find(tree, 'account-status-settings'));
  assert.equal(text(find(tree, 'account-status-refresh')), 'R Refresh');
  assert.ok(find(tree, 'focus-all'), 'the existing focus/context control remains available');
  assert.equal(text(find(tree, `acct-action-${current.key}`)), '1 Start here');
  assert.equal(text(find(tree, `acct-action-${unavailable.key}`)), '3 Start here');
  click(find(tree, `acct-action-${current.key}`), fakeCx());
  assert.equal(fake.runs.at(-1)[0], 'tab.new');
  assert.deepEqual(fake.closedOverlays, ['account-popup']);
});

test('an account says what stops it first: full soon, then the tight long window', () => {
  const view = new AccountStatus();
  view.detail = true;
  const now = Date.now() / 1000, [soon, weekly] = ACCOUNTS;
  const calm = { pct: 12, resets: now + 3600, pace: 0.5 };
  view.quota = {
    [soon.key]: { updated: now, h5: { pct: 90, resets: now + 3600, pace: 0.8 }, d7: { pct: 58, resets: now + 86400, pace: 0.5 } },
    [weekly.key]: { updated: now, h5: calm, d7: { pct: 64, resets: now + 86400, pace: 0.9 } },
    [CODEX.key]: { updated: now, h5: calm, d7: { pct: 64, resets: now + 86400, pace: 0.9, span: 30 * 86400 } },
  };
  const tree = view.render();
  assert.equal(text(find(tree, `acct-note-${soon.key}`)), 'full in 27 min at this pace', 'it outranks "focused repository"');
  assert.equal(find(tree, `account-status-card-${soon.key}`).fill, meTint(t));
  assert.equal(text(find(tree, `acct-note-${weekly.key}`)), 'weekly window is the tight one');
  assert.equal(text(find(tree, `acct-note-${CODEX.key}`)), '30d window is the tight one');
  assert.match(text(find(tree, `account-status-${CODEX.key}-d7`)), /^30d 64% · resets /);
  assert.equal(accountNote({ updated: now, h5: calm, d7: { pct: 20, resets: now + 86400 } }), null, 'a calm account says nothing');
  assert.equal(accountNote({ updated: now, h5: { pct: 60, resets: now + 5 * 3600, pace: 0.4 } }), null, 'full in more than an hour is not said');
  assert.equal(accountNote({ updated: now - 7200, h5: { pct: 90, resets: now + 3600, pace: 0.8 } }).kind, 'stale', 'an old reading predicts nothing');
  assert.equal(accountNote(null, { focused: true }).text, 'focused repository');
});

test('number keys run each account\'s action and R refreshes, only without a modifier', () => {
  const view = new AccountStatus();
  view.detail = true;
  view.quota = {};
  let loads = 0;
  view.load = () => { loads += 1; };
  fake.props = { overlay: 'account-popup' };
  const tree = view.render();
  press(tree, '2');
  assert.equal(fake.runs.length, 1);
  assert.equal(fake.runs[0][0], 'tab.new');
  assert.ok(fake.runs[0][1].argv.join(' ').includes(ACCOUNTS[1].launcher), 'the second row starts the second account');
  press(tree, '3');
  assert.ok(fake.runs[1][1].argv.join(' ').includes('codex'));
  press(tree, '9');
  press(tree, '1', fakeCx(), { platform: true });
  press(tree, 'x');
  assert.equal(fake.runs.length, 2, 'a key with no row, or a chord, does nothing');
  press(tree, 'r');
  assert.equal(loads, 1);
  press(tree, 'r', fakeCx(), { control: true });
  assert.equal(loads, 1);
});

test('an account near full with an agent offers the handoff, by click and by number', () => {
  const view = new AccountStatus();
  view.detail = true;
  const now = Date.now() / 1000, [full, other] = ACCOUNTS;
  view.quota = {
    [full.key]: { updated: now, h5: { pct: 99, resets: now + 3600 }, d7: null },
    [other.key]: { updated: now, h5: { pct: 99, resets: now + 3600 }, d7: null },
  };
  fake.props = { overlay: 'account-popup' };
  assert.equal(text(find(view.render(), `acct-action-${full.key}`)), '1 Start here', 'with no agent to move there is nothing to continue');
  fake.terminals = [{ address: 't1', labels: { 'agent.account': full.key } }];
  fake.agents = [{ address: 't1', pane: 'p1', space: 'sp1', tab_name: 'work', status: 'working' }];
  const tree = view.render();
  assert.equal(text(find(tree, `acct-action-${full.key}`)), '1 Continue with…');
  assert.equal(text(find(tree, `acct-action-${other.key}`)), '2 Start here', 'the agent belongs to the other account');
  for (const act of [() => click(find(tree, `acct-action-${full.key}`), fakeCx()), () => press(tree, '1')]) {
    fake.overlays.length = 0;
    fake.closedOverlays.length = 0;
    act();
    assert.equal(fake.overlays.at(-1).props.role, 'handoff');
    assert.equal(fake.overlays.at(-1).props.terminal, 't1');
    assert.equal(fake.overlays.at(-1).props.reason, 'quota');
    assert.deepEqual(fake.closedOverlays, ['account-popup']);
    assert.equal(fake.runs.some(([name]) => name === 'tab.new'), false, 'no new session starts');
  }
  view.quota[full.key].h5.pct = 94;
  assert.equal(text(find(view.render(), `acct-action-${full.key}`)), '1 Start here');
});

test('the status item has six states, each drawn and each said', () => {
  const now = Date.now() / 1000, [mine, other] = ACCOUNTS;
  const leaf = (quota, width = 440) => {
    const view = new AccountStatus();
    view.detail = false;
    view.width = width;
    view.quota = quota;
    return { view, tree: view.render() };
  };
  const item = (tree, account) => find(tree, `account-status-${account.key}`);
  const ringFill = (tree, account) => find(tree, `account-status-ring-${account.key}-dot-0`).fill;
  const fresh = (pct, resets = now + 3600) => ({ updated: now, h5: { pct, resets }, d7: null });

  // focused: chip, name and ring.
  let { tree } = leaf({ [mine.key]: fresh(12), [other.key]: fresh(58) });
  assert.equal(text(item(tree, mine)), `${mine.letter} ${mine.label}`);
  assert.equal(ringFill(tree, mine), t.accent);
  assert.match(item(tree, mine).accessibleLabel, /Focused repository/);
  assert.equal(item(tree, mine).fill, null);

  // 50–79%: the ring turns ansi3 and no number is shown.
  assert.equal(text(item(tree, other)), other.letter);
  assert.equal(ringFill(tree, other), t.ansi3);
  assert.match(item(tree, other).accessibleLabel, /58% used.*Over half used/);
  assert.doesNotMatch(item(tree, other).accessibleLabel, /Focused repository/);

  // 80% and over: number, tint, and the reset when it fits.
  const high = fresh(99);
  ({ tree } = leaf({ [other.key]: high }));
  assert.equal(text(item(tree, other)), `${other.letter} 99% resets ${resetClock(high.h5)}`);
  assert.equal(item(tree, other).fill, meTint(t));
  assert.equal(ringFill(tree, other), t.blocked);
  assert.match(item(tree, other).accessibleLabel, /Nearly full/);
  assert.equal(item(tree, other).accessibleLabel.match(/resets/g).length, 1, 'the reset is said once');
  ({ tree } = leaf({ [other.key]: high }, 300));
  assert.equal(text(item(tree, other)), `${other.letter} 99%`, 'the reset goes first when the block is short');

  // stale: a dim ring and the age of the reading.
  ({ tree } = leaf({ [other.key]: { ...fresh(46), updated: now - 42 * 60 } }));
  assert.equal(text(item(tree, other)), `${other.letter} 42m`);
  assert.equal(ringFill(tree, other), t.dim);
  assert.match(item(tree, other).accessibleLabel, /read 42m ago\. Stale reading/);
  assert.equal(item(tree, other).accessibleLabel.match(/read 42m ago/g).length, 1, 'the age is said once');

  // unknown: "?" in an empty ring, never a number.
  assert.equal(text(item(tree, CODEX)), `${CODEX.letter} ?`);
  assert.equal(ringFill(tree, CODEX), t.raised);
  assert.match(item(tree, CODEX).accessibleLabel, /Usage unknown/);

  // narrow: chips and rings only; the label still says what the item no longer shows.
  let view;
  ({ view, tree } = leaf({ [mine.key]: { ...fresh(12), updated: now - 42 * 60 }, [other.key]: high }, 150));
  assert.equal(text(item(tree, mine)), mine.letter);
  assert.equal(text(item(tree, other)), other.letter);
  assert.equal(item(tree, other).fill, meTint(t));
  assert.ok(find(tree, `account-status-ring-${CODEX.key}-marker`));
  assert.match(item(tree, other).accessibleLabel, new RegExp(`${other.label}.*99% used.*Nearly full`));
  assert.match(item(tree, mine).accessibleLabel, new RegExp(`${mine.label}.*Focused repository.*Stale reading`));

  // The block reports its own width.
  const cx = fakeCx();
  find(tree, 'account-status').handlers.on_size_change({ width: 300, height: 28 }, cx);
  assert.equal(cx.notified, 1);
  assert.equal(text(item(view.render(), mine)), `${mine.letter} ${mine.label} 42m`);
});

test('status popup omits fixed height and explains unknown usage in its tooltip', () => {
  openAccountStatus();
  assert.deepEqual(fake.overlays.at(-1), { mod: 'relevo', kind: 'popup', width: 440, props: { role: 'account-status', detail: true } });
  const view = new AccountStatus(); view.detail = false; view.quota = {};
  const trigger = find(view.render(), `account-status-${ACCOUNTS[0].key}`);
  assert.match(trigger.tip, /usage unavailable/);
});

test('the tightest window drives the status, and a weekly-only reading is not unavailable', () => {
  const now = Date.now() / 1000;
  const team = { updated: now, h5: { pct: 30, resets: now + 3600 }, d7: { pct: 82, resets: now + 86400 } };
  assert.equal(tightestWindow(team).name, 'd7');
  assert.match(quotaStatusText(team), /^7d 82% used/);
  const weeklyOnly = { updated: now, h5: null, d7: { pct: 11, resets: now + 86400 } };
  assert.equal(quotaFreshness(weeklyOnly), 'fresh');
  assert.match(quotaStatusText({ ...weeklyOnly, updated: now - 4 * 86400 }), /7d 11% used \(stale\)/);
});

test('status bar names only the focused account, shows stale readings and flags 80% with its value', () => {
  const now = Date.now() / 1000, [focused, other] = ACCOUNTS;
  const view = new AccountStatus(); view.detail = false;
  view.quota = {
    [focused.key]: { updated: now - 4 * 86400, h5: { pct: 0, resets: null }, d7: { pct: 11, resets: now + 86400 } },
    [other.key]: { updated: now, h5: { pct: 30, resets: now + 3600 }, d7: { pct: 82, resets: now + 86400 } },
  };
  const tree = view.render();
  assert.match(text(find(tree, `account-status-${focused.key}`)), new RegExp(focused.label));
  assert.doesNotMatch(text(find(tree, `account-status-${other.key}`)), new RegExp(other.label));
  assert.match(find(tree, `account-status-${other.key}`).accessibleLabel, new RegExp(`${other.label}.*7d 82% used`));
  assert.match(text(find(tree, `account-status-${other.key}`)), /82%/);
  assert.equal(find(tree, `account-status-ring-${focused.key}-marker`), null, 'a stale reading stays visible');
  assert.match(find(tree, `account-status-${focused.key}`).tip, /stale.*read 4d ago/);
});

test('a provider window longer than a week is labeled by its real length', async () => {
  const { fromClaude } = await import('../accounts.js');
  const { windowLabel } = await import('../lib/time.js');
  const now = Date.now() / 1000;
  const codex = fromClaude({ updated: now, rate_limits: { seven_day: { used_percentage: 1, resets_at: now + 25 * 86400, window_seconds: 30 * 86400 } } });
  assert.equal(windowLabel(codex.d7, '7d'), '30d');
  assert.match(quotaStatusText(codex), /^30d 1% used/);
  const claude = fromClaude({ updated: now, rate_limits: { seven_day: { used_percentage: 40, resets_at: now + 86400 } } });
  assert.equal(windowLabel(claude.d7, '7d'), '7d');
});

test('one summary per account: freshness, the tightest window and whether to warn', async () => {
  const { quotaSummary } = await import('../lib/account-status.js');
  const now = 10_000;
  const high = quotaSummary({ updated: now, h5: { pct: 30 }, d7: { pct: 80 } }, now);
  assert.deepEqual([high.freshness, high.known, high.stale, high.window.name, high.pct, high.warn], ['fresh', true, false, 'd7', 80, true]);
  const old = quotaSummary({ updated: now - 3600, h5: { pct: 79 } }, now);
  assert.deepEqual([old.freshness, old.stale, old.warn], ['stale', true, false]);
  assert.deepEqual(quotaSummary(null, now), { freshness: 'unknown', known: false, stale: false, window: null, pct: undefined, warn: false });
});

test('the status item is redrawn while its reading stays the same, so a stale age keeps counting', () => {
  const view = new AccountStatus(), cx = fakeCx();
  view.init({}, cx);
  cx.notified = 0;
  cx.fire(60000);
  assert.equal(cx.notified, 1);
});

test('every account fits the status block, and one with two quotas shows a ring for each', () => {
  const now = Date.now() / 1000, [mine, other] = ACCOUNTS;
  const full = (pct) => ({ updated: now, h5: { pct, resets: now + 3600 }, d7: null });
  const quota = {
    [mine.key]: { ...full(93), updated: now - 3 * 3600 }, [other.key]: full(81),
    [CODEX.key]: { ...full(40), groups: [{ name: 'Gemini Models', label: 'Gemini', ...full(30), d7: { pct: 91, resets: now + 86400 } },
      { name: 'Claude and GPT models', label: 'Claude/GPT', ...full(40) }] },
  };
  const leaf = (width) => {
    const view = new AccountStatus();
    view.detail = false;
    view.width = width;
    view.quota = quota;
    return { view, tree: view.render() };
  };
  const total = (view, look) => [...ACCOUNTS, CODEX].reduce((sum, a) => sum + view.itemWidth(a, look) + 3, 0);
  for (const width of [140, 360, 700]) {
    const { view, tree } = leaf(width), look = view.look(width, view.focusedAccount());
    assert.ok(look.narrow || total(view, look) <= width, `fits ${width}`);
    for (const a of [...ACCOUNTS, CODEX]) assert.ok(find(tree, `account-status-${a.key}`), `${a.key} at ${width}`);
  }
  // A short block drops the resets and numbers before any account; all three accounts warn (including CODEX's 91% group).
  assert.deepEqual([140, 360, 700].map((w) => { const { view } = leaf(w), l = view.look(w, view.focusedAccount()); return [l.narrow, l.roomy]; }),
    [[true, false], [false, false], [false, true]]);
  const { tree } = leaf(700);
  assert.ok(find(tree, `account-status-ring-${CODEX.key}-0`) && find(tree, `account-status-ring-${CODEX.key}-1`));
  assert.equal(find(tree, `account-status-${CODEX.key}`).fill, meTint(theme()), 'secondary group >=80% tints the status item');
  assert.match(find(tree, `account-status-${CODEX.key}`).accessibleLabel, /Gemini 7d 91% used.*Claude\/GPT 5h 40% used/);
  // The popup lists each group's windows.
  const popup = new AccountStatus();
  popup.detail = true;
  popup.quota = quota;
  const detail = popup.render();
  assert.match(text(find(detail, `account-status-${CODEX.key}-0-d7`)), /Gemini Weekly.*91%/);
  assert.match(text(find(detail, `account-status-${CODEX.key}-1-h5`)), /Claude\/GPT 5h.*40%/);
});

test('temporary routing pause toggles from AccountMenu and AccountStatus via shared state without touching config.js', () => {
  const [first] = ACCOUNTS;
  const cx = fakeCx();

  // From AccountMenu
  fake.props = { pr: { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7', headRefName: 'feat' }, current: first.key, skill: 'review', folder: '/work/app' };
  const menu = new AccountMenu();
  menu.account = first.key;
  menu.quotas = { [first.key]: { h5: { pct: 20 }, d7: { pct: 30 } } };
  menu.uses = {};
  const before = menu.render();
  assert.equal(text(find(before, 'menu-routing-pause')), 'Pause routing');
  click(find(before, 'menu-routing-pause'), cx);
  assert.equal(isRoutingPaused(first.key), true);
  assert.deepEqual(fake.stored[ROUTING_PAUSED], [first.key]);
  assert.equal(text(find(menu.render(), 'menu-routing-pause')), 'Routing paused');
  assert.deepEqual([fake.execs.filter((c) => c.includes('config.js')), Object.keys(fake.files).filter((f) => f.endsWith('config.js'))], [[], []], 'pausing never writes config.js');

  // Reflected in AccountStatus and resumable there
  const status = new AccountStatus();
  status.detail = true;
  status.quota = {};
  const detailBefore = status.render();
  assert.equal(text(find(detailBefore, `acct-pause-${first.key}`)), 'Paused');
  assert.equal(find(detailBefore, `acct-pause-${CODEX.key}`), null, 'one-login CLIs have no Claude routing pause button');
  click(find(detailBefore, `acct-pause-${first.key}`), cx);
  assert.equal(isRoutingPaused(first.key), false);
  assert.deepEqual(fake.stored[ROUTING_PAUSED], []);
  assert.equal(text(find(status.render(), `acct-pause-${first.key}`)), 'Pause');
});

test('blocked and notice quotas render across AccountStatus, Sidebar, AccountMenu, and quotaAlerts', async () => {
  const { Sidebar } = await import('../sidebar.js');
  const { quotaAlerts } = await import('../alerts.js');
  const now = Date.now() / 1000, soon = now + 3600;
  const wsBlock = { kind: 'workspace', reason: 'workspace out of credits' };
  const spendBlock = { kind: 'spend', reason: 'spending limit reached' };
  const exhaustedBlock = { kind: 'rate_limit', reason: 'rate limit reached', exhausted: true };

  const blockedAt20 = { updated: now, h5: { pct: 20, resets: soon, pace: 0.4 }, d7: null, blocked: wsBlock };
  const windowlessBlocked = { updated: now, h5: null, d7: null, blocked: spendBlock };
  const exhaustedLive = { updated: now, h5: { pct: 100, resets: soon, pace: 1 }, d7: null, blocked: exhaustedBlock };
  const exhaustedAfterReset = { updated: now, h5: { pct: 0, resets: null, pace: null }, d7: null, blocked: exhaustedBlock };
  const noticeWindowless = { updated: now, h5: null, d7: null, notice: 'usage limit reported' };

  // AccountStatus status bar: blocked at 20% shows ! ring, blocked badge, no resets, and Blocked: reason label.
  const bar = new AccountStatus();
  bar.detail = false;
  bar.width = 700;
  bar.quota = { [ACCOUNTS[0].key]: { updated: now, h5: { pct: 20, resets: soon }, d7: null }, [CODEX.key]: blockedAt20 };
  const barTree = bar.render();
  assert.equal(text(find(barTree, `account-status-ring-${CODEX.key}-marker`)), '!');
  assert.equal(text(find(barTree, `account-status-${CODEX.key}-pct`)), 'blocked');
  assert.equal(find(barTree, `account-status-${CODEX.key}-reset`), null, 'non-window blocks omit reset clock');
  assert.match(find(barTree, `account-status-${CODEX.key}`).accessibleLabel, /Blocked: workspace out of credits/);
  assert.doesNotMatch(find(barTree, `account-status-${CODEX.key}`).accessibleLabel, /Nearly full/);

  // AccountStatus popup: blocked at 20% shows reason note, keeps existing windows, and offers Continue with… when agent is active.
  fake.agents = [{ address: 't1', status: 'working', focused: true }];
  fake.terminals = [{ address: 't1', labels: { 'agent.account': CODEX.key } }];
  const popup = new AccountStatus();
  popup.detail = true;
  popup.quota = { [CODEX.key]: blockedAt20 };
  const popTree = popup.render();
  assert.equal(text(find(popTree, `acct-note-${CODEX.key}`)), 'workspace out of credits');
  assert.ok(find(popTree, `account-status-${CODEX.key}-h5`), 'keeps window rows when windows exist');
  assert.match(text(find(popTree, `acct-action-${CODEX.key}`)), /Continue with…/);

  // Reads that fail after the block say why under it.
  assert.equal(find(popTree, `account-status-${CODEX.key}-error`), null);
  fake.stored['relevo.quota.api'] = { [CODEX.key]: { error: 'Codex needs a ChatGPT sign-in', rate_limits: { blocked: wsBlock } } };
  assert.match(text(find(popup.render(), `account-status-${CODEX.key}-error`)), /Codex needs a ChatGPT sign-in/);
  delete fake.stored['relevo.quota.api'];

  // Windowless blocked: hides empty "no data" window rows and shows reason note.
  popup.quota = { [CODEX.key]: windowlessBlocked };
  const popWinless = popup.render();
  assert.equal(text(find(popWinless, `acct-note-${CODEX.key}`)), 'spending limit reached');
  assert.equal(find(popWinless, `account-status-${CODEX.key}-h5`), null);
  assert.equal(find(popWinless, `account-status-${CODEX.key}-d7`), null);

  // Ordinary 100% exhaustion: keeps 100% + resets before reset, switches to "waiting for a new reading" after reset passes.
  bar.quota = { [CODEX.key]: exhaustedLive };
  const exLiveTree = bar.render();
  assert.equal(text(find(exLiveTree, `account-status-${CODEX.key}-pct`)), '100%');
  assert.ok(find(exLiveTree, `account-status-${CODEX.key}-reset`));

  bar.quota = { [CODEX.key]: exhaustedAfterReset };
  const exAfterTree = bar.render();
  assert.equal(text(find(exAfterTree, `account-status-${CODEX.key}-pct`)), 'blocked');
  assert.match(find(exAfterTree, `account-status-${CODEX.key}`).accessibleLabel, /Blocked: waiting for a new reading/);

  // Windowless notice-only: shows ? ring, no 0% pct, and surfaces notice in popup.
  bar.quota = { [CODEX.key]: noticeWindowless };
  const noticeBarTree = bar.render();
  assert.equal(text(find(noticeBarTree, `account-status-ring-${CODEX.key}-marker`)), '?');
  assert.equal(find(noticeBarTree, `account-status-${CODEX.key}-pct`), null);
  assert.match(find(noticeBarTree, `account-status-${CODEX.key}`).accessibleLabel, /usage limit reported/);
  popup.quota = { [CODEX.key]: noticeWindowless };
  assert.equal(text(find(popup.render(), `acct-note-${CODEX.key}`)), 'usage limit reported');

  // Sidebar expanded row, folded rail, and accountCard show block reason.
  const sb = new Sidebar();
  sb.loaded = true;
  sb.width = 268;
  sb.quota = { [CODEX.key]: blockedAt20 };
  const rowTree = sb.render();
  assert.equal(text(find(rowTree, `account-blocked-${CODEX.key}`)), 'workspace out of credits');
  assert.equal(find(rowTree, `meter-5h-${CODEX.key}`), null);
  sb.width = 80;
  const railTree = sb.render();
  assert.match(find(railTree, `account-${CODEX.key}`).accessibleLabel, /workspace out of credits/);
  const cardText = sb.accountCard(t, CODEX, blockedAt20).filter(Boolean).map(text).join(' ');
  assert.match(cardText, /workspace out of credits/);

  // AccountMenu shows block reason in #menu-usage and dims unselected blocked chip.
  fake.props = { pr: { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7', headRefName: 'feat' }, current: CODEX.key, skill: 'review', folder: '/work/app' };
  const menu = new AccountMenu();
  menu.account = CODEX.key;
  menu.quotas = { [ACCOUNTS[0].key]: { updated: now, h5: { pct: 20 } }, [CODEX.key]: blockedAt20 };
  menu.uses = {};
  assert.match(text(find(menu.render(), 'menu-usage')), /workspace out of credits/);
  menu.account = ACCOUNTS[0].key;
  const codexChip = find(menu.render(), `menu-acct-${CODEX.key}`);
  assert.match(codexChip.tip ?? '', /workspace out of credits/);

  // quotaAlerts: startup suppression, dedup, clears on recovery, never recommends blocked alternate.
  fake.notices.length = 0;
  delete fake.stored['relevo.alerted'];
  quotaAlerts({ [CODEX.key]: blockedAt20 });
  assert.equal(fake.notices.length, 0, 'startup suppression skips first poll');
  assert.equal(fake.stored['relevo.alerted'][`${CODEX.key}.blocked`], 'workspace out of credits');

  // Recovery clears seen key so a later block alerts again.
  quotaAlerts({ [CODEX.key]: { updated: now, h5: { pct: 20, resets: soon } } });
  assert.equal(`${CODEX.key}.blocked` in fake.stored['relevo.alerted'], false);
  quotaAlerts({ [CODEX.key]: blockedAt20, [ACCOUNTS[0].key]: { updated: now, h5: { pct: 20 } } });
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].title, /Codex blocked · workspace out of credits/);
  assert.equal(fake.notices[0].action.name, `relevo.handoff-from-${CODEX.key}`);

  // Never recommends a blocked alternate when another account hits 95%.
  fake.notices.length = 0;
  quotaAlerts({
    [ACCOUNTS[0].key]: { updated: now, h5: { pct: 96, resets: soon } },
    [ACCOUNTS[1].key]: blockedAt20,
    [CODEX.key]: blockedAt20,
  });
  assert.doesNotMatch(fake.notices.at(-1).body ?? '', new RegExp(ACCOUNTS[1].label));
});

test('an account out of Fable says so, can be cleared, and offers to move its stopped Fable agent', async () => {
  const { FABLE_LIMITS } = await import('../lib/quota-routing.js');
  const [first] = ACCOUNTS, now = Date.now() / 1000, cx = fakeCx();
  fake.stored[FABLE_LIMITS] = { [first.key]: { at: now - 60, resets: now + 2 * 86400 } };
  fake.props = { overlay: 'acct-popup' };
  const term = (address, fable) => ({ address, agent: 'claude', state: 'live', labels: { 'agent.account': first.key, 'agent.fable': fable, 'agent.stop': 'rate_limit' } });
  fake.terminals = [term('t-opus', '')];
  fake.agents = [{ address: 't-opus', status: 'done' }];
  const view = new AccountStatus();
  view.detail = true;
  view.quota = { [first.key]: { updated: now, h5: { pct: 40, resets: now + 3600 }, d7: { pct: 45, resets: now + 2 * 86400 } } };
  assert.match(text(find(view.render(), `account-status-${first.key}-fable`)), /Fable.*exhausted · ~resets/);
  assert.match(text(find(view.render(), `acct-action-${first.key}`)), /Start here/);

  fake.terminals.push(term('t-fable', String(now - 60)));
  fake.agents.push({ address: 't-fable', status: 'done', pane: 'p-fable' });
  click(find(view.render(), `acct-action-${first.key}`), cx);
  assert.deepEqual([fake.overlays.at(-1).props.terminal, fake.overlays.at(-1).props.model], ['t-fable', 'fable']);

  click(find(view.render(), `acct-clear-fable-${first.key}`), cx);
  assert.equal(find(view.render(), `account-status-${first.key}-fable`), null);
});
