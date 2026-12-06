/**
 * GET /api/status — estado del sistema de bots.
 * HTML legible por defecto; JSON con `?format=json` o `Accept: application/json`.
 * Solo lectura: no abre sockets, no consume códigos.
 */

import { loadConfig } from '../lib/config';
import { getKv } from '../lib/kv';
import { buildStatusJson, renderStatusHtml } from '../lib/status';

type VercelReq = {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status(code: number): VercelRes;
  setHeader(k: string, v: string): VercelRes;
  json(body: unknown): VercelRes;
  end(body?: string): VercelRes;
};

export default async function handler(req: VercelReq, res: VercelRes): Promise<VercelRes> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    return res.status(500).json({ ok: false, error: (e as Error).message });
  }
  const { kv, kind: kvKind } = getKv(cfg);
  try {
    const st = await buildStatusJson(cfg, kv, kvKind);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const accept = req.headers.accept;
    const acceptStr = Array.isArray(accept) ? accept[0] : accept;
    const wantsJson = url.searchParams.get('format') === 'json' || (acceptStr ?? '').includes('application/json');
    if (wantsJson) return res.status(200).json(st);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.status(200).end(renderStatusHtml(st));
  } catch (e) {
    return res.status(500).json({ ok: false, error: `no pude leer el estado: ${(e as Error).message}` });
  }
}
