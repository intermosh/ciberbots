/** Configuración por variables de entorno, con validaciones claras (en rioplatense). */

export class ConfigError extends Error {}

/** Grid de venue: 24 columnas × 20 filas (x 0–23, y 0–19). */
export const VENUE = { w: 24, h: 20 };

export interface CodesSource {
  /** Contenido del .txt pegado como env var. */
  raw?: string;
  /** URL privada que sirve el .txt. */
  url?: string;
}

export interface BotConfig {
  serverUrl: string;
  /** `wss://<host>/ws` derivado de SERVER_URL. */
  wsUrl: string;
  botCount: number;
  /** Nombres del env BOT_NAMES (vacío = lista curada). */
  names: string[];
  meetX: number;
  meetY: number;
  gestureMinS: number;
  gestureMaxS: number;
  roundSeconds: number;
  /** Pausa entre arranques de bots (escalonado). */
  staggerMs: number;
  /** Espaciado mínimo entre reintentos de redeem (contrato: ≥ 15 s). */
  redeemRetryMs: number;
  enabled: boolean;
  kvUrl?: string;
  kvToken?: string;
  cronSecret?: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  codes: CodesSource;
}

function num(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ConfigError(`${name} tiene que ser un número (recibí "${v}")`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): BotConfig {
  const serverUrl = (env.SERVER_URL ?? '').trim().replace(/\/+$/, '');
  if (!serverUrl) {
    throw new ConfigError('SERVER_URL falta: poné la base de tu servidor Ciberdelia (ej: https://fiesta.tudominio.com)');
  }
  if (!/^https?:\/\//.test(serverUrl)) {
    throw new ConfigError('SERVER_URL tiene que empezar con http:// o https://');
  }

  const botCount = Math.trunc(num(env.BOT_COUNT, 12, 'BOT_COUNT'));
  if (botCount < 1 || botCount > 60) {
    throw new ConfigError(`BOT_COUNT tiene que estar entre 1 y 60 (hard cap 60; pediste ${botCount})`);
  }

  const meetX = Math.trunc(num(env.MEET_X, 12, 'MEET_X'));
  const meetY = Math.trunc(num(env.MEET_Y, 10, 'MEET_Y'));
  if (meetX < 0 || meetX >= VENUE.w) {
    throw new ConfigError(`MEET_X fuera del grid de venue (recibí ${meetX}: venue es 24×20, x va de 0 a 23)`);
  }
  if (meetY < 0 || meetY >= VENUE.h) {
    throw new ConfigError(`MEET_Y fuera del grid de venue (recibí ${meetY}: venue es 24×20, y va de 0 a 19)`);
  }

  const gestureMinS = num(env.GESTURE_MIN_S, 45, 'GESTURE_MIN_S');
  const gestureMaxS = num(env.GESTURE_MAX_S, 120, 'GESTURE_MAX_S');
  if (gestureMinS < 1) throw new ConfigError('GESTURE_MIN_S tiene que ser ≥ 1 segundo');
  if (gestureMaxS < gestureMinS) throw new ConfigError('GESTURE_MAX_S tiene que ser ≥ GESTURE_MIN_S');

  const roundSeconds = num(env.ROUND_SECONDS, 50, 'ROUND_SECONDS');
  if (roundSeconds <= 0 || roundSeconds > 58) {
    throw new ConfigError('ROUND_SECONDS tiene que ser > 0 y ≤ 58 (el cron tira cada 60 s: dejale margen, default 50)');
  }

  const enabled = (env.BOTS_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

  const kvUrl = (env.KV_REST_API_URL ?? '').trim() || undefined;
  const kvToken = (env.KV_REST_API_TOKEN ?? '').trim() || undefined;

  const raw = (env.BOTS_CODES ?? '').length > 0 ? env.BOTS_CODES : undefined;
  const url = (env.BOTS_CODES_URL ?? '').trim() || undefined;

  const logLevelRaw = (env.LOG_LEVEL ?? '').trim().toLowerCase();
  const logLevel = (['debug', 'info', 'warn', 'error'] as const).find((l) => l === logLevelRaw) ??
    (env.VERCEL ? 'info' : 'debug');

  return {
    serverUrl,
    wsUrl: `${serverUrl.replace(/^http/, 'ws')}/ws`,
    botCount,
    names: (env.BOT_NAMES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    meetX,
    meetY,
    gestureMinS,
    gestureMaxS,
    roundSeconds,
    staggerMs: 250,
    redeemRetryMs: 15_000,
    enabled,
    kvUrl,
    kvToken,
    cronSecret: (env.CRON_SECRET ?? '').trim() || undefined,
    logLevel,
    codes: { raw, url },
  };
}
