/**
 * Runner de rondas: lo usan el tick del cron (rondas de ROUND_SECONDS) y el modo
 * local persistente (ronda infinita, sin cron). Misma máquina para los dos.
 *
 * Flujo por ronda:
 *  1. Cargar/validar códigos e inicializar el pool en KV.
 *  2. INCR sys:round y escribir el marcador sys:handoff (antes de los hello por token:
 *     es lo que distingue un 4001 propio/esperado de un conflicto real).
 *  3. Cargar estados de bots (o crearlos: nombre/avatar asignados determinísticamente).
 *  4. Arranque escalonado; cada bot hace hello (por token o onboarding completo).
 *  5. Loop de ~1 s: drive (gestos, reintentos de redeem) hasta el deadline.
 *  6. Ceder: persistir + cerrar limpio. La próxima ronda retoma con el mismo token
 *     (el servidor reemplaza el socket viejo y el avatar nunca sale de la sala).
 */

import type { BotConfig } from './config';
import { ConfigError } from './config';
import type { Kv } from './kv';
import { loadCodesRaw, parseCodes, Pool, type PoolStats } from './codes';
import type { Logger } from './logger';
import { resolveNames } from './names';
import { avatarForIndex } from './avatars';
import { Bot, type BotState } from './bot';
import { sleep, pad2 } from './util';
import { pushError } from './status';

export interface RoundOpts {
  /** Milisegundos que vive la ronda conectada antes de ceder (cron: ROUND_SECONDS). */
  deadlineMs?: number;
  /** Corte duro de seguridad (Vercel: por debajo de maxDuration). */
  hardStopMs?: number;
}

export interface RoundSummary {
  ok: true;
  round: number;
  enabled: boolean;
  bots: { total: number; idle: number; redeem: number; goto: number; stopped: number; superseded: number };
  gestos: number;
  pool: PoolStats;
  errores: number;
  tookMs: number;
}

let active: Bot[] = [];

/** Cierre ordenado de lo que esté corriendo (SIGTERM/SIGINT). */
export async function gracefulCedeAll(): Promise<void> {
  for (const b of active) await b.cede();
  active = [];
}

export async function runRound(cfg: BotConfig, kv: Kv, log: Logger, opts: RoundOpts = {}): Promise<RoundSummary> {
  const t0 = Date.now();

  // 1) códigos
  const raw = await loadCodesRaw(cfg);
  const parsed = parseCodes(raw);
  if (parsed.invalid.length > 0) {
    log.warn(`códigos con formato raro (los salteo): ${parsed.invalid.slice(0, 5).join(', ')}${parsed.invalid.length > 5 ? '…' : ''}`);
  }
  if (parsed.valid.length < cfg.botCount) {
    throw new ConfigError(`tenés ${parsed.valid.length} código(s) y pedís ${cfg.botCount} bots — exportá más códigos del editor de Ciberdelia y volvé a intentar`);
  }
  const pool = await Pool.init(kv, parsed.valid);

  // 2) ronda + marcador de handoff
  const round = await kv.incr('sys:round');
  await kv.set('sys:lastTickAt', String(t0));
  await kv.set('sys:handoff', JSON.stringify({ round, at: t0 }));
  log.info(`ronda ${round}: ${cfg.botCount} bots, deadline ${opts.deadlineMs ? `${Math.round(opts.deadlineMs / 1000)} s` : 'infinito (persistente)'}`);

  // 3) estados
  const states = await loadBotStates(cfg, kv);
  const taken = new Set<string>();
  let errores = 0;
  const recordError = (kind: string, msg: string) => {
    errores++;
    log.error(`[${kind}] ${msg}`);
    void pushError(kv, kind, msg).catch(() => {});
  };

  const bots = states.map(
    (st) =>
      new Bot(
        { cfg, kv, pool, log: log.child(`${st.id} ${st.name}`), taken },
        st,
        round,
        { onError: recordError },
      ),
  );
  active = bots;

  // 4) arranque escalonado (sin apretujarse todos en el mismo milisegundo)
  for (const b of bots) {
    void b.start().catch((e) => recordError('start', `${b.id}: falló el arranque: ${(e as Error).message}`));
    await sleep(cfg.staggerMs);
  }

  // 5) loop
  const deadline = opts.deadlineMs === undefined ? Infinity : t0 + opts.deadlineMs;
  const hardStop = opts.hardStopMs === undefined ? Infinity : t0 + opts.hardStopMs;
  let lastBeat = t0;
  while (true) {
    const now = Date.now();
    if (now >= Math.min(deadline, hardStop)) break;
    for (const b of bots) {
      try {
        await b.drive();
      } catch (e) {
        recordError('drive', `${b.id}: error en el loop: ${(e as Error).message}`);
      }
    }
    if (bots.every((b) => b.phase === 'stopped' || b.phase === 'superseded')) {
      log.error('todos los bots frenados: cierro la ronda');
      break;
    }
    // latido para /api/status también en modo persistente (una ronda larga)
    if (now - lastBeat > 30_000) {
      lastBeat = now;
      void kv.set('sys:lastTickAt', String(now)).catch(() => {});
    }
    await sleep(1000);
  }

  // 6) ceder (solo en modo cron; el persistente sigue hasta que lo frenen)
  // las fases se registran ANTES del cede (después todas quedan offline)
  const phases = bots.map((b) => b.phase);
  if (deadline !== Infinity) {
    for (const b of bots) await b.cede();
  }
  const summary: RoundSummary = {
    ok: true,
    round,
    enabled: cfg.enabled,
    bots: {
      total: bots.length,
      idle: phases.filter((p) => p === 'idle' || p === 'offline').length,
      redeem: phases.filter((p) => p === 'redeem').length,
      goto: phases.filter((p) => p === 'goto' || p === 'hello').length,
      stopped: phases.filter((p) => p === 'stopped').length,
      superseded: phases.filter((p) => p === 'superseded').length,
    },
    gestos: bots.reduce((s, b) => s + b.gestures, 0),
    pool: await pool.stats(),
    errores,
    tookMs: Date.now() - t0,
  };
  try {
    await kv.set('sys:summary', JSON.stringify(summary));
  } catch {
    /* el resumen es best-effort */
  }
  active = [];
  return summary;
}

/** Lee (o crea) los estados bot-01…bot-NN en KV (1 MGET batcheado). Nombres/avatares estables por id. */
export async function loadBotStates(cfg: BotConfig, kv: Kv): Promise<BotState[]> {
  const names = resolveNames(cfg.names, cfg.botCount);
  const out: BotState[] = [];
  const ids = Array.from({ length: cfg.botCount }, (_, i) => `bot:bot-${pad2(i + 1)}`);
  const values = await kv.mget(ids);
  for (let i = 0; i < cfg.botCount; i++) {
    const id = `bot-${pad2(i + 1)}`;
    let st: BotState | null = null;
    const raw = values[i];
    if (raw) {
      try {
        st = JSON.parse(raw) as BotState;
      } catch {
        /* lo trato como nuevo */
      }
    }
    if (!st || typeof st.id !== 'string' || typeof st.index !== 'number') {
      st = {
        id,
        index: i,
        name: names[i],
        nameBase: names[i],
        avatarId: avatarForIndex(i),
        deviceId: `${id}-v1`,
        createdAt: Date.now(),
        round: 0,
      };
      try {
        await kv.set(`bot:${id}`, JSON.stringify(st));
      } catch {
        /* el próximo tick lo reintenta */
      }
    } else {
      if (!st.nameBase) st.nameBase = st.name;
      if (st.redeemAttempts === undefined) st.redeemAttempts = 0;
      // cooldown vencido → limpiar el error y reintentar esta ronda
      if (st.error && st.cooldownUntil && Date.now() > st.cooldownUntil) {
        st.error = undefined;
        st.cooldownUntil = undefined;
        st.redeemAttempts = 0;
      }
    }
    out.push(st);
  }
  return out;
}
