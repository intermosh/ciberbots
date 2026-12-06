import { test, expect, describe } from 'vitest';
import * as P from '../lib/protocol';
import { loadConfig, ConfigError, VENUE } from '../lib/config';
import { meetingTarget, neighborCandidates } from '../lib/ring';
import { resolveNames, CURATED_NAMES, nameVariants } from '../lib/names';
import { avatarForIndex } from '../lib/avatars';

describe('envelope {t, d} y los 4 tipos permitidos', () => {
  test('hello sin profile: exactamente protocol/token/deviceId, sin campos de más', () => {
    const f = P.helloFrame({ token: 'x'.repeat(48), deviceId: 'bot-01-v1' });
    const parsed = JSON.parse(JSON.stringify(f));
    expect(parsed).toEqual({
      t: 'session.hello',
      d: { protocol: 1, token: 'x'.repeat(48), deviceId: 'bot-01-v1' },
    });
  });

  test('hello de onboarding incluye profile {name, avatarId}', () => {
    const f = P.helloFrame({
      token: 'tok',
      deviceId: 'bot-03-v1',
      profile: { name: 'Mili', avatarId: 'luna' },
    });
    expect(JSON.parse(JSON.stringify(f))).toEqual({
      t: 'session.hello',
      d: {
        protocol: 1,
        token: 'tok',
        deviceId: 'bot-03-v1',
        profile: { name: 'Mili', avatarId: 'luna' },
      },
    });
  });

  test('code.redeem / move.goto / bubble.send: exactos, enteros en goto', () => {
    expect(P.redeemFrame('FIESTA-AA11-BB22')).toEqual({ t: 'code.redeem', d: { code: 'FIESTA-AA11-BB22' } });
    expect(P.gotoFrame(12.7, 10.2)).toEqual({ t: 'move.goto', d: { x: 12, y: 10 } });
    expect(P.bubbleFrame('🎉')).toEqual({ t: 'bubble.send', d: { emoji: '🎉' } });
  });

  test('todo frame del cliente ≤ 4096 bytes y de los 4 tipos', () => {
    const frames = [
      P.helloFrame({
        token: P.genToken(),
        deviceId: 'bot-12-v1',
        profile: { name: 'Bautista', avatarId: 'rori-tee-esmeralda' },
      }),
      P.redeemFrame('FIESTA-AA11-BB22'),
      P.gotoFrame(23, 19),
      P.bubbleFrame('🙌'),
    ];
    for (const f of frames) {
      expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThanOrEqual(4096);
      expect(P.CLIENT_TYPES).toContain(f.t);
    }
  });
});

describe('identidad y máscaras (no loguear completo)', () => {
  test('token generado: 20-64 chars de [A-Za-z0-9-]', () => {
    for (let i = 0; i < 30; i++) {
      const t = P.genToken();
      expect(P.isValidToken(t)).toBe(true);
      expect(t.length).toBe(48);
    }
  });
  test('maskToken: 6 chars + …', () => {
    expect(P.maskToken('abcdefghij')).toBe('abcdef…');
    expect(P.maskToken(undefined)).toBeTruthy();
  });
  test('maskCode: FIESTA-…-34', () => {
    expect(P.maskCode('FIESTA-ABCD-1234')).toBe('FIESTA-…-34');
    expect(P.maskCode('ABCD-1234')).toBe('ABCD-…-34');
  });
});

describe('emojis permitidos', () => {
  test('lista exacta de 20', () => {
    expect(P.EMOJIS).toHaveLength(20);
    expect(new Set(P.EMOJIS).size).toBe(20);
  });
  test('pickEmoji siempre está en la lista; los frecuentes pesan más', () => {
    let hot = 0;
    let cold = 0;
    const N = 4000;
    for (let i = 0; i < N; i++) {
      const e = P.pickEmoji();
      expect(P.EMOJIS).toContain(e);
      if (e === '🔥') hot++;
      if (e === '😎') cold++;
    }
    expect(hot).toBeGreaterThan(cold * 2); // peso 9 vs 3
  });
});

describe('avatares', () => {
  test('40 válidos, únicos; hasta 40 bots sin repetir', () => {
    expect(P.AVATARS).toHaveLength(40);
    expect(new Set(P.AVATARS).size).toBe(40);
    const first40 = Array.from({ length: 40 }, (_, i) => avatarForIndex(i));
    expect(new Set(first40).size).toBe(40);
  });
});

describe('clasificación de frames del servidor (tolerante)', () => {
  test('estados conocidos', () => {
    expect(P.classify('session.state', { userId: 'u-1' }).kind).toBe('session.state');
    expect(P.classify('room.state', {}).kind).toBe('room.state');
    expect(P.classify('room.patch', {}).kind).toBe('room.patch');
    expect(P.classify('code.ok', { role: 'invitado' }).kind).toBe('code.ok');
  });
  test('errores con d.code, d.error y t=error', () => {
    expect(P.classify('error', { code: 'bad_code' }).error).toBe('bad_code');
    expect(P.classify('error', { error: 'code_full' }).error).toBe('code_full');
    expect(P.classify('error', { err: 'bad_name' }).error).toBe('bad_name');
  });
  test('error con t=bad_code directo', () => {
    const c = P.classify('bad_code', {});
    expect(c.kind).toBe('error');
    expect(c.error).toBe('bad_code');
  });
  test('desconocido no explota', () => {
    expect(P.classify('nose.quees', {}).kind).toBe('unknown');
  });
  test('extractSelfPos: encuentra la posición propia en room frames', () => {
    const d = { users: [{ id: 'otro', x: 1, y: 1 }, { id: 'u-9', x: 4, y: 5 }] };
    expect(P.extractSelfPos(d, 'u-9')).toEqual({ x: 4, y: 5 });
    expect(P.extractSelfPos(d, 'u-1')).toBeUndefined();
    expect(P.extractSelfPos({ me: { id: 'u-9', x: 7, y: 8 } }, 'u-9')).toEqual({ x: 7, y: 8 });
  });
});

describe('config', () => {
  const baseEnv = { SERVER_URL: 'https://fiesta.ejemplo.com' };
  test('defaults correctos y wsUrl derivada', () => {
    const c = loadConfig(baseEnv);
    expect(c.wsUrl).toBe('wss://fiesta.ejemplo.com/ws');
    expect(c.botCount).toBe(12);
    expect([c.meetX, c.meetY]).toEqual([12, 10]);
    expect([c.gestureMinS, c.gestureMaxS]).toEqual([45, 120]);
    expect(c.roundSeconds).toBe(50);
    expect(c.enabled).toBe(true);
    expect(VENUE).toEqual({ w: 24, h: 20 });
  });
  test('SERVER_URL falta o malformada', () => {
    expect(() => loadConfig({} as Record<string, string>)).toThrow(ConfigError);
    expect(() => loadConfig({ SERVER_URL: 'ftp://x' })).toThrow(/http/);
  });
  test('BOT_COUNT 1–60', () => {
    expect(() => loadConfig({ ...baseEnv, BOT_COUNT: '61' })).toThrow(/60/);
    expect(() => loadConfig({ ...baseEnv, BOT_COUNT: '0' })).toThrow(/BOT_COUNT/);
    expect(loadConfig({ ...baseEnv, BOT_COUNT: '3' }).botCount).toBe(3);
  });
  test('MEET dentro de 24×20', () => {
    expect(() => loadConfig({ ...baseEnv, MEET_X: '24' })).toThrow(/MEET_X/);
    expect(() => loadConfig({ ...baseEnv, MEET_Y: '20' })).toThrow(/MEET_Y/);
    expect(() => loadConfig({ ...baseEnv, MEET_X: '-1' })).toThrow(/MEET_X/);
  });
  test('gestos y ronda', () => {
    expect(() => loadConfig({ ...baseEnv, GESTURE_MAX_S: '30', GESTURE_MIN_S: '45' })).toThrow(/GESTURE/);
    expect(() => loadConfig({ ...baseEnv, ROUND_SECONDS: '59' })).toThrow(/ROUND_SECONDS/);
    expect(loadConfig({ ...baseEnv, BOTS_ENABLED: 'false' }).enabled).toBe(false);
  });
});

describe('anillo del punto de encuentro', () => {
  test('índice 0 exacto; todo dentro del grid; radios 1–3', () => {
    expect(meetingTarget(0, 12, 10, 7)).toEqual({ x: 12, y: 10 });
    for (let i = 0; i < 60; i++) {
      for (const seed of [0, 123, 987654]) {
        const t = meetingTarget(i, 12, 10, seed);
        expect(t.x).toBeGreaterThanOrEqual(0);
        expect(t.x).toBeLessThanOrEqual(23);
        expect(t.y).toBeGreaterThanOrEqual(0);
        expect(t.y).toBeLessThanOrEqual(19);
        if (i > 0) {
          const dist = Math.hypot(t.x - 12, t.y - 10);
          expect(dist).toBeGreaterThanOrEqual(0.5); // no apilados en el centro
          expect(dist).toBeLessThanOrEqual(4.25); // radio de anillo ≤ 3 (esquinas hasta ~4.2)
        }
      }
    }
  });
  test('vecinos: anillos crecientes, sin el centro, dentro del grid', () => {
    const n = neighborCandidates({ x: 12, y: 10 });
    expect(n.length).toBeGreaterThan(8);
    expect(n.some((t) => t.x === 12 && t.y === 10)).toBe(false);
    expect(new Set(n.map((t) => `${t.x},${t.y}`)).size).toBe(n.length);
    for (const t of n) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThanOrEqual(23);
      expect(t.y).toBeLessThanOrEqual(19);
    }
    // en la esquina el clamp mantiene todo adentro
    for (const t of neighborCandidates({ x: 0, y: 0 })) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('nombres', () => {
  test('lista curada: ≥ 48, únicos, 2–16 chars', () => {
    expect(CURATED_NAMES.length).toBeGreaterThanOrEqual(48);
    expect(new Set(CURATED_NAMES).size).toBe(CURATED_NAMES.length);
    for (const n of CURATED_NAMES) {
      expect(n.length).toBeGreaterThanOrEqual(2);
      expect(n.length).toBeLessThanOrEqual(16);
    }
  });
  test('resolveNames: el env manda; lo que falta se genera único', () => {
    const ns = resolveNames(['Zoe'], 5);
    expect(ns[0]).toBe('Zoe');
    expect(new Set(ns).size).toBe(5);
    for (const n of ns) {
      expect(n.length).toBeGreaterThanOrEqual(2);
      expect(n.length).toBeLessThanOrEqual(16);
    }
    const ns60 = resolveNames([], 60);
    expect(ns60).toHaveLength(60);
    expect(new Set(ns60).size).toBe(60);
  });
  test('variantes ante bad_name: 5 intentos', () => {
    expect(nameVariants('Mili')).toEqual(['Mili', 'Mili_', 'Mili2', 'Mili3', 'Mili4']);
  });
});
