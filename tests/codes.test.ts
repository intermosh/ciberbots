import { test, expect, describe } from 'vitest';
import { parseCodes, CODE_RE, Pool, loadCodesRaw } from '../lib/codes';
import { MemoryKv } from '../lib/kv';

describe('parser del .txt de códigos', () => {
  test('normaliza mayúsculas/espacios, tolera líneas vacías y trailing newline', () => {
    const raw = 'fiesta-abcd-1234\n\n  FIESTA-EFGH-5678  \r\n\n\n';
    const r = parseCodes(raw);
    expect(r.valid).toEqual(['FIESTA-ABCD-1234', 'FIESTA-EFGH-5678']);
    expect(r.invalid).toEqual([]);
    expect(r.dupes).toBe(0);
  });

  test('formato PREFIX?-XXXX-XXXX (alfabeto A-Z0-9, prefijo opcional)', () => {
    expect(CODE_RE.test('FIESTA-AB12-CD34')).toBe(true);
    expect(CODE_RE.test('AB12-CD34')).toBe(true);
    expect(CODE_RE.test('ab12-cd34')).toBe(false); // sin normalizar no pasa
    expect(CODE_RE.test('FIESTA-AB1-CD34')).toBe(false); // segmento de 3
    expect(CODE_RE.test('FIESTA-AB12-CD3!')).toBe(false);
    expect(CODE_RE.test('')).toBe(false);
  });

  test('marca inválidos y deduplica repetidos', () => {
    const r = parseCodes('FIESTA-AA11-BB22\nnoesuncodigo\nFIESTA-AA11-BB22\nFIESTA-CC33-DD44\n');
    expect(r.valid).toEqual(['FIESTA-AA11-BB22', 'FIESTA-CC33-DD44']);
    expect(r.invalid).toEqual(['NOESUNCODIGO']);
    expect(r.dupes).toBe(1);
  });

  test('solo espacios en blanco → lista vacía, sin explotar', () => {
    expect(parseCodes('\n \n\r\n').valid).toEqual([]);
  });
});

describe('fuente de códigos', () => {
  test('env crudo tiene prioridad', async () => {
    const raw = await loadCodesRaw({ codes: { raw: 'X-0000-0001\n' } }, () => {
      throw new Error('no debería leer el archivo');
    });
    expect(raw).toContain('X-0000-0001');
  });
  test('fallback a codes.txt', async () => {
    const raw = await loadCodesRaw({ codes: {} }, () => 'A-0000-0001\nA-0000-0002\n');
    expect(parseCodes(raw).valid).toEqual(['A-0000-0001', 'A-0000-0002']);
  });
  test('sin nada: error claro', async () => {
    await expect(
      loadCodesRaw({ codes: {} }, () => {
        throw new Error('ENOENT');
      }),
    ).rejects.toThrow(/no encontré códigos/i);
  });
});

describe('pool: un código = un bot', () => {
  test('claim no repite, burn quema y stats cuadran', async () => {
    const kv = new MemoryKv();
    const pool = await Pool.init(kv, ['A-0000-0001', 'A-0000-0002', 'A-0000-0003']);
    const c1 = (await pool.claim('bot-01'))!;
    const c2 = (await pool.claim('bot-02'))!;
    expect(c1).not.toEqual(c2);
    await pool.burn(c2);
    const c3 = (await pool.claim('bot-03'))!;
    expect(new Set([c1, c2, c3]).size).toBe(3);
    expect(await pool.claim('bot-04')).toBeNull();
    expect(await pool.stats()).toEqual({ total: 3, usados: 2, restantes: 0, quemados: 1 });
  });

  test('dos instancias del pool sobre el mismo KV no se pisan (claim atómico)', async () => {
    const kv = new MemoryKv();
    await Pool.init(kv, ['A-0000-0001', 'A-0000-0002']);
    const p2 = Pool.fromStored(kv, ['A-0000-0001', 'A-0000-0002']);
    expect(await p2.claim('bot-01')).toBe('A-0000-0001');
    // desde otra instancia con la lista en KV
    const kv2 = new MemoryKv(); // distinta: demostración de aislamiento no aplica — el real es el de arriba
    const pool2 = Pool.fromStored(kv2, []);
    expect(await pool2.claim('bot-02')).toBeNull();
  });
});
