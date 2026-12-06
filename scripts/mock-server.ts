/**
 * Servidor falso de Ciberdelia para probar sin el server real: `npm run mock`.
 * Implementa el protocolo del contrato (hello/session.state, redeem/code.ok,
 * goto/room.patch, bubble) y loguea todo lo que recibe.
 *
 * Para apuntar los bots acá:
 *   SERVER_URL=http://127.0.0.1:8787 npm run bots
 * (o ponerlo en .env y tener codes.txt con códigos cualquiera)
 */

import { startMockServer } from '../tests/helpers/mockServer';
import { createLogger } from '../lib/logger';

const PORT = Number(process.env.PORT ?? 8787);
const CODES = Array.from({ length: 200 }, (_, i) => `MOCK-0000-${String(i + 1).padStart(4, '0')}`);

async function main(): Promise<void> {
  const log = createLogger('info');
  const ms = await startMockServer({
    port: PORT,
    codes: CODES,
    log: (t: string, d: unknown) => log.info(`frame: ${t} ${JSON.stringify(d)}`),
  });
  log.info(`mock de Ciberdelia escuchando en ${ms.url} (WS: ${ms.url.replace(/^http/, 'ws')}/ws)`);
  log.info(`códigos válidos: ${CODES.length} — pegá algunos en codes.txt para probar los bots`);
}

void main();
