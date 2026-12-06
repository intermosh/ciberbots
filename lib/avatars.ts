import { AVATARS } from './protocol';

/**
 * Reparte avatares sin repetir mientras haya (≤ 40 bots):
 * índice × 7 mod 40 es una permutación (7 coprimo con 40), así que los 40 avatares
 * salen distintos antes de repetir.
 */
export function avatarForIndex(i: number): string {
  return AVATARS[(((i % AVATARS.length) + AVATARS.length) % AVATARS.length) * 7 % AVATARS.length];
}
