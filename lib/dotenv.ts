/** .env minimal para los scripts locales (sin dependencias). */

import { readFileSync } from 'node:fs';

export function loadDotenv(path = '.env'): void {
  let txt: string;
  try {
    txt = readFileSync(path, 'utf8');
  } catch {
    return; // sin .env, seguimos con el entorno que ya tenga el proceso
  }
  for (const line of txt.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
