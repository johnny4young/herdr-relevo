import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function jsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'test' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (lstatSync(full).isSymbolicLink()) continue;
    if (entry.isDirectory()) jsFiles(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Emphasis uses a tint, weight or full border; a 2–6 px leading strip is not used anywhere across mods or site CSS.
test('no mod view draws a 2–6 px left accent bar', () => {
  const files = jsFiles(join(repoRoot, 'mods'));
  const offenders = files.filter((file) => /\.border_l\(\s*[2-6]\s*\)|\.border_l_[2-6]\s*\(/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('landing page CSS draws no 2–6 px left accent bar', () => {
  const cssPath = join(repoRoot, 'site', 'site.css');
  assert.ok(existsSync(cssPath));
  const css = readFileSync(cssPath, 'utf8');
  assert.doesNotMatch(css, /\bborder-(?:left|inline-start)\s*:\s*[2-6]px\b/);
  assert.doesNotMatch(css, /\bborder-(?:left|inline-start)-width\s*:\s*[2-6]px\b/);
});
