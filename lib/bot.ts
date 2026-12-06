/**
 * Bot presencial de Ciberdelia: una máquina de estados sobre un socket WS.
 *
 * offline → hello → redeem → goto → idle → (cede | handoff)
 *
 * Reglas duras del contrato:
 * - Solo manda 4 tipos de frame: session.hello, code.redeem, move.goto, bubble.send.
 * - 4001 durante un handoff propio = esperado; 4001 fuera de handoff = frenar el bot.
 * - 1012 (restart del servidor) = reconectar con backoff rápido.
 * - En códigos/tokens logueados: siempre enmascarados.
 */

import WebSocket from 'ws';
import type { BotConfig } from './config';
import type { Kv } from './kv';
import type { Pool } from './codes';
import type { Logger } from './logger';
import * as P from './protocol';
import { AVATARS } from './protocol';
import { nameVariants } from './names';
import { meetingTarget, neighborCandidates, hashSeed } from './ring';
import { sleep } from './util';

export type BotPhase =
  | 'offline' // sin socket (entre rondas)
  | 'hello' // conectó, esperando session.state
  | 'redeem' // en street, canjeando código
  | 'goto' // en venue, yendo al punto de encuentro
  | 'idle' // quieto, tirando gestos ocasionales
  | 'ceding' // cerrando ordenadamente (fin de ronda)
  | 'superseded' // otra ronda nuestra tomó el token (4001 esperado)
  | 'stopped'; // frenado por error (visible en /api/status)

export interface BotState {
  id: string;
  index: number;
  name: string;
  nameBase: string;
  avatarId: string;
  deviceId: string;
  /** Identidad de la sesión: generada por el cliente, persistida en KV. */
  token?: string;
  userId?: string;
  /** Código reclamado del pool (un código = un bot). */
  code?: string;
  stage?: 'street' | 'venue';
  pos?: { x: number; y: number };
  gotoSent?: boolean;
  /** Programación del próximo gesto: sobrevive handoffs vía KV. */
  nextGestureAt?: number;
  everRedeemed?: boolean;
  round: number;
  lastSeenAt?: number;
  createdAt: number;
  redeemAttempts?: number;
  venueFull?: boolean;
  error?: { kind: string; msg: string; at: number };
  cooldownUntil?: number;
}

export interface BotDeps {
  cfg: BotConfig;
  kv: Kv;
  pool: Pool;
  log: Logger;
  /** Tiles ya ocupados por otros bots en esta ronda (dedupe del anillo). */
  taken: Set<string>;
}

export interface BotEvents {
  onError(kind: string, msg: string): void;
}

const OPEN = WebSocket.OPEN;

export class Bot {
  phase: BotPhase = 'offline';
  gestures = 0;

  private sock: WebSocket | null = null;
  private isNew = false; // onboarding: hello con profile
  private reOnboarded = false;
  private ceding = false;
  private connectFailures = 0;
  private nameVariantIdx = 0;
  private avatarTries = 0;
  private roomSeen = false;
  private gotoQueue: { x: number; y: number }[] = [];
  private gotoIdx = 0;
  private gotoTimer?: ReturnType<typeof setTimeout>;
  private sessionTimer?: ReturnType<typeof setTimeout>;
  private redeemNotBefore = 0;
  private venueFullRetryAt = 0;
  private persistedJson: string;

  constructor(
    private deps: BotDeps,
    public st: BotState,
    public readonly round: number,
    private events: BotEvents = { onError: () => {} },
  ) {
    this.persistedJson = JSON.stringify(st);
    if (!this.st.nameBase) this.st.nameBase = this.st.name;
  }

  get id(): string {
    return this.st.id;
  }

  private get cfg(): BotConfig {
    return this.deps.cfg;
  }
  private get kv(): Kv {
    return this.deps.kv;
  }
  private get pool(): Pool {
    return this.deps.pool;
  }
  private get log(): Logger {
    return this.deps.log;
  }
  private now(): number {
    return Date.now();
  }

  // ---------- ciclo de vida público ----------

  async start(): Promise<void> {
    if (this.st.error && this.st.cooldownUntil && this.now() < this.st.cooldownUntil) {
      this.phase = 'stopped';
      this.log.info('en cooldown tras un error: esta ronda no arranco');
      return;
    }
    this.st.venueFull = false; // code_full se reintenta en rondas siguientes
    if (!this.st.token) {
      this.isNew = true;
      if (!this.st.code) {
        const c = await this.pool.claim(this.st.id);
        if (!c) {
          this.fatal('no_codes', 'el pool de códigos se agotó: no creo sesión huérfana');
          return;
        }
        this.st.code = c;
        await this.persist();
      }
      this.st.token = P.genToken();
      this.st.redeemAttempts = 0;
      this.st.everRedeemed = false;
      await this.persist();
      this.log.info(`onboarding: ${this.st.name} / avatar ${this.st.avatarId} — código ${P.maskCode(this.st.code)}`);
    } else {
      this.isNew = false;
      this.log.info(`retomo sesión con token ${P.maskToken(this.st.token)}`);
    }
    this.connect();
  }

  /** Tick de ~1 s del runner: reintentos de redeem y gestos. */
  async drive(): Promise<void> {
    const now = this.now();
    if (this.phase === 'redeem') {
      if (this.st.venueFull && now < this.venueFullRetryAt) return;
      if (this.st.venueFull && now >= this.venueFullRetryAt) {
        this.st.venueFull = false; // modo persistente: reintentar cada un rato
        this.log.info('reintento el redeem tras code_full');
      }
      try {
        await this.tryRedeem(now);
      } catch (e) {
        this.log.error(`error en redeem: ${(e as Error).message}`);
      }
    }
    if (
      this.phase === 'idle' &&
      this.sock &&
      this.st.nextGestureAt !== undefined &&
      now >= this.st.nextGestureAt
    ) {
      const emoji = P.pickEmoji();
      if (this.send(P.bubbleFrame(emoji))) {
        this.gestures++;
        this.scheduleGesture(now);
        this.log.info(`gesto ${emoji}`);
        await this.persist();
      } else {
        this.log.warn('no pude mandar el gesto (socket no abierto)');
      }
    }
  }

  /** Fin de ronda: persistir si cambió algo y cerrar limpio (1000). La gracia de 30 s sostiene el avatar. */
  async cede(): Promise<void> {
    if (this.phase === 'stopped' || this.phase === 'superseded') return;
    this.ceding = true;
    this.phase = 'ceding';
    await this.persist();
    this.closeSocketForce();
    this.clearTimers();
    this.sock = null;
    this.phase = 'offline';
  }

  // ---------- conexión ----------

  private connect(): void {
    this.clearTimers();
    this.phase = 'hello';
    this.roomSeen = false;
    let sock: WebSocket;
    try {
      sock = new WebSocket(this.cfg.wsUrl, { handshakeTimeout: 8000 });
    } catch (e) {
      this.connectFailures++;
      void this.reconnect([1000, 2000, 5000]);
      return;
    }
    this.sock = sock;
    sock.on('open', () => this.guard('onOpen', () => this.onOpen()));
    sock.on('message', (data: WebSocket.RawData) => this.guard('onMessage', () => this.onMessage(data.toString())));
    sock.on('close', (code: number, reason: Buffer) => this.guard('onClose', () => this.onClose(code, reason?.toString?.() ?? '')));
    sock.on('error', (err: Error) => this.log.warn(`error de socket: ${err.message}`));
    this.sessionTimer = setTimeout(() => {
      if (this.phase === 'hello') {
        this.log.warn('session.state no llegó en 8 s: reconecto con backoff');
        this.connectFailures++;
        void this.reconnect([1000, 2000, 5000]);
      }
    }, 8000);
  }

  private guard(where: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log.error(`error interno en ${where}: ${(e as Error).message}`);
    }
  }

  private onOpen(): void {
    const profile = this.isNew ? { name: this.st.name, avatarId: this.st.avatarId } : undefined;
    this.send(P.helloFrame({ token: this.st.token!, deviceId: this.st.deviceId, profile }));
    this.log.debug(`hello enviado ${profile ? 'con profile' : 'por token vigente'} (${P.maskToken(this.st.token!)})`);
  }

  private done(): boolean {
    return this.ceding || this.phase === 'stopped' || this.phase === 'superseded';
  }

  private async reconnect(delays: number[]): Promise<void> {
    if (this.done()) return;
    this.closeSocketForce();
    const idx = Math.min(this.connectFailures, delays.length - 1);
    await sleep(delays[idx] + Math.floor(Math.random() * 500)); // backoff + jitter
    if (this.done()) return;
    this.connect();
  }

  private closeSocketForce(): void {
    const s = this.sock;
    this.sock = null;
    if (!s) return;
    s.removeAllListeners('close');
    s.removeAllListeners('message');
    s.removeAllListeners('error');
    s.removeAllListeners('open');
    try {
      s.close(1000);
    } catch {
      /* ya estaba cerrando */
    }
    if (s.readyState !== WebSocket.CLOSED) {
      setTimeout(() => {
        try {
          s.terminate();
        } catch {
          /* nada */
        }
      }, 1000);
    }
  }

  private clearTimers(): void {
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    if (this.gotoTimer) clearTimeout(this.gotoTimer);
    this.sessionTimer = undefined;
    this.gotoTimer = undefined;
  }

  // ---------- frames del servidor ----------

  private onMessage(txt: string): void {
    if (txt.length > 4096) {
      this.log.warn('frame del servidor más grande que 4096 bytes: lo salteo');
      return;
    }
    let f: { t?: unknown; d?: unknown };
    try {
      f = JSON.parse(txt) as { t?: unknown; d?: unknown };
    } catch {
      this.log.warn('frame no-JSON del servidor: lo ignoro');
      return;
    }
    const c = P.classify(f.t, f.d);
    switch (c.kind) {
      case 'session.state':
        this.onSessionState(c.d as Record<string, unknown>);
        break;
      case 'code.ok':
        this.onCodeOk(c.d as Record<string, unknown>);
        break;
      case 'room.state':
        this.roomSeen = true;
        this.onRoomPos(c.d);
        if (this.phase === 'goto') this.maybeGoto();
        break;
      case 'room.patch':
        this.onRoomPos(c.d);
        break;
      case 'audio.state':
      case 'wall.state':
      case 'bubble': // gesto de otro presente en la sala: lo vemos, no actuamos
        this.log.debug(`${c.kind} recibido`);
        break;
      case 'error':
        this.onErrorFrame(String(c.error ?? 'error'));
        break;
      default:
        this.log.debug(`frame desconocido del servidor: t=${String(f.t)}`);
    }
  }

  private onSessionState(d: Record<string, unknown>): void {
    this.connectFailures = 0;
    if (typeof d.userId === 'string') this.st.userId = d.userId;
    const stage: 'street' | 'venue' = d.stage === 'venue' ? 'venue' : 'street';
    this.st.stage = stage;
    void this.persist();
    this.log.info(`sesión ok (user ${this.st.userId ?? '?'}, stage ${stage}${typeof d.role === 'string' ? `, rol ${d.role}` : ''})`);
    if (stage === 'venue') {
      if (this.st.gotoSent) {
        this.phase = 'idle';
        this.ensureGestureSchedule();
      } else {
        this.phase = 'goto';
        this.maybeGoto();
      }
    } else {
      this.phase = 'redeem';
      this.redeemNotBefore = 0;
      void this.tryRedeem(this.now());
    }
  }

  private onCodeOk(d: Record<string, unknown>): void {
    this.st.stage = 'venue';
    this.st.everRedeemed = true;
    this.st.redeemAttempts = 0;
    this.st.venueFull = false;
    this.st.gotoSent = false;
    const pos = d.pos as { x?: unknown; y?: unknown } | undefined;
    if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
      this.st.pos = { x: Math.round(pos.x), y: Math.round(pos.y) };
    }
    this.log.info(`code.ok: entró a venue${this.st.pos ? ` (spawn ${this.st.pos.x},${this.st.pos.y})` : ''} — código ${P.maskCode(this.st.code)}`);
    void this.persist();
    this.phase = 'goto';
    this.maybeGoto();
  }

  private onRoomPos(d: Record<string, unknown>): void {
    const p = P.extractSelfPos(d, this.st.userId);
    if (p && (!this.st.pos || this.st.pos.x !== p.x || this.st.pos.y !== p.y)) {
      this.st.pos = p;
      void this.persist();
    }
  }

  // ---------- goto: punto de encuentro con anillo ----------

  private maybeGoto(): void {
    if (this.phase !== 'goto') return;
    if (this.roomSeen) {
      this.sendGoto();
      return;
    }
    if (this.gotoTimer) return;
    // room.state/room.patch confirman presencia; si demora, mandamos igual (visible en logs)
    this.gotoTimer = setTimeout(() => {
      this.gotoTimer = undefined;
      if (this.phase === 'goto') {
        this.log.debug('room.state no llegó: mando goto igual');
        this.sendGoto();
      }
    }, 5000);
  }

  private computeTarget(): { x: number; y: number } {
    const t = meetingTarget(this.st.index, this.cfg.meetX, this.cfg.meetY, hashSeed(this.st.id));
    const cands = [t, ...neighborCandidates(t)];
    for (const c of cands) {
      const key = `${c.x},${c.y}`;
      if (!this.deps.taken.has(key)) {
        this.deps.taken.add(key);
        return c;
      }
    }
    return cands[cands.length - 1];
  }

  private sendGoto(): void {
    if (this.gotoQueue.length === 0) {
      const t = this.computeTarget();
      // objetivo + hasta 8 vecinos en anillo creciente (fallback ante move_blocked)
      this.gotoQueue = [t, ...neighborCandidates(t).slice(0, 8)];
      this.gotoIdx = 0;
    }
    const target = this.gotoQueue[this.gotoIdx];
    if (!target) {
      this.log.warn('no encontré tile para el punto de encuentro: me quedo donde estoy');
      this.phase = 'idle';
      this.ensureGestureSchedule();
      return;
    }
    if (this.send(P.gotoFrame(target.x, target.y))) {
      this.st.gotoSent = true;
      this.st.pos = target;
      this.phase = 'idle';
      this.log.info(`goto (${target.x},${target.y}) — punto de encuentro`);
      this.ensureGestureSchedule();
      void this.persist();
    }
  }

  private nextGotoCandidate(): void {
    if (this.gotoIdx < this.gotoQueue.length - 1) {
      this.gotoIdx++;
      const t = this.gotoQueue[this.gotoIdx];
      if (this.send(P.gotoFrame(t.x, t.y))) {
        this.st.pos = t;
        this.log.info(`tile ocupado: pruebo vecino (${t.x},${t.y})`);
        void this.persist();
      }
    } else {
      this.log.warn('no quedaron vecinos para probar: me quedo donde estoy');
    }
  }

  // ---------- redeem ----------

  private async tryRedeem(now: number): Promise<void> {
    if (this.phase !== 'redeem' || !this.sock) return;
    if (this.st.venueFull) return;
    if ((this.st.redeemAttempts ?? 0) >= 3) {
      this.fatal('bad_code', '3 códigos rechazados en esta tanda: freno este bot');
      return;
    }
    if (now < this.redeemNotBefore) return; // respeta 5 redeem fallidos/min: ≥ 15 s entre intentos
    if (!this.st.code) {
      const c = await this.pool.claim(this.st.id);
      if (!c) {
        this.fatal('no_codes', 'el pool de códigos se agotó: no creo sesión huérfana');
        return;
      }
      this.st.code = c;
      await this.persist();
    }
    this.redeemNotBefore = now + this.cfg.redeemRetryMs;
    this.send(P.redeemFrame(this.st.code));
    this.log.info(`code.redeem ${P.maskCode(this.st.code)}`);
  }

  // ---------- errores ----------

  private onErrorFrame(err: string): void {
    this.log.warn(`error del servidor: ${err}`);
    switch (err) {
      case 'bad_code': {
        const code = this.st.code;
        void this.pool.burn(code);
        this.st.code = undefined;
        this.st.redeemAttempts = (this.st.redeemAttempts ?? 0) + 1;
        this.redeemNotBefore = this.now() + this.cfg.redeemRetryMs;
        void this.persist();
        if ((this.st.redeemAttempts ?? 0) >= 3) {
          this.fatal('bad_code', `code.redeem rechazado 3 veces (último ${P.maskCode(code)})`);
        } else {
          this.log.info(`código quemado (${P.maskCode(code)}): pruebo otro en ${Math.round(this.cfg.redeemRetryMs / 1000)} s`);
        }
        return;
      }
      case 'code_full':
        this.st.venueFull = true;
        this.venueFullRetryAt = this.now() + 5 * 60_000;
        void this.persist();
        this.log.info('code_full: la venue está llena — reintento más adelante sin quemar otros códigos');
        return;
      case 'bad_name':
        this.retryNameVariant();
        return;
      case 'bad_avatar':
        this.retryAvatar();
        return;
      case 'move_blocked':
      case 'move_too_far':
        this.nextGotoCandidate();
        return;
      case 'bad_message':
        this.log.warn('bad_message (emoji rechazado?): lo ignoro y sigo');
        return;
      default:
        if (this.phase === 'hello' || !this.st.userId) {
          this.handlePreSessionError(err);
        } else {
          // §7 del contrato: error no listado → visible en /api/status, sin adivinar
          this.events.onError('unknown', `${this.st.id}: error del servidor no listado: ${err}`);
        }
    }
  }

  /** Error antes de session.state: token inválido/expirado u error de profile. */
  private handlePreSessionError(err: string): void {
    if (err === 'bad_name') return this.retryNameVariant();
    if (err === 'bad_avatar') return this.retryAvatar();
    if (!this.reOnboarded) {
      this.reOnboarded = true;
      this.log.info(`la sesión no cerró (${err}): hago onboarding completo de nuevo`);
      void this.reOnboard();
    } else {
      this.fatal('session', `no pude (re)crear la sesión (${err})`);
    }
  }

  private async reOnboard(): Promise<void> {
    if (this.done()) return;
    this.isNew = true;
    this.st.token = P.genToken();
    this.st.userId = undefined;
    this.st.stage = undefined;
    this.st.gotoSent = false;
    this.st.redeemAttempts = 0;
    this.st.venueFull = false;
    this.st.pos = undefined;
    // si la sesión vieja ya redeemió, ese código quedó consumido: reclamar uno fresco
    if (this.st.everRedeemed || !this.st.code) {
      this.st.code = (await this.pool.claim(this.st.id)) ?? undefined;
      if (!this.st.code) {
        this.fatal('no_codes', 'el pool se agotó durante el re-onboarding');
        return;
      }
    }
    await this.persist();
    this.closeSocketForce();
    this.connect();
  }

  private retryNameVariant(): void {
    const variants = nameVariants(this.st.nameBase ?? this.st.name);
    this.nameVariantIdx++;
    const next = variants[this.nameVariantIdx];
    if (!next) {
      this.fatal('bad_name', `el servidor rechazó el nombre y sus variantes (${P.maskToken(this.st.token)})`);
      return;
    }
    this.st.name = next;
    this.log.info(`bad_name: reintento con "${next}"`);
    void this.persist();
    this.closeSocketForce();
    this.connect();
  }

  private retryAvatar(): void {
    this.avatarTries++;
    if (this.avatarTries > 3) {
      this.fatal('bad_avatar', 'el servidor rechazó varios avatares seguidos');
      return;
    }
    const i = AVATARS.indexOf(this.st.avatarId);
    this.st.avatarId = AVATARS[(i + 1) % AVATARS.length];
    this.log.info(`bad_avatar: reintento con ${this.st.avatarId}`);
    void this.persist();
    this.closeSocketForce();
    this.connect();
  }

  // ---------- gestos ----------

  /**
   * Mantiene el nextGestureAt previo si está en el futuro (sobrevive handoffs).
   * Si venció durante el corte entre rondas, se sortea un intervalo nuevo:
   * evita ráfagas sincronizadas justo después de reconectar (§3.4).
   */
  private ensureGestureSchedule(): void {
    const now = this.now();
    if (this.st.nextGestureAt == null || this.st.nextGestureAt <= now) {
      this.scheduleGesture(now);
      void this.persist();
    }
  }

  private scheduleGesture(now = this.now()): void {
    const s = this.cfg.gestureMinS + Math.random() * (this.cfg.gestureMaxS - this.cfg.gestureMinS);
    this.st.nextGestureAt = now + Math.round(s * 1000);
  }

  // ---------- cierres ----------

  private onClose(code: number, why: string): void {
    this.clearTimers();
    this.sock = null;
    if (this.ceding || this.phase === 'superseded' || this.phase === 'stopped') return;

    if (code === 4001) {
      void this.handle4001();
      return;
    }
    if (code === 1012) {
      this.log.info(`1012 (restart del servidor${why ? `: ${why}` : ''}): reconecto con backoff rápido`);
      void this.reconnect([1000, 2000, 5000]);
      return;
    }
    this.connectFailures++;
    this.log.info(`socket cerrado (code ${code}${why ? `, ${why}` : ''}): reconecto con backoff`);
    void this.reconnect([1000, 2000, 5000, 10000, 30000]);
  }

  private async handle4001(): Promise<void> {
    try {
      const raw = await this.kv.get('sys:handoff');
      const marker = raw ? (JSON.parse(raw) as { round?: number; at?: number }) : null;
      // 4001 con marcador de handoff de una ronda NUESTRA más nueva = handoff propio esperado
      if (marker && typeof marker.round === 'number' && marker.round > this.round && Date.now() - (marker.at ?? 0) < 45_000) {
        this.phase = 'superseded';
        this.log.debug('4001 esperado: la ronda nueva tomó el token (handoff limpio, cierro en silencio)');
      } else {
        this.fatal('token_conflict', '4001 fuera de handoff: token duplicado o comprometido, freno el bot');
      }
    } catch (e) {
      this.fatal('token_conflict', `4001 y no pude leer el marcador de handoff (${(e as Error).message})`);
    }
  }

  private fatal(kind: string, msg: string): void {
    this.st.error = { kind, msg, at: this.now() };
    this.st.cooldownUntil = this.now() + 30 * 60_000; // reintento automático más tarde
    this.phase = 'stopped';
    this.closeSocketForce();
    this.clearTimers();
    this.log.error(`freno el bot — ${msg}`);
    this.events.onError(kind, `${this.st.id}: ${msg}`);
    void this.persist();
  }

  // ---------- utilidades ----------

  private send(frame: { t: string; d: unknown }): boolean {
    const s = this.sock;
    if (!s || s.readyState !== OPEN) return false;
    const txt = JSON.stringify(frame);
    if (Buffer.byteLength(txt) > 4096) {
      this.log.warn('frame de más de 4096 bytes: no lo mando');
      return false;
    }
    try {
      s.send(txt);
      return true;
    } catch (e) {
      this.log.warn(`no pude mandar el frame: ${(e as Error).message}`);
      return false;
    }
  }

  /** Persiste el estado del bot en KV (saltea escrituras idénticas). */
  private async persist(): Promise<void> {
    try {
      const json = JSON.stringify(this.st);
      if (json === this.persistedJson) return;
      await this.kv.set(`bot:${this.st.id}`, json);
      this.persistedJson = json;
    } catch (e) {
      this.log.warn(`no pude persistir en KV: ${(e as Error).message}`);
    }
  }
}
