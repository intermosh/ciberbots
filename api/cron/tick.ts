/**
 * Endpoint del cron de Vercel: `/api/cron/tick` (cada 60 s).
 * Corre UNA ronda: conecta los bots (hello por token vigente u onboarding),
 * los mantiene ROUND_SECONDS y cede. La ronda siguiente retoma con el mismo token.
 */

import { loadConfig, ConfigError } from '../../lib/config';
import { getKv } from '../../lib/kv';
import { runRound, gracefulCedeAll } from '../../lib/round';
import { createLogger } from '../../lib/logger';
import { pushError } from '../../lib/status';

type VercelReq = {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status(code: number): VercelRes;
  json(body: unknown): VercelRes;
  end(body?: string): VercelRes;
};

export default async function handler(req: VercelReq, res: VercelRes): Promise<VercelRes> {
  const log = createLogger('info');

  // auth opcional: Vercel Cron manda `Authorization: Bearer ${CRON_SECRET}` si la variable existe
  const cfgTry = (() => {
    try {
      return { ok: true as const, cfg: loadConfig() };
    } catch (e) {
      return { ok: false as const, err: (e as ConfigError).message };
    }
  })();

  if (cfgTry.ok && cfgTry.cfg.cronSecret) {
    const auth = req.headers.authorization;
    const authStr = Array.isArray(auth) ? auth[0] : auth;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const key = url.searchParams.get('key');
    if (authStr !== `Bearer ${cfgTry.cfg.cronSecret}` && key !== cfgTry.cfg.cronSecret) {
      return res.status(401).json({
        ok: false,
        error: 'no autorizado: falta Authorization: Bearer <CRON_SECRET> (o ?key=<CRON_SECRET>)',
      });
    }
  }

  if (!cfgTry.ok) {
    log.error(`configuración inválida: ${cfgTry.err}`);
    return res.status(500).json({ ok: false, error: cfgTry.err });
  }

  const cfg = cfgTry.cfg;
  if (!cfg.enabled) {
    log.info('BOTS_ENABLED=false: no conecto nada y no reconecto');
    return res.json({
      ok: true,
      enabled: false,
      msg: 'BOTS_ENABLED=false: no conecto nada. Los avatares caen cuando venza la gracia de 30 s.',
    });
  }

  const { kv, kind: kvKind } = getKv(cfg);
  if (kvKind === 'memoria') {
    log.warn('sin KV configurado: el estado NO persiste entre rondas (en Vercel esto quema códigos)');
  }

  // si Vercel mata la función antes del deadline, cedemos ordenadamente
  process.once('SIGTERM', () => {
    log.info('SIGTERM: cedo la ronda ordenadamente');
    void gracefulCedeAll()
      .catch(() => {})
      .finally(() => process.exit(0));
  });

  try {
    const summary = await runRound(cfg, kv, log, {
      deadlineMs: cfg.roundSeconds * 1000,
      hardStopMs: 58_000, // por debajo de maxDuration 60 s
    });
    return res.json(summary);
  } catch (e) {
    const msg = (e as Error).message;
    log.error(`falló el tick: ${msg}`);
    if (kvKind !== 'memoria') {
      try {
        await pushError(kv, 'tick', msg);
      } catch {
        /* best-effort */
      }
    }
    return res.status(500).json({ ok: false, error: msg });
  }
}
