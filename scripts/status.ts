/**
 * Estado local: `npm run status`.
 * Lo mismo que /api/status pero leyendo el KV local (archivo), para modo local.
 */

import { loadDotenv } from '../lib/dotenv';
import { loadConfig } from '../lib/config';
import { getKv } from '../lib/kv';
import { buildStatusJson, renderStatusHtml } from '../lib/status';

async function main(): Promise<void> {
  loadDotenv();
  const cfg = loadConfig();
  const { kv, kind } = getKv(cfg);
  const st = await buildStatusJson(cfg, kv, kind);
  if (process.env.FORMAT === 'html') {
    console.log(renderStatusHtml(st));
    return;
  }
  console.log(JSON.stringify(st, null, 2));
}

void main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
