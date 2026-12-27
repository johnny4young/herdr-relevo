// `codex-quota.mjs <timeout ms> <grace ms> <argv…>`: asks `codex app-server`, started by argv, for its rate limits and
// prints the line that answers; exits 124 on a timeout.
import { ask } from './codex-rpc.mjs';

const [timeoutMs, graceMs, ...argv] = process.argv.slice(2);
ask({
  timeoutMs: Number(timeoutMs),
  graceMs: Number(graceMs),
  method: 'account/rateLimits/read',
  params: { excludeResetCreditDetails: true },
  retryWithoutParams: true,
  argv,
});
