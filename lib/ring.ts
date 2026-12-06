/**
 * Formación en el punto de encuentro: anillo con jitter determinístico por bot
 * (espiral de ángulo dorado + fase según hash del id), radio 1–3 tiles.
 * Fallback: vecinos en anillos crecientes (máx 8 intentos más).
 */

import { VENUE } from './config';

export interface Tile {
  x: number;
  y: number;
}

export function hashSeed(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = (((h << 5) + h) ^ s.charCodeAt(i)) >>> 0;
  }
  return h;
}

export function clampTile(p: Tile): Tile {
  return {
    x: Math.min(Math.max(Math.trunc(p.x), 0), VENUE.w - 1),
    y: Math.min(Math.max(Math.trunc(p.y), 0), VENUE.h - 1),
  };
}

const GOLDEN = 2.399963229728653; // ángulo dorado en radianes

/** Determinístico: mismo índice + mismo seed ⇒ mismo tile. */
export function meetingTarget(index: number, meetX: number, meetY: number, seed: number): Tile {
  if (index <= 0) return { x: meetX, y: meetY };
  const r = Math.min(3, Math.max(1, Math.round(Math.sqrt(index) * 0.8)));
  const theta = index * GOLDEN + (seed % 6283) / 1000;
  return clampTile({
    x: meetX + Math.round(r * Math.cos(theta)),
    y: meetY + Math.round(r * Math.sin(theta)),
  });
}

/** Vecinos en anillos crecientes (radio 1, 2, 3), deduplicados y dentro del grid. */
export function neighborCandidates(p: Tile): Tile[] {
  const out: Tile[] = [];
  const seen = new Set<string>();
  for (let rr = 1; rr <= 3; rr++) {
    for (let dx = -rr; dx <= rr; dx++) {
      for (let dy = -rr; dy <= rr; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== rr) continue; // solo el anillo exterior
        const t = clampTile({ x: p.x + dx, y: p.y + dy });
        const key = `${t.x},${t.y}`;
        if (key === `${p.x},${p.y}` || seen.has(key)) continue;
        seen.add(key);
        out.push(t);
      }
    }
  }
  return out;
}
