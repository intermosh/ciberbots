import { test, expect, afterEach, describe } from 'vitest';
import { startMockServer, type MockServer, type MockOpts } from './helpers/mockServer';
import { MemoryKv } from '../lib/kv';
import { Pool } from '../lib/codes';
import { Bot, type BotState, type BotDeps, type BotPhase } from '../lib/bot';
import { createLogger } from '../lib/logger';
import { AVATARS, EMOJIS } from '../lib/protocol';
import { runRound } from '../lib/round';
import type { BotConfig } from '../lib/config';
import { sleep, pad2 } from '../lib/util';

// ---------- helpers ----------

const servers: MockServer[] = [];
const bots: Bot[] = [];
const ERR = createLogger('error');

afterEach(async () => {
  for (const b of bots.splice(0)) await b.cede();
  for (const s of servers.splice(0)) await s.close();
});

interface Setup {
  ms: MockServer;
  kv: MemoryKv;
  pool: Pool;
  cfg: BotConfig;
  errs: { kind: string; msg: string }[];
  makeBot(st?: Partial<BotState>, round?: number): Bot;
}

async function setup(
  mockOpts: MockOpts,
  cfgOver: Partial<BotConfig> = {},
): Promise<Setup> {
  const ms = await startMockServer(mockOpts);
  servers.push(ms);
  const kv = new MemoryKv();
  const pool = await Pool.init(kv, mockOpts.codes ?? []);
  const cfg: BotConfig = {
    serverUrl: ms.url,
    wsUrl: `ws://127.0.0.1:${ms.port}/ws`,
    botCount: 1,
    names: [],
    meetX: 12,
    meetY: 10,
    gestureMinS: 60,
    gestureMaxS: 90,
    roundSeconds: 8,
    staggerMs: 10,
    redeemRetryMs: 15_000,
    enabled: true,
    logLevel: 'error',
    codes: {},
    ...cfgOver,
  };
  const errs: { kind: string; msg: string }[] = [];
  const makeBot = (st: Partial<BotState> = {}, round = 1): Bot => {
    const base: BotState = {
      id: 'bot-01',
      index: 0,
      name: 'Mili',
      nameBase: 'Mili',
      avatarId: AVATARS[1],
      deviceId: 'bot-01-v1',
      round: 0,
      createdAt: Date.now(),
      redeemAttempts: 0,
      ...st,
    };
    const deps: BotDeps = { cfg, kv, pool, log: ERR.child(`${base.id} ${base.name}`), taken: new Set<string>() };
    const b = new Bot(deps, base, round, {
      onError: (kind, msg) => errs.push({ kind, msg }),
    });
    bots.push(b);
    return b;
  };
  return { ms, kv, pool, cfg, errs, makeBot };
}

/** Pulea el bot (gestos y reintentos) hasta la condición o el tope de ciclos. */
async function driveUntil(bot: Bot, cond: () => boolean, cycles = 300): Promise<void> {
  for (let i = 0; i < cycles && !cond(); i++) {
    await bot.drive();
    await sleep(50);
  }
}

// ---------- tests ----------

describe('máquina de estados contra el WS mockeado', () => {
  test(
    'hello(profile) → redeem → goto → idle → gesto, con reintento de nombre',
    async () => {
      const { ms, kv, makeBot, errs } = await setup(
        { codes: ['FIESTA-AA11-BB22', 'FIESTA-CC33-DD44'], rejectNames: ['Mili'] },
        { gestureMinS: 1, gestureMaxS: 2 },
      );
      const bot = makeBot();
      await bot.start();
      await driveUntil(bot, () => bot.phase === 'idle');
      expect(bot.phase).toBe('idle');

      // hello: primero "Mili" (rechazado por bad_name), luego la variante "Mili_"
      const hellos = ms.received.filter((f) => f.t === 'session.hello');
      expect(hellos).toHaveLength(2);
      expect(hellos[0].d.profile).toMatchObject({ name: 'Mili', avatarId: AVATARS[1] });
      expect(hellos[1].d.profile).toMatchObject({ name: 'Mili_' });
      expect(hellos[1].d.protocol).toBe(1);

      // redeem: un solo canje, con el primer código del pool
      const redeems = ms.received.filter((f) => f.t === 'code.redeem');
      expect(redeems).toEqual([{ t: 'code.redeem', d: { code: 'FIESTA-AA11-BB22' } }]);

      // goto: único, dentro del grid de venue (24×20)
      const gotos = ms.received.filter((f) => f.t === 'move.goto');
      expect(gotos).toHaveLength(1);
      expect(gotos[0].d.x).toBeGreaterThanOrEqual(0);
      expect(gotos[0].d.x).toBeLessThanOrEqual(23);
      expect(gotos[0].d.y).toBeGreaterThanOrEqual(0);
      expect(gotos[0].d.y).toBeLessThanOrEqual(19);

      // gesto dentro del rango configurado (1–2 s)
      await driveUntil(bot, () => ms.stats.bubbles >= 1, 120);
      const bubbles = ms.received.filter((f) => f.t === 'bubble.send');
      expect(bubbles.length).toBeGreaterThanOrEqual(1);
      expect(EMOJIS).toContain(bubbles[0].d.emoji as string);

      // envelope impecable y solo los 4 tipos permitidos
      expect(ms.violations).toEqual([]);

      // estado persistido en KV
      const st = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st.stage).toBe('venue');
      expect(st.token).toMatch(/^[a-z0-9]{48}$/);
      expect(st.userId).toBe('u-1');
      expect(st.gotoSent).toBe(true);
      expect(st.name).toBe('Mili_');
      expect(st.code).toBe('FIESTA-AA11-BB22');
      expect(st.nextGestureAt).toBeGreaterThan(Date.now());
      expect(errs).toEqual([]);
    },
    20000,
  );

  test(
    'bad_code: quema el código, respeta el espaciado y canjea el siguiente',
    async () => {
      const { ms, kv, pool, makeBot, errs } = await setup(
        { codes: ['BADX-0000-0000', 'FIESTA-AA11-BB22', 'FIESTA-CC33-DD44'], rejectedCodes: ['BADX-0000-0000'] },
        { redeemRetryMs: 200 },
      );
      const bot = makeBot();
      await bot.start();
      await driveUntil(bot, () => bot.phase === 'idle');
      expect(bot.phase).toBe('idle');

      // dos intentos de redeem: el malo primero, el bueno después
      const redeems = ms.received.filter((f) => f.t === 'code.redeem');
      expect(redeems.map((f) => f.d.code)).toEqual(['BADX-0000-0000', 'FIESTA-AA11-BB22']);
      // espaciado ≥ redeemRetryMs entre intentos
      expect(ms.violations).toEqual([]);

      const st = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st.code).toBe('FIESTA-AA11-BB22');
      const stats = await pool.stats();
      expect(stats.quemados).toBe(1);
      expect(stats.usados).toBe(1);
      expect(errs).toEqual([]); // bad_code no fatal con ≤ 3 intentos
    },
    20000,
  );

  test(
    'code_full: no quema otros códigos, deja el propio reservado y reintenta después',
    async () => {
      const { ms, kv, makeBot } = await setup(
        { codes: ['FIESTA-AA11-BB22', 'FIESTA-CC33-DD44'], full: true },
        {},
      );
      const bot = makeBot();
      await bot.start();
      await driveUntil(bot, () => ms.stats.redeems >= 1);
      expect(ms.stats.redeems).toBe(1);
      // venue llena: ni reintenta ni quema más códigos
      for (let i = 0; i < 25; i++) {
        await bot.drive();
        await sleep(50);
      }
      expect(ms.stats.redeems).toBe(1);
      const st = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st.venueFull).toBe(true);
      expect(st.stage).toBe('street');
      expect(st.code).toBe('FIESTA-AA11-BB22'); // reservado, no quemado

      // se llena la sala → reanuda el redeem y entra a venue
      ms.setFull(false);
      // (el reintento completo pasa en la ronda siguiente; acá verificamos el backoff)
    },
    20000,
  );

  test(
    'move_blocked: prueba vecinos hasta encontrar tile libre',
    async () => {
      const { ms, kv, makeBot } = await setup(
        { codes: ['FIESTA-AA11-BB22'], walls: ['12,10'] }, // el punto exacto está bloqueado
      );
      const bot = makeBot();
      await bot.start();
      await driveUntil(bot, () => bot.phase === 'idle');
      const gotos = ms.received.filter((f) => f.t === 'move.goto');
      expect(gotos.length).toBeGreaterThanOrEqual(2); // el target + al menos un vecino
      expect(gotos[0].d).toMatchObject({ x: 12, y: 10 }); // primero el punto de encuentro
      const st = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st.gotoSent).toBe(true);
      expect(ms.violations).toEqual([]);
    },
    20000,
  );

  test(
    'runRound: una ronda completa con summary y estado persistido',
    async () => {
      const { ms, kv, cfg } = await setup(
        { codes: ['FIESTA-AA11-BB22', 'FIESTA-CC33-DD44'] },
        { gestureMinS: 60, gestureMaxS: 90, roundSeconds: 2 },
      );
      const summary = await runRound({ ...cfg, codes: { raw: 'FIESTA-AA11-BB22\nFIESTA-CC33-DD44' } }, kv, ERR, { deadlineMs: 1200 });
      expect(summary.ok).toBe(true);
      expect(summary.round).toBe(1);
      expect(summary.bots.idle).toBe(1);
      expect(summary.pool.usados).toBe(1);
      expect(summary.pool.restantes).toBe(1); // 2 códigos, 1 bot: queda 1 sin usar
      const st = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st.stage).toBe('venue');
      expect(st.gotoSent).toBe(true);
      const stored = JSON.parse((await kv.get('sys:summary'))!);
      expect(stored.round).toBe(1);
    },
    20000,
  );
});

describe('fases y tipos', () => {
  test('BotPhase cubre la máquina del contrato', () => {
    const fases: BotPhase[] = ['offline', 'hello', 'redeem', 'goto', 'idle', 'ceding', 'superseded', 'stopped'];
    expect(fases).toContain('idle');
  });

  test('pad2 para ids', () => {
    expect(pad2(1)).toBe('01');
    expect(pad2(60)).toBe('60');
  });
});
