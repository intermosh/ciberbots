/**
 * Nombres: lista curada rioplatense (default) o BOT_NAMES del env.
 * Si faltan, se generan `NombreNN` únicos (2–16 chars).
 */

export const CURATED_NAMES: string[] = [
  'Mili', 'Juana', 'Bautista', 'Thiago', 'Cami', 'Lucas', 'Facu', 'Sofi', 'Nico', 'Vane',
  'Agus', 'Marcos', 'Delfi', 'Ramiro', 'Pilar', 'Franco', 'Selena', 'Mateo', 'Olivia', 'Bruno',
  'Lola', 'Santino', 'Emma', 'Ian', 'Catalina', 'Julieta', 'Cruz', 'Ari', 'Felipe', 'Morena',
  'Abril', 'Lautaro', 'Bianca', 'Tomas', 'Renata', 'Salvador', 'Malena', 'Uriel', 'Ezequiel', 'Iara',
  'Joaco', 'Alina', 'Dante', 'Milagros', 'Gael', 'Serena', 'Lupe', 'Ciro',
];

/** Resuelve la lista de nombres para `count` bots (env > curada > generados). */
export function resolveNames(envNames: string[], count: number): string[] {
  const base = envNames.length > 0 ? envNames : CURATED_NAMES;
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; out.length < count; i++) {
    const raw = i < base.length ? base[i].slice(0, 16) : `Nombre${String(out.length + 1).padStart(2, '0')}`;
    let name = raw;
    let k = 0;
    while (seen.has(name) || name.length < 2 || name.length > 16) {
      k++;
      name = `${raw.slice(0, 14)}${k}`;
      if (k > 99) break;
    }
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** Variantes ante bad_name: base, base_, base2, base3, base4 (hasta 5 intentos). */
export function nameVariants(base: string): string[] {
  return [base, `${base}_`, `${base}2`, `${base}3`, `${base}4`].filter(
    (n) => n.length >= 2 && n.length <= 16,
  );
}
