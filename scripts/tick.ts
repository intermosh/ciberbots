/**
 * Una ronda suelta, local: `npm run tick`.
 * Lo mismo que hace el cron de Vercel, para probar contra staging sin deploy.
 */

import { loadDotenv } from '../lib/dotenv';
import { loadConfig } from '../lib/config';
import { getKv } from '../lib/kv';
import { runRound } from '../lib/round';
import { createLogger } from '../lib/logger';

async function main(): Promise<void> {
  loadDotenv();
  const log = createLogger('debug');
  const cfg = loadConfig();
  const { kv, kind: kvKind } = getKv(cfg);
  if (kvKind === 'memoria') log.warn('sin KV: esta ronda no persiste (solo para probar)');
  const summary = await runRound(cfg, kv, log, { deadlineMs: cfg.roundSeconds * 1000 });
  console.log(JSON.stringify(summary, null, 2));
}

void main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
