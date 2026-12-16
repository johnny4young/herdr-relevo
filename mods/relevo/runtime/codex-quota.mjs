// `codex-quota.mjs <timeout ms> <argv…>`: asks `codex app-server`, started by argv, for its rate limits over stdio
// JSON-RPC (one message per line), and prints the line that answers. Exits 124 on a timeout.
import { spawn } from 'node:child_process';
import { clearInterval, setInterval, setTimeout } from 'node:timers';

const [timeout, cmd, ...args] = process.argv.slice(2);
// In / so no project's .codex or .env applies.
const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true, cwd: '/' });
let out = '', err = '', done = false;
const group = (signal) => { try { return process.kill(-child.pid, signal); } catch { return false; } };

// The server gets a second to end on its own, as a signal could cut a login refresh short, then its group is stopped.
function finish(code, answer) {
  if (done) return;
  done = true;
  const exit = () => (answer ? process.stdout.write(`${answer}\n`, () => process.exit(code)) : process.stderr.write(err, () => process.exit(code)));
  if (!child.pid) return void exit();
  child.stdin.end();
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    const alive = group(0);
    if (alive && ticks === 20) group('SIGTERM');
    if (alive && ticks < 40) return;
    clearInterval(timer);
    if (alive) group('SIGKILL');
    exit();
  }, 50);
}

const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  // The server's own requests can reuse an id: only an answer has a result or an error.
  if (done || !msg || typeof msg !== 'object' || 'method' in msg || !('result' in msg || 'error' in msg)) return;
  if (msg.id === 2 || (msg.error && (msg.id === 1 || msg.id == null))) return finish(0, line);
  if (msg.id !== 1) return;
  send({ method: 'initialized' });
  send({ id: 2, method: 'account/rateLimits/read' });
}

setTimeout(() => finish(124), Number(timeout));
child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
child.stdin.on('error', () => {});
child.stderr.on('data', (text) => { err = (err + text).slice(-4096); });
child.stdout.on('data', (text) => {
  const lines = (out + text).split('\n');
  out = lines.pop();
  for (const line of lines) handle(line.trim());
});
child.on('error', (e) => finish(e.code === 'ENOENT' ? 127 : 1));
child.on('close', (code) => { handle(out.trim()); finish(code || 1); });
send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'herdr-relevo', version: '1.0.0' } } });
