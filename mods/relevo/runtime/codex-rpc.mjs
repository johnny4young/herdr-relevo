// Shared two-process `codex app-server` JSON-RPC runner: a detached keeper owns the server so answers return
// immediately while login refreshes get `graceMs` to finish, and killing the caller still tears the server down.
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

if (process.argv[1] === SELF && process.argv[2] === 'keep') {
  const [timeoutMs, graceMs, method, paramsJson, retryFlag, ...argv] = process.argv.slice(3);
  keep(Number(timeoutMs), Number(graceMs), method, paramsJson ? JSON.parse(paramsJson) : undefined, retryFlag === '1', argv);
}

export function ask({ timeoutMs, graceMs, method, params, retryWithoutParams = false, argv, format } = {}) {
  const paramsJson = params === undefined ? '' : JSON.stringify(params);
  const keeper = spawn(
    process.execPath,
    [SELF, 'keep', String(timeoutMs), String(graceMs), String(method), paramsJson, retryWithoutParams ? '1' : '0', ...(argv ?? [])],
    { detached: true, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  let text = '', done = false;
  keeper.stdout.setEncoding('utf8');
  keeper.stdout.on('data', (chunk) => {
    if (done) return;
    text += chunk;
    if (!text.includes('\n')) return;
    done = true;
    try {
      const raw = JSON.parse(text.slice(0, text.indexOf('\n')));
      const res = format ? format(raw) : raw;
      process.stderr.write(res.err ?? '', () => process.stdout.write(res.out ?? '', () => process.exit(res.code)));
    } catch {
      process.exit(1);
    }
  });
  keeper.on('error', () => { if (!done) process.exit(1); });
  keeper.on('close', () => { if (!done && !text.includes('\n')) process.exit(1); });
}

const METHOD_UNSUPPORTED_RE = /unknown method|method not found|unknown variant/i;

function isParamsRejected(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === -32602) return true;
  return err.code === -32600 && !METHOD_UNSUPPORTED_RE.test(String(err.message ?? ''));
}

function keep(timeout, grace, method, params, retryWithoutParams, [cmd, ...args]) {
  if (!cmd) {
    process.stdout.write(`${JSON.stringify({ code: 1, out: '', err: 'missing command\n' })}\n`, () => process.exit());
    return;
  }
  // In / so no project's .codex or .env applies.
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true, cwd: '/' });
  let out = '', err = '', server = null, said = null, ending = false, stopping = false;

  const say = (code, answer = '') => (said ??= new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify({ code, out: answer && `${answer}\n`, err })}\n`, resolve);
  }));

  // The server's processes, or all of the group while it isn't known. Only this group: a pid can be another's by now.
  // null when `ps` fails: what runs is then unknown, not gone.
  const group = () => {
    try {
      const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).split('\n').map((line) => line.trim().split(/\s+/).map(Number));
      return rows.filter(([, , pgid]) => pgid === child.pid);
    } catch {
      return null;
    }
  };
  // Below zero, the whole group: without `ps` the server can't be told apart, and a launcher may not pass a signal on.
  const serverPids = () => {
    const rows = group();
    if (!rows) return [-child.pid];
    if (!rows.some(([pid]) => pid === server)) return rows.map(([pid]) => pid);
    const pids = new Set([server]);
    for (let size = 0; size < pids.size;) {
      size = pids.size;
      for (const [pid, ppid] of rows) if (pids.has(ppid)) pids.add(pid);
    }
    return [...pids];
  };
  const signal = (pid, name) => { try { process.kill(pid, name); } catch { /* already gone */ } };

  // A signal can cut a login refresh short, which signs the person out: the server first gets `grace` to end by itself.
  // Only its own processes are signalled, as the shell files can leave others in the group; the group comes last.
  const end = async () => {
    if (ending) return;
    ending = true;
    child.stdin.end();
    await sleep(grace);
    stopping = true;
    const pids = serverPids(), left = () => {
      const rows = group();
      return rows ? pids.filter((pid) => rows.some(([other]) => pid < 0 || other === pid)) : pids;
    };
    for (const pid of pids) signal(pid, 'SIGTERM');
    for (const start = Date.now(); Date.now() - start < 2000 && left().length;) await sleep(100);
    for (const pid of left()) signal(pid, 'SIGKILL');
    await sleep(200);
    if (child.exitCode === null && child.signalCode === null) signal(-child.pid, 'SIGKILL');
    process.exit();
  };
  const settle = async (code, answer) => { await say(code, answer); await end(); };

  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  let requestId = 2;
  const handle = (line) => {
    server ??= Number(/^relevo-server=(\d+)$/.exec(line)?.[1]) || null;
    // A launcher can print an escape code with no line end before the message.
    const answer = line.slice(Math.max(line.indexOf('{"'), 0));
    let msg;
    try { msg = JSON.parse(answer); } catch { return; }
    // The server's own requests can reuse an id: only an answer has a result or an error.
    if (ending || !msg || typeof msg !== 'object' || 'method' in msg || !('result' in msg || 'error' in msg)) return;
    // An older server rejects params it doesn't know: ask it once more without them.
    if (retryWithoutParams && requestId === 2 && msg.id === 2 && isParamsRejected(msg.error)) {
      requestId = 3;
      send({ id: 3, method });
      return;
    }
    if (msg.id === requestId || (msg.error && (msg.id === 1 || msg.id == null))) return void settle(0, answer);
    if (msg.id !== 1) return;
    send({ method: 'initialized' });
    send(params === undefined ? { id: 2, method } : { id: 2, method, params });
  };
  // What is still in the pipes counts, but not for as long as something the shell files started keeps them open.
  let over = false;
  const gone = async (code) => {
    if (over) return;
    over = true;
    handle(out.trim());
    await say(code || 1);
    if (!stopping) process.exit();
  };

  setTimeout(() => void settle(124), timeout);
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdin.on('error', () => {});
  child.stderr.on('data', (text) => { err = (err + text).slice(-4096); });
  child.stdout.on('data', (text) => {
    const lines = (out + text).split('\n');
    out = lines.pop();
    for (const line of lines) handle(line.trim());
  });
  child.on('error', (e) => void gone(e.code === 'ENOENT' ? 127 : 1));
  child.on('close', (code) => void gone(code));
  child.on('exit', (code) => setTimeout(() => void gone(code), 200));
  process.stdout.on('error', () => {});
  process.stdin.resume().on('close', () => void end());
  for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(name, () => void end());
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'herdr-relevo', version: '1.0.0' } } });
}
