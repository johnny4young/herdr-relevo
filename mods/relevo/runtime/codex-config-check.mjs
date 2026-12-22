// `codex-config-check.mjs <timeout ms> <grace ms> <cwd> <argv…>`: asks `codex app-server` for effective project trust
// and config layers at `realpath(cwd)`, emitting only non-secret trust/layer metadata.
import fs from 'node:fs';
import { ask } from './codex-rpc.mjs';

const [timeoutMs, graceMs, cwd, ...argv] = process.argv.slice(2);
if (!cwd || !argv.length) {
  process.stderr.write('usage: codex-config-check.mjs <timeoutMs> <graceMs> <cwd> <argv...>\n');
  process.exit(1);
}

let realCwd;
try {
  realCwd = fs.realpathSync(cwd);
} catch (error) {
  process.stderr.write(`${error?.message ?? error}\n`);
  process.exit(1);
}

ask({
  timeoutMs: Number(timeoutMs),
  graceMs: Number(graceMs),
  method: 'config/read',
  params: { cwd: realCwd, includeLayers: true },
  argv,
  format({ code, out, err }) {
    if (code !== 0) return { code, out: '', err };
    let msg;
    try { msg = JSON.parse(out); } catch {
      return { code: 1, out: '', err: err || 'unparseable config/read response\n' };
    }
    if (msg?.error) {
      return { code: 1, out: '', err: err || `codex app-server error ${Number(msg.error.code) || 'unknown'}\n` };
    }
    if (!msg?.result || typeof msg.result !== 'object') {
      return { code: 1, out: '', err: err || 'missing config/read result\n' };
    }
    const { result } = msg;
    const filtered = {
      realCwd,
      trustLevel: result?.config?.projects?.[realCwd]?.trust_level ?? null,
      layers: Array.isArray(result?.layers)
        ? result.layers.map((l) => ({
            type: l?.name?.type ?? null,
            dotCodexFolder: l?.name?.dotCodexFolder ?? null,
            disabledReason: l?.disabledReason ?? null,
          }))
        : null,
    };
    return { code: 0, out: `${JSON.stringify(filtered)}\n`, err: '' };
  },
});
