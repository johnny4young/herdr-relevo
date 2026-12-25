// A message for an agent on its way from a panel: a private file, since any program can read a process's arguments.
import fs from 'node:fs';
import path from 'node:path';
import { PROMPTS } from '../lib/launch.js';

const KEPT_MS = 10 * 60000;

// Its text, read once: the file goes, and so does any older one whose panel closed before it was sent.
export function takePrompt(userHome, file) {
  const dir = path.join(userHome, PROMPTS), full = path.resolve(String(file ?? ''));
  if (path.dirname(full) !== dir || !fs.lstatSync(full).isFile()) throw Error('The message file is unsafe');
  const text = fs.readFileSync(full, 'utf8').trim();
  fs.rmSync(full, { force: true });
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    try { if (Date.now() - fs.lstatSync(old).mtimeMs > KEPT_MS) fs.rmSync(old, { force: true }); } catch { /* already gone */ }
  }
  if (!text) throw Error('The message is empty');
  return text;
}
