/**
 * Protocolo de Ciberdelia 0.9.9 (fuente de verdad: el contrato técnico).
 * Envelope: {"t": "<tipo>", "d": {…}} — siempre JSON.stringify, sin campos de más.
 * Frame máx 4096 bytes. El cliente manda SOLO estos 4 tipos.
 */

import { randomBytes } from 'node:crypto';

/** Los 40 avatarIds válidos (cualquier otro → bad_avatar). */
export const AVATARS: string[] = [
  'neon', 'luna', 'rex', 'nube', 'vaca', 'cerdo', 'pinguino', 'zorro', 'pinguino-real', 'lobo',
  'rori-tee-ladrillo', 'rori-buzo-ladrillo', 'rori-tank-ladrillo', 'rori-tee-teal', 'rori-buzo-teal',
  'rori-tank-teal', 'rori-tee-violeta', 'rori-buzo-violeta', 'rori-tank-violeta', 'rori-tee-esmeralda',
  'rori-buzo-esmeralda', 'rori-tank-esmeralda', 'rori-tee-rosa', 'rori-buzo-rosa', 'rori-tank-rosa',
  'mora-tee-ladrillo', 'mora-buzo-ladrillo', 'mora-tank-ladrillo', 'mora-tee-teal', 'mora-buzo-teal',
  'mora-tank-teal', 'mora-tee-violeta', 'mora-buzo-violeta', 'mora-tank-violeta', 'mora-tee-esmeralda',
  'mora-buzo-esmeralda', 'mora-tank-esmeralda', 'mora-tee-rosa', 'mora-buzo-rosa', 'mora-tank-rosa',
];

/** Los 20 emojis permitidos (cualquier otro → bad_message). */
export const EMOJIS: string[] = [
  '👍', '❤️', '😂', '😮', '🎉', '🥳', '👏', '🔥', '💃', '🕺',
  '🙌', '😍', '🤝', '🍻', '🎶', '😎', '🤩', '✨', '💜', '🙏',
];

/** Peso sugerido (§3.4): 🎉 👏 🔥 💃 🕺 🎶 ✨ más frecuentes; el resto ocasional. */
export const EMOJI_WEIGHTS: Record<string, number> = {
  '🎉': 10, '👏': 9, '🔥': 9, '💃': 8, '🕺': 8, '🎶': 8, '✨': 8,
  '🥳': 6, '🙌': 6, '👍': 6, '❤️': 5, '😂': 5, '🍻': 4, '🤩': 4, '🙏': 4,
  '😮': 3, '😍': 3, '🤝': 3, '😎': 3, '💜': 3,
};

export function pickEmoji(rand: () => number = Math.random): string {
  const entries = EMOJIS.map((e) => [e, EMOJI_WEIGHTS[e] ?? 1] as const);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [e, w] of entries) {
    r -= w;
    if (r <= 0) return e;
  }
  return entries[entries.length - 1][0];
}

/** Los únicos 4 tipos que el cliente puede mandar (§3.5). */
export const CLIENT_TYPES = ['session.hello', 'code.redeem', 'move.goto', 'bubble.send'] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

// ---------- Frames del cliente ----------

export interface HelloProfile {
  name: string;
  avatarId: string;
}

export function helloFrame(o: { token: string; deviceId: string; profile?: HelloProfile }):
  { t: 'session.hello'; d: { protocol: number; token: string; deviceId: string; profile?: HelloProfile } } {
  const d: { protocol: number; token: string; deviceId: string; profile?: HelloProfile } = {
    protocol: 1,
    token: o.token,
    deviceId: o.deviceId,
  };
  if (o.profile) d.profile = { name: o.profile.name, avatarId: o.profile.avatarId };
  return { t: 'session.hello', d };
}

export function redeemFrame(code: string): { t: 'code.redeem'; d: { code: string } } {
  return { t: 'code.redeem', d: { code } };
}

export function gotoFrame(x: number, y: number): { t: 'move.goto'; d: { x: number; y: number } } {
  return { t: 'move.goto', d: { x: Math.trunc(x), y: Math.trunc(y) } };
}

export function bubbleFrame(emoji: string): { t: 'bubble.send'; d: { emoji: string } } {
  return { t: 'bubble.send', d: { emoji } };
}

// ---------- Identidad y máscaras ----------

/** Token de sesión: 20–64 chars de [A-Za-z0-9-] (usamos 48 hex). */
export function genToken(): string {
  return randomBytes(24).toString('hex');
}

export function isValidToken(t: string): boolean {
  return /^[A-Za-z0-9-]{20,64}$/.test(t);
}

export function isValidName(n: string): boolean {
  return typeof n === 'string' && n.length >= 2 && n.length <= 16;
}

/** Enmascarado obligatorio: nunca loguear tokens completos (6 chars + …). */
export function maskToken(t: string | undefined): string {
  return t ? `${t.slice(0, 6)}…` : '(sin token)';
}

/** Enmascarado obligatorio: `FIESTA-…-34`. */
export function maskCode(c: string | undefined): string {
  if (!c) return '(sin código)';
  const seg = c.split('-');
  const last = seg[seg.length - 1] ?? '';
  return `${seg[0]}-…-${last.slice(-2)}`;
}

// ---------- Clasificación de frames del servidor (tolerante) ----------

const KNOWN_ERRORS = new Set(['bad_code', 'code_full', 'bad_name', 'bad_avatar', 'bad_message', 'move_blocked', 'move_too_far']);
const OK_KINDS = new Set(['session.state', 'audio.state', 'room.state', 'room.patch', 'wall.state', 'code.ok', 'bubble']);

export type FrameKind = 'session.state' | 'audio.state' | 'room.state' | 'room.patch' | 'wall.state' | 'code.ok' | 'bubble' | 'error' | 'unknown';

export interface ClassifiedFrame {
  kind: FrameKind;
  t: string;
  d: Record<string, unknown>;
  /** Solo cuando kind === 'error': el código de error reconocido. */
  error?: string;
}

/**
 * Clasifica un frame del servidor. Como el contrato no fija la forma exacta de
 * los errores, buscamos el código en d.code / d.error / d.err / d.kind / d.reason
 * o en el propio `t` (p. ej. {t:"bad_code"} o {t:"error", d:{code:"code_full"}}).
 */
export function classify(t: unknown, d: unknown): ClassifiedFrame {
  const tt = typeof t === 'string' ? t : '';
  const dd = (d ?? {}) as Record<string, unknown>;
  if (OK_KINDS.has(tt)) return { kind: tt as FrameKind, t: tt, d: dd };
  if (tt === 'error' || tt === 'err' || KNOWN_ERRORS.has(tt)) {
    const cand = [dd.code, dd.error, dd.err, dd.kind, dd.reason, KNOWN_ERRORS.has(tt) ? tt : undefined]
      .find((v) => typeof v === 'string' && v.length > 0) as string | undefined;
    return { kind: 'error', t: tt, d: dd, error: cand ?? 'error' };
  }
  return { kind: 'unknown', t: tt, d: dd };
}

/** Best-effort: extrae la posición propia de un room.state / room.patch. */
export function extractSelfPos(d: Record<string, unknown> | undefined, userId?: string): { x: number; y: number } | undefined {
  if (!userId || !d) return undefined;
  const check = (o: unknown): { x: number; y: number } | undefined => {
    if (!o || typeof o !== 'object') return undefined;
    const u = o as Record<string, unknown>;
    if ((u.id === userId || u.userId === userId || u.user === userId) && typeof u.x === 'number' && typeof u.y === 'number') {
      return { x: Math.round(u.x), y: Math.round(u.y) };
    }
    return undefined;
  };
  for (const o of [d.me, d.you, ...(Array.isArray(d.users) ? d.users : [])]) {
    const p = check(o);
    if (p) return p;
  }
  return undefined;
}
