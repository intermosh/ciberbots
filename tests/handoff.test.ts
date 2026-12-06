import { test, expect, afterEach, describe } from 'vitest';
import { startMockServer, type MockServer, type MockOpts } from './helpers/mockServer';
import { MemoryKv } from '../lib/kv';
import { Pool } from '../lib/codes';
import { Bot, type BotState, type BotDeps } from '../lib/bot';
import { createLogger } from '../lib/logger';
import { AVATARS } from '../lib/protocol';
import { runRound } from '../lib/round';
import type { BotConfig } from '../lib/config';
import { sleep } from '../lib/util';

const servers: MockServer[] = [];
const bots: Bot[] = [];
const ERR = createLogger('error');

afterEach(async () => {
  for (const b of bots.splice(0)) await b.cede();
  for (const s of servers.splice(0)) await s.close();
});

async function setup(mockOpts: MockOpts, cfgOver: Partial<BotConfig> = {}) {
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
    gestureMaxS: 90, // lejos: en el test no tiene que disparar ningún gesto
    roundSeconds: 8,
    staggerMs: 10,
    redeemRetryMs: 15_000,
    enabled: true,
    logLevel: 'error',
    codes: {},
    ...cfgOver,
  };
  const errs: { kind: string; msg: string }[] = [];
  const makeBot = (st: BotState, round: number): Bot => {
    const deps: BotDeps = { cfg, kv, pool, log: ERR.child(`${st.id} ${st.name}`), taken: new Set<string>() };
    const b = new Bot(deps, st, round, { onError: (kind, msg) => errs.push({ kind, msg }) });
    bots.push(b);
    return b;
  };
  return { ms, kv, pool, cfg, errs, makeBot };
}

function freshSt(): BotState {
  return {
    id: 'bot-01',
    index: 0,
    name: 'Juana',
    nameBase: 'Juana',
    avatarId: AVATARS[3],
    deviceId: 'bot-01-v1',
    round: 0,
    createdAt: Date.now(),
    redeemAttempts: 0,
  };
}

async function driveUntilIdle(bot: Bot): Promise<void> {
  for (let i = 0; i < 200 && bot.phase !== 'idle'; i++) {
    await bot.drive();
    await sleep(50);
  }
}

describe('handoff por token (rondas solapadas)', () => {
  test(
    'segundo hello con el mismo token reemplaza el socket y conserva nextGestureAt',
    async () => {
      const { ms, kv, errs, makeBot } = await setup({ codes: ['FIESTA-AA11-BB22'] });

      // ronda 1: onboarding completo
      const bot1 = makeBot(freshSt(), 1);
      await bot1.start();
      await driveUntilIdle(bot1);
      expect(bot1.phase).toBe('idle');
      expect(ms.stats.redeems).toBe(1);

      const st1 = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      const F = st1.nextGestureAt as number;
      const token = st1.token as string;
      expect(F).toBeGreaterThan(Date.now());

      // ronda 2: marcador de handoff (como lo escribe runRound) + mismo estado persistido
      await kv.set('sys:handoff', JSON.stringify({ round: 2, at: Date.now() }));
      const bot2 = makeBot({ ...st1 }, 2);
      await bot2.start();
      await driveUntilIdle(bot2);
      expect(bot2.phase).toBe('idle');

      // el socket viejo recibió 4001 y lo trató como handoff propio: en silencio
      expect(bot1.phase).toBe('superseded');

      // NO hubo redeem nuevo (un código = un bot) ni profile en el segundo hello
      expect(ms.stats.redeems).toBe(1);
      const hellos = ms.received.filter((f) => f.t === 'session.hello');
      expect(hellos).toHaveLength(2);
      expect(hellos[1].d.profile).toBeUndefined();
      expect(hellos[1].d.token).toBe(token);

      // el nextGestureAt previo se mantiene (no se resetea al reconectar)
      const st2 = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st2.nextGestureAt).toBe(F);

      // cero errores y cero violaciones de protocolo
      expect(errs).toEqual([]);
      expect(ms.violations).toEqual([]);
    },
    20000,
  );

  test(
    '4001 fuera de handoff: frena el bot y alerta (token duplicado/comprometido)',
    async () => {
      const { ms, kv, errs, makeBot } = await setup({ codes: ['FIESTA-AA11-BB22'] });

      const bot1 = makeBot(freshSt(), 1);
      await bot1.start();
      await driveUntilIdle(bot1);
      expect(bot1.phase).toBe('idle');
      const st1 = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;

      // marcador de la MISMA ronda (nadie nuestro más nuevo): el kick no es un handoff propio
      await kv.set('sys:handoff', JSON.stringify({ round: 1, at: Date.now() }));
      ms.kickToken(st1.token!);

      for (let i = 0; i < 60 && bot1.phase !== 'stopped'; i++) {
        await bot1.drive();
        await sleep(50);
      }
      expect(bot1.phase).toBe('stopped');

      const st2 = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st2.error?.kind).toBe('token_conflict');
      // alerta visible para /api/status
      expect(errs.some((e) => e.kind === 'token_conflict')).toBe(true);

      // no pelea el token: no reconecta
      const hellos = ms.received.filter((f) => f.t === 'session.hello');
      expect(hellos).toHaveLength(1);
      expect(ms.stats.redeems).toBe(1); // tampoco quema otro código
    },
    20000,
  );

  test(
    'dos rondas de runRound seguidas: reusan tokens, no queman códigos de más',
    async () => {
      const { ms, kv, cfg } = await setup(
        { codes: ['FIESTA-AA11-BB22'] },
        { roundSeconds: 2 },
      );
      const s1 = await runRound({ ...cfg, codes: { raw: 'FIESTA-AA11-BB22' } }, kv, ERR, { deadlineMs: 1000 });
      expect(s1.round).toBe(1);
      expect(s1.bots.idle).toBe(1);
      const st1 = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;

      const s2 = await runRound({ ...cfg, codes: { raw: 'FIESTA-AA11-BB22' } }, kv, ERR, { deadlineMs: 1000 });
      expect(s2.round).toBe(2);
      expect(ms.stats.redeems).toBe(1); // mismo código, una sola vez
      expect(ms.stats.hellos).toBe(2); // un hello por ronda
      const st2 = JSON.parse((await kv.get('bot:bot-01'))!) as BotState;
      expect(st2.token).toBe(st1.token);
      expect(st2.nextGestureAt).toBe(st1.nextGestureAt);

      const summary = JSON.parse((await kv.get('sys:summary'))!);
      expect(summary.round).toBe(2);
      expect(ms.violations).toEqual([]);
    },
    20000,
  );
});
