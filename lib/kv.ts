/**
 * Capa KV: Upstash / Vercel KV por REST (fetch, sin dependencias) con fallback a
 * memoria para modo local sin KV (el estado no persiste, se advierte en /api/status).
 */

import { readFileSync, writeFileSync } from 'node:fs';

export interface Kv {
  get(key: string): Promise<string | null>;
  /** MGET batcheado: 1 solo comando para varios keys (ahorra cuota en Upstash). */
  mget(keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
  incr(key: string): Promise<number>;
  hset(key: string, field: string, value: string): Promise<void>;
  /** Devuelve true si reclamó el campo (no existía). Atómico en Redis: HSETNX. */
  hsetnx(key: string, field: string, value: string): Promise<boolean>;
  hgetall(key: string): Promise<Record<string, string>>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** KV por REST de Upstash (lee KV_REST_API_URL + KV_REST_API_TOKEN de Vercel). */
export class RestKv implements Kv {
  constructor(private url: string, private token: string) {}

  private async cmd(args: unknown[]): Promise<unknown> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(this.url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(args),
        });
        if (!res.ok) throw new Error(`KV respondió HTTP ${res.status}`);
        const j = (await res.json()) as { result?: unknown; error?: unknown };
        if (j.error) throw new Error(`KV: ${String(j.error)}`);
        return j.result ?? null;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await sleep(250);
      }
    }
    throw lastErr;
  }

  async get(key: string): Promise<string | null> {
    const r = await this.cmd(['GET', key]);
    return r === null || r === undefined ? null : String(r);
  }
  async mget(keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    const r = await this.cmd(['MGET', ...keys]);
    return Array.isArray(r) ? (r as (string | null)[]).map((v) => (v == null ? null : String(v))) : keys.map(() => null);
  }
  async set(key: string, value: string): Promise<void> {
    await this.cmd(['SET', key, value]);
  }
  async del(key: string): Promise<void> {
    await this.cmd(['DEL', key]);
  }
  async incr(key: string): Promise<number> {
    return Number(await this.cmd(['INCR', key]));
  }
  async hset(key: string, field: string, value: string): Promise<void> {
    await this.cmd(['HSET', key, field, value]);
  }
  async hsetnx(key: string, field: string, value: string): Promise<boolean> {
    return Number(await this.cmd(['HSETNX', key, field, value])) === 1;
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    const r = await this.cmd(['HGETALL', key]);
    if (r === null || r === undefined || typeof r !== 'object') return {};
    return r as Record<string, string>;
  }
}

/** KV en memoria: para tests (no persiste entre procesos). */
export class MemoryKv implements Kv {
  private store = new Map<string, string>();
  private hashes = new Map<string, Map<string, string>>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async mget(keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.store.get(k) ?? null);
  }
  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async del(key: string): Promise<void> {
    this.store.delete(key);
    this.hashes.delete(key);
  }
  async incr(key: string): Promise<number> {
    const n = Number(this.store.get(key) ?? 0) + 1;
    this.store.set(key, String(n));
    return n;
  }
  async hset(key: string, field: string, value: string): Promise<void> {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    h.set(field, value);
  }
  async hsetnx(key: string, field: string, value: string): Promise<boolean> {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    if (h.has(field)) return false;
    h.set(field, value);
    return true;
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    const h = this.hashes.get(key);
    return h ? Object.fromEntries(h) : {};
  }
}

/**
 * KV en archivo local (`.kv-state.json`): persistencia para el modo local sin Upstash.
 * El estado sobrevive a reinicios, así los ticks locales no queman códigos de más.
 */
export class FileKv implements Kv {
  private data: { strings: Record<string, string>; hashes: Record<string, Record<string, string>> };
  constructor(private file: string) {
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8')) as typeof this.data;
    } catch {
      this.data = { strings: {}, hashes: {} };
    }
  }
  private flush(): void {
    try {
      writeFileSync(this.file, JSON.stringify(this.data));
    } catch {
      /* disco no escribible: seguimos en memoria */
    }
  }
  async get(key: string): Promise<string | null> {
    return this.data.strings[key] ?? null;
  }
  async mget(keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.data.strings[k] ?? null);
  }
  async set(key: string, value: string): Promise<void> {
    this.data.strings[key] = value;
    this.flush();
  }
  async del(key: string): Promise<void> {
    delete this.data.strings[key];
    delete this.data.hashes[key];
    this.flush();
  }
  async incr(key: string): Promise<number> {
    const n = Number(this.data.strings[key] ?? 0) + 1;
    this.data.strings[key] = String(n);
    this.flush();
    return n;
  }
  async hset(key: string, field: string, value: string): Promise<void> {
    (this.data.hashes[key] ?? (this.data.hashes[key] = {}))[field] = value;
    this.flush();
  }
  async hsetnx(key: string, field: string, value: string): Promise<boolean> {
    const h = this.data.hashes[key] ?? (this.data.hashes[key] = {});
    if (h[field] !== undefined) return false;
    h[field] = value;
    this.flush();
    return true;
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    return { ...(this.data.hashes[key] ?? {}) };
  }
}

export type KvKind = 'upstash' | 'archivo' | 'memoria';

/** Upstash/Vercel KV si hay env vars; si no, archivo local (fuera de Vercel) o memoria (en Vercel). */
export function getKv(cfg: { kvUrl?: string; kvToken?: string }): { kv: Kv; persistent: boolean; kind: KvKind } {
  if (cfg.kvUrl && cfg.kvToken) return { kv: new RestKv(cfg.kvUrl, cfg.kvToken), persistent: true, kind: 'upstash' };
  if (process.env.VERCEL !== '1') {
    return { kv: new FileKv(process.env.KV_FILE ?? '.kv-state.json'), persistent: true, kind: 'archivo' };
  }
  return { kv: new MemoryKv(), persistent: false, kind: 'memoria' };
}
