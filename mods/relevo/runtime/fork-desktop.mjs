// Answers a Claude Desktop session from a copy of it in a new Herdr tab; Desktop keeps its own.
import path from 'node:path';
import { accountOf, findAccount, forkArgv } from '../lib/launch.js';
import { takePrompt } from './prompt-file.mjs';

export async function forkDesktop({ userHome, payload, host }) {
  const { account, sessionId, cwd, title, promptFile } = payload;
  if (!findAccount(account)) throw Error('Unknown account');
  if (!path.isAbsolute(cwd ?? '')) throw Error('The session has no folder');
  const name = path.basename(cwd), argv = forkArgv(account, sessionId, takePrompt(userHome, promptFile));
  await host.openTab({ name, folder: cwd, tab: `${String(title || name).slice(0, 24)} · ${accountOf(account).letter}`, argv });
  return { ok: true };
}
