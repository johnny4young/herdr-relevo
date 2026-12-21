import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installLayout, rollbackLayout, simplifyLayout } from '../relevo-layout.mjs';
const input = () => ({ id: 'root', theme: 'custom', children: [
  { id: 'sidebar', children: [{ id: 'accounts', content: { mod: 'relevo', props: { role: 'accounts' } } }, { id: 'agents', content: { mod: 'relevo-agents' } }] },
  { id: 'inbox-button', content: { mod: 'relevo', props: { role: 'inbox-button' } }, size: { px: 92 } },
  { id: 'status', type: 'block', size: { px: 28 }, content: { mod: 'workspace-status', props: { custom: true } } },
  { id: 'panel-bar' }, { id: 'panel-body', active: 'inbox' }, { id: 'custom', data: 42 },
] });
test('migration preserves unrelated configuration, removes sidebar accounts, and is idempotent', () => {
  const original = input(), result = simplifyLayout(original);
  assert.equal(original.children[0].children.length, 2);
  assert.equal(result.theme, 'custom');
  assert.deepEqual(result.children.at(-1), original.children.at(-1));
  assert.deepEqual(result.children[0].children.map(n => n.id), ['agents']);
  assert.equal(result.children[1].size.px, 184);
  assert.equal(result.children[2].children[0].content.props.custom, true);
  assert.equal(result.children[2].children[1].content.props.role, 'account-status');
  assert.equal(result.children[3].hidden, true);
  assert.deepEqual(simplifyLayout(result), result);
});
test('custom account or status integrations are not silently replaced', () => {
  const layout = input(); layout.children[0].children[0].content.mod = 'custom';
  assert.throws(() => simplifyLayout(layout), /customized/);
  const other = input(); other.children[2].content.mod = 'custom';
  assert.throws(() => simplifyLayout(other), /customized/);
});
test('repeated install preserves byte-for-byte rollback and refuses unrelated later edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-layout-'));
  try {
    const target = path.join(dir, 'layout.json'), backup = path.join(dir, 'backup');
    const original = JSON.stringify(input()); fs.writeFileSync(target, original);
    installLayout(target, backup); installLayout(target, backup);
    const installed = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, installed + ' ');
    assert.throws(() => rollbackLayout(backup), /changed outside/);
    assert.throws(() => installLayout(target, backup), /changed outside/);
    fs.writeFileSync(target, installed);
    rollbackLayout(backup); assert.equal(fs.readFileSync(target, 'utf8'), original);
    rollbackLayout(backup); assert.equal(fs.readFileSync(target, 'utf8'), original);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('navigation migration expands only insufficient widths and preserves custom generous sizes', () => {
  const layout = input(); layout.children[1].size.px = 300;
  assert.equal(simplifyLayout(layout).children[1].size.px, 300);
  layout.children[1].size = { weight: 2 };
  const migrated = simplifyLayout(layout).children[1];
  assert.deepEqual(migrated.size, { weight: 2 }); assert.equal(migrated.min, 184);
});

test('layouts/relevo.json options schema is valid, avoids locked resize/toggle fields, and survives simplifyLayout', () => {
  const layoutPath = path.resolve(import.meta.dirname, '../../layouts/relevo.json');
  const doc = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
  assert.ok(doc.options && typeof doc.options === 'object' && !Array.isArray(doc.options));

  const nodes = new Map();
  const collect = (node) => {
    nodes.set(node.id, node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(doc);

  const keyRe = /^[a-z_][a-z0-9_]*$/;
  for (const [key, opt] of Object.entries(doc.options)) {
    assert.match(key, keyRe, `invalid option key: ${key}`);
    assert.notEqual(key, '__proto__');
    assert.ok(['switch', 'choice'].includes(opt.kind), `unsupported option kind for ${key}`);
    assert.equal(typeof opt.label, 'string');
    if (opt.kind === 'switch') {
      assert.equal(typeof opt.default, 'boolean');
    } else {
      assert.ok(Array.isArray(opt.choices) && opt.choices.length > 0);
      const values = opt.choices.map((c) => c.value);
      assert.ok(values.includes(opt.default), `default ${opt.default} must be in choices`);
      if (opt.set) {
        assert.equal(Object.hasOwn(opt.set, opt.default), false, `default "${opt.default}" must not be pinned in set`);
        for (const [val, patch] of Object.entries(opt.set)) {
          assert.ok(values.includes(val), `set key ${val} must be a valid choice`);
          for (const [nodeId, fields] of Object.entries(patch)) {
            assert.ok(nodes.has(nodeId), `set patch targets unknown node id "${nodeId}"`);
            assert.equal(typeof fields, 'object');
            // Never lock fields controlled by layout.resize / layout.toggle.
            assert.equal(nodeId === 'sidebar' && Object.hasOwn(fields, 'size'), false);
            assert.equal(nodeId === 'panel' && (Object.hasOwn(fields, 'size') || Object.hasOwn(fields, 'hidden')), false);
          }
        }
      }
    }
  }
  assert.deepEqual(Object.keys(doc.options).sort(), ['compact_sidebar', 'fold_helpers', 'pane_gaps']);
  // Labels carry the meaning; Settings gets no helper text under them.
  assert.deepEqual(Object.values(doc.options).map((o) => [o.label, o.description]), [['Compact sidebar', undefined], ['Fold sub-agents', undefined], ['Pane gaps', undefined]]);

  // simplifyLayout preserves root options untouched.
  const legacy = { ...input(), options: doc.options };
  const migrated = simplifyLayout(legacy);
  assert.deepEqual(migrated.options, doc.options);
});
