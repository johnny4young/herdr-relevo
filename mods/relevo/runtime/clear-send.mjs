// `/clear`, then the message, in one process: a dialog that closes between the two would leave the agent cleared and idle.
import { withLimit } from './host.mjs';

const LIMIT_MS = 30000, STEP_MS = 400;
const resting = (record) => ['idle', 'done'].includes(record?.status);

export async function clearAndSend({ payload, prompt, host, limitMs = LIMIT_MS }) {
  const { address } = payload;
  if (typeof address !== 'string' || !/^\w[\w./-]{0,119}$/.test(address)) throw Error('Choose an agent');
  // `hc send` takes the text only as an argument, so another program can read it while that command runs.
  const send = async (text) => {
    const r = await host.exec('hc', ['send', '--', address, text]);
    if (r.code !== 0) throw Error(r.stderr?.trim().split('\n')[0] || 'The agent did not take it');
  };
  return withLimit(limitMs, 'It was cleared but is still busy, so the message was not sent', async (over) => {
    // A clear can't be undone, and the agent may have started to work since the dialog opened.
    if (!resting(await host.record(address))) throw Error('The agent is working, so nothing was cleared');
    await send('/clear');
    for (;;) {
      await host.sleep(STEP_MS);
      if (over()) return null;
      const record = await host.record(address);
      if (!record?.status) throw Error('The agent ended after /clear');
      if (record.status === 'blocked') throw Error('The agent asks something after /clear, so the message was not sent');
      if (resting(record)) break;
    }
    await send(prompt);
    return { ok: true };
  });
}
