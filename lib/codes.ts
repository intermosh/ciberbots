/**
 * Pool de códigos: parser del .txt del editor + registro en KV.
 * Regla de oro: un código = un bot; nunca reutilizar (claim atómico con HSETNX).
 */

import { readFileSync } from 'node:fs';
import type { BotConfig, CodesSource } from './config';
import { ConfigError } from './config';
import type { Kv } from './kv';

/** PREFIX?-XXXX-XXXX, alfabeto A-Z0-9. El prefijo es opcional. */
export const CODE_RE = /^(?:[A-Z0-9]{1,12}-)?[A-Z0-9]{4}-[A-Z0-9]{4}$/;

export interface ParsedCodes {
  valid: string[];
  invalid: string[];
  dupes: number;
}

/** Normaliza (mayúsculas, sin espacios), valida formato, deduplica. */
export function parseCodes(raw: string): ParsedCodes {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  let dupes = 0;
  for (const line of raw.split(/\r?\n/)) {
    const c = line.trim().toUpperCase();
    if (!c) continue; // líneas vacías / trailing newline
    if (!CODE_RE.test(c)) {
      invalid.push(c);
      continue;
    }
    if (seen.has(c)) {
      dupes++;
      continue;
    }
    seen.add(c);
    valid.push(c);
  }
  return { valid, invalid, dupes };
}

/** Resuelve la fuente de códigos: env BOTS_CODES → BOTS_CODES_URL → codes.txt. */
export async function loadCodesRaw(cfg: { codes: CodesSource }, readFile: (p: string) => string = (p) => readFileSync(p, 'utf8')): Promise<string> {
  if (cfg.codes.raw && cfg.codes.raw.trim().length > 0) return cfg.codes.raw;
  if (cfg.codes.url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(cfg.codes.url, { signal: ctrl.signal });
      if (!res.ok) throw new ConfigError(`BOTS_CODES_URL respondió HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      throw new ConfigError(`no pude bajar BOTS_CODES_URL (${(e as Error).message})`);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    return readFile('codes.txt');
  } catch {
    // sigue: error final abajo
  }
  throw new ConfigError(
    'no encontré códigos: pegá el .txt del editor en BOTS_CODES (una línea por código), o poné BOTS_CODES_URL, o creá codes.txt junto al proyecto (modo local)',
  );
}

export interface PoolStats {
  total: number;
  usados: number;
  restantes: number;
  quemados: number;
}

export class Pool {
  constructor(private kv: Kv, private codes: string[]) {}

  /** Guarda la lista vigente solo si cambió (idempotente; el hash de usados vive aparte). */
  static async init(kv: Kv, codes: string[]): Promise<Pool> {
    const want = JSON.stringify(codes);
    const cur = await kv.get('pool:codes');
    if (cur !== want) await kv.set('pool:codes', want);
    return new Pool(kv, codes);
  }

  static fromStored(kv: Kv, codes: string[]): Pool {
    return new Pool(kv, codes);
  }

  /** Reclama (atómicamente) un código sin usar para un bot. null si no queda. */
  async claim(botId: string): Promise<string | null> {
    const used = await this.kv.hgetall('pool:used');
    for (const c of this.codes) {
      if (used[c] !== undefined) continue;
      if (await this.kv.hsetnx('pool:used', c, botId)) return c;
    }
    return null;
  }

  /** Marca un código como quemado (bad_code: inválido o ya usado). */
  async burn(code: string | undefined): Promise<void> {
    if (!code) return;
    await this.kv.hset('pool:used', code, 'burned');
  }

  async stats(): Promise<PoolStats> {
    const used = await this.kv.hgetall('pool:used');
    let usados = 0;
    let quemados = 0;
    for (const c of this.codes) {
      const v = used[c];
      if (v === undefined) continue;
      if (v === 'burned') quemados++;
      else usados++;
    }
    return { total: this.codes.length, usados, restantes: this.codes.length - usados - quemados, quemados };
  }
}

// BotConfig solo se usa como tipo de entrada en loadCodesRaw (re-export para comodidad)
export type { BotConfig };
