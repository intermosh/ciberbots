/** Utilidades chicas: sleep, espera de condición y padding. */

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Espera hasta que `cond()` dé true o vence el timeout (lanza). */
export async function until(cond: () => boolean, timeoutMs = 8000, stepMs = 50): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout tras ${timeoutMs} ms esperando la condición`);
    await sleep(stepMs);
  }
}

export const pad2 = (n: number): string => String(n).padStart(2, '0');
