/**
 * Modo local persistente: `npm run bots`.
 * Mismo worker, sin cron: la ronda corre de corrido (deadline infinito) y los bots
 * se reconectan solos con backoff. Ideal para staging, o para Fly/Render/Railway.
 * Detené con Ctrl+C: cede ordenadamente.
 */

import { loadDotenv } from '../lib/dotenv';
import { loadConfig } from '../lib/config';
import { getKv } from '../lib/kv';
import { runRound, gracefulCedeAll } from '../lib/round';
import { createLogger } from '../lib/logger';

async function main(): Promise<void> {
  loadDotenv();
  const log = createLogger('debug');
  const cfg = loadConfig();
  const { kv, kind: kvKind } = getKv(cfg);

  if (kvKind === 'memoria') {
    log.warn('sin KV: el estado vive en memoria y se pierde al reiniciar. Para el cron de Vercel, KV es obligatorio.');
  } else if (kvKind === 'archivo') {
    log.info('KV local por archivo: el estado persiste entre reinicios (.kv-state.json)');
  }

  process.once('SIGINT', () => {
    log.info('SIGINT: cedo ordenadamente');
    void gracefulCedeAll()
      .catch(() => {})
      .finally(() => process.exit(0));
  });

  log.info(`modo persistente contra ${cfg.wsUrl} — ${cfg.botCount} bots`);
  await runRound(cfg, kv, log, { deadlineMs: Infinity });

  // solo llega acá si todos los bots quedaron frenados
  log.error('todos los bots frenados: mirá los errores de arriba (o /api/status)');
  process.exitCode = 1;
}

void main();
