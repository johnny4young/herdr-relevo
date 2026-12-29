// Goes on with a Claude Desktop session from a copy of it in a new Herdr tab, with or without a message; Desktop keeps its own.
import path from 'node:path';
import { accountOf, findAccount, forkArgv } from '../lib/launch.js';
import { withLimit } from './host.mjs';
import { started } from './handoff.mjs';

const FORK_START_LIMIT_MS = 45000;

export async function forkDesktop({ payload, prompt, host, startLimitMs = FORK_START_LIMIT_MS }) {
  const { account, sessionId, cwd, title } = payload;
  if (!findAccount(account)) throw Error('Unknown account');
  if (!path.isAbsolute(cwd ?? '')) throw Error('The session has no folder');
  const name = path.basename(cwd), argv = forkArgv(account, sessionId, prompt);
  const tab = `${String(title || name).slice(0, 24)} · ${accountOf(account).letter}`;
  const address = await host.openTab({ name, folder: cwd, tab, argv });
  const next = await withLimit(startLimitMs, 'It took too long', () => started(host, address)).catch(() => null);
  return { ok: true, tab, blocked: Boolean(next?.blocked), unconfirmed: !next };
}
