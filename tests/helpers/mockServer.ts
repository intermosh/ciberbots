/**
 * Mock del servidor Ciberdelia (contrato técnico v0.9.9) para tests y pruebas locales.
 *
 * Comportamiento fiel al contrato:
 * - hello con token conocido → cierra el socket viejo con 4001 (handoff) y retoma sesión.
 * - hello con profile nuevo → sesión guest en street (valida name 2-16, avatar de la lista).
 * - hello sin profile con token desconocido → error bad_token.
 * - code.redeem → code.ok {role, stage:"venue", pos} + room.state/room.patch; o bad_code / code_full.
 * - move.goto → room.patch con la posición final (o move_blocked / move_too_far según config).
 * - bubble.send → broadcast a toda la sala (o bad_message si el emoji no está en la lista).
 * - ping WS cada 15 s (el cliente de `ws` responde pong solo, como exige el contrato).
 *
 * Además valida del lado del server: envelope {t,d} exacto, solo los 4 tipos permitidos,
 * frames ≤ 4096 bytes. Las violaciones quedan en `violations`.
 */

import { WebSocketServer, WebSocket } from 'ws';
import { AVATARS, EMOJIS, CLIENT_TYPES, isValidName } from '../../lib/protocol';

export interface MockOpts {
  /** 0 = puerto efímero (tests). Default 0. */
  port?: number;
  codes?: string[];
  rejectNames?: string[];
  rejectedCodes?: string[];
  venueCapacity?: number;
  full?: boolean;
  /** Tiles "x,y" que devuelven move_blocked (para probar fallback de vecinos). */
  walls?: string[];
  log?: (t: string, d: unknown) => void;
}

interface Session {
  sock: WebSocket;
  userId: string;
  name: string;
  avatarId: string;
  stage: 'street' | 'venue';
  token: string;
  pos?: { x: number; y: number };
}

export interface MockServer {
  port: number;
  url: string;
  received: { t: string; d: Record<string, unknown> }[];
  violations: string[];
  sessions: Map<string, Session>;
  stats: { hellos: number; redeems: number; gotos: number; bubbles: number; errors: number };
  setFull(v: boolean): void;
  kickToken(token: string): void;
  close(): Promise<void>;
}

export function startMockServer(opts: MockOpts = {}): Promise<MockServer> {
  const codes = opts.codes ?? [];
  const used = new Set<string>();
  let full = opts.full ?? false;
  const capacity = opts.venueCapacity ?? 150;

  const sessions = new Map<string, Session>();
  const sockToToken = new Map<WebSocket, string>();
  const usersByName = new Map<string, string>();
  let userSeq = 0;

  const received: { t: string; d: Record<string, unknown> }[] = [];
  const violations: string[] = [];
  const stats = { hellos: 0, redeems: 0, gotos: 0, bubbles: 0, errors: 0 };

  const wss = new WebSocketServer({ port: opts.port ?? 0 });

  const send = (sock: WebSocket, t: string, d: Record<string, unknown> = {}) => {
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ t, d }));
  };
  const sessionOf = (sock: WebSocket): Session | undefined => sessions.get(sockToToken.get(sock) ?? '');
  const selfUser = (s: Session) => ({ id: s.userId, x: s.pos?.x ?? 0, y: s.pos?.y ?? 0 });

  function handleFrame(sock: WebSocket, f: { t: string; d?: Record<string, unknown> }): void {
    const d = f.d ?? {};
    switch (f.t) {
      case 'session.hello': {
        stats.hellos++;
        const token = typeof d.token === 'string' ? d.token : '';
        if (!token) {
          send(sock, 'error', { code: 'bad_token' });
          stats.errors++;
          return;
        }
        const prev = sessions.get(token);
        if (prev && prev.sock !== sock) {
          // handoff: el socket viejo recibe 4001, el avatar nunca sale de la sala
          try {
            prev.sock.close(4001, 'sesión reemplazada');
          } catch {
            /* ya cerrado */
          }
        }
        if (!prev) {
          const profile = d.profile as { name?: unknown; avatarId?: unknown } | undefined;
          if (!profile) {
            send(sock, 'error', { code: 'bad_token' });
            stats.errors++;
            return;
          }
          const name = String(profile.name ?? '');
          const avatarId = String(profile.avatarId ?? '');
          const nameTaken = usersByName.has(name) && usersByName.get(name) !== token;
          if (!isValidName(name) || (opts.rejectNames ?? []).includes(name) || nameTaken) {
            send(sock, 'error', { code: 'bad_name' });
            stats.errors++;
            return;
          }
          if (!AVATARS.includes(avatarId)) {
            send(sock, 'error', { code: 'bad_avatar' });
            stats.errors++;
            return;
          }
          const s: Session = { sock, userId: `u-${++userSeq}`, name, avatarId, stage: 'street', token };
          sessions.set(token, s);
          usersByName.set(name, token);
        }
        const s = sessions.get(token)!;
        s.sock = sock;
        sockToToken.set(sock, token);
        send(sock, 'session.state', { userId: s.userId, stage: s.stage, role: s.stage === 'venue' ? 'invitado' : 'guest' });
        send(sock, 'audio.state', { on: true });
        send(sock, 'room.state', { stage: s.stage, users: s.stage === 'venue' ? [selfUser(s)] : [] });
        send(sock, 'wall.state', { items: [] });
        return;
      }
      case 'code.redeem': {
        stats.redeems++;
        const s = sessionOf(sock);
        if (!s) {
          send(sock, 'error', { code: 'bad_token' });
          stats.errors++;
          return;
        }
        const code = String(d.code ?? '');
        const venueSessions = [...sessions.values()].filter((x) => x.stage === 'venue').length;
        if (full || venueSessions >= capacity) {
          send(sock, 'error', { code: 'code_full' });
          stats.errors++;
          return;
        }
        if (!codes.includes(code) || used.has(code) || (opts.rejectedCodes ?? []).includes(code)) {
          used.add(code); // bad_code = inválido o ya usado → quemado
          send(sock, 'error', { code: 'bad_code' });
          stats.errors++;
          return;
        }
        used.add(code);
        s.stage = 'venue';
        s.pos = { x: 2, y: 2 };
        send(sock, 'code.ok', { role: 'invitado', stage: 'venue', pos: s.pos });
        send(sock, 'room.state', { stage: 'venue', users: [selfUser(s)] });
        send(sock, 'room.patch', { users: [selfUser(s)] });
        return;
      }
      case 'move.goto': {
        stats.gotos++;
        const s = sessionOf(sock);
        if (!s) return;
        const x = Number(d.x);
        const y = Number(d.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 23 || y < 0 || y > 19) {
          send(sock, 'error', { code: 'move_too_far' });
          stats.errors++;
          return;
        }
        if ((opts.walls ?? []).includes(`${x},${y}`)) {
          send(sock, 'error', { code: 'move_blocked' });
          stats.errors++;
          return;
        }
        s.pos = { x, y };
        send(sock, 'room.patch', { users: [selfUser(s)] });
        return;
      }
      case 'bubble.send': {
        stats.bubbles++;
        const s = sessionOf(sock);
        if (!s) return;
        const emoji = String(d.emoji ?? '');
        if (!EMOJIS.includes(emoji)) {
          send(sock, 'error', { code: 'bad_message' });
          stats.errors++;
          return;
        }
        for (const x of sessions.values()) send(x.sock, 'bubble', { userId: s.userId, emoji });
        return;
      }
      default:
        violations.push(`tipo no permitido: ${f.t}`);
    }
  }

  wss.on('connection', (sock) => {
    sock.on('message', (raw: WebSocket.RawData) => {
      const txt = raw.toString();
      let f: { t?: unknown; d?: unknown };
      try {
        f = JSON.parse(txt);
      } catch {
        violations.push(`frame no-JSON: ${txt.slice(0, 40)}`);
        return;
      }
      const extraKeys = Object.keys(f).filter((k) => k !== 't' && k !== 'd');
      if (typeof f.t !== 'string' || typeof f.d !== 'object' || f.d === null || extraKeys.length > 0) {
        violations.push(`envelope inválido: ${txt.slice(0, 80)}`);
      }
      if (typeof f.t === 'string' && !CLIENT_TYPES.includes(f.t as (typeof CLIENT_TYPES)[number])) {
        violations.push(`tipo no permitido: ${f.t}`);
      }
      if (Buffer.byteLength(txt) > 4096) violations.push('frame de más de 4096 bytes');
      const frame = { t: f.t as string, d: (f.d ?? {}) as Record<string, unknown> };
      received.push(frame);
      opts.log?.(frame.t, frame.d);
      handleFrame(sock, frame);
    });
  });

  // heartbeat del servidor cada 15 s (como el real)
  const pinger = setInterval(() => {
    for (const c of wss.clients) {
      if (c.readyState === WebSocket.OPEN) c.ping();
    }
  }, 15_000);

  return new Promise((resolve) => {
    wss.on('listening', () => {
      const port = (wss.address() as { port: number }).port;
      const server: MockServer = {
        port,
        url: `http://127.0.0.1:${port}`,
        received,
        violations,
        sessions,
        stats,
        setFull: (v: boolean) => {
          full = v;
        },
        kickToken: (token: string) => {
          const s = sessions.get(token);
          if (s?.sock) {
            try {
              s.sock.close(4001, 'conflicto de token');
            } catch {
              /* ya cerrado */
            }
          }
        },
        close: () =>
          new Promise<void>((res) => {
            clearInterval(pinger);
            for (const c of wss.clients) {
              try {
                c.terminate();
              } catch {
                /* nada */
              }
            }
            wss.close(() => res());
          }),
      };
      resolve(server);
    });
  });
}
