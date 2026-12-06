/**
 * /api/status: JSON (por defecto) + mini-UI HTML legible.
 * Muestra: enabled, ronda, bots (id, name, avatarId, stage, pos, connected,
 * nextGestureIn, codeMasked), pool (total/usados/restantes/quemados),
 * último handoff y errores recientes. Códigos y tokens siempre enmascarados.
 */

import type { BotConfig } from './config';
import type { Kv } from './kv';
import { Pool } from './codes';
import { maskCode } from './protocol';
import { pad2 } from './util';

export interface StatusErrorEntry {
  at: number;
  kind: string;
  msg: string;
}

export interface StatusBot {
  id: string;
  name: string | null;
  avatarId: string | null;
  stage: 'street' | 'venue' | null;
  pos: { x: number; y: number } | null;
  connected: boolean;
  nextGestureInS: number | null;
  codeMasked: string | null;
  state: string;
  error: string | null;
}

export interface StatusJson {
  ok: true;
  enabled: boolean;
  round: number;
  lastTickAt: number | null;
  nextTickAt: number | null;
  lastHandoff: { round: number; at: number } | null;
  kv: string;
  pool: { total: number; usados: number; restantes: number; quemados: number };
  bots: StatusBot[];
  errores: StatusErrorEntry[];
  config: {
    botCount: number;
    meet: { x: number; y: number };
    gestureRangeS: [number, number];
    roundSeconds: number;
  };
}

/** Registra un error reciente (cap 20) para que /api/status lo muestre. */
export async function pushError(kv: Kv, kind: string, msg: string): Promise<void> {
  const raw = await kv.get('sys:errors');
  const list: StatusErrorEntry[] = raw ? JSON.parse(raw) : [];
  list.unshift({ at: Date.now(), kind, msg });
  await kv.set('sys:errors', JSON.stringify(list.slice(0, 20)));
}

export async function buildStatusJson(cfg: BotConfig, kv: Kv, kvKind: string): Promise<StatusJson> {
  const now = Date.now();
  const round = Number((await kv.get('sys:round')) ?? 0);
  const lastTickAt = Number((await kv.get('sys:lastTickAt')) ?? 0) || null;
  const handoffRaw = await kv.get('sys:handoff');
  const lastHandoff = handoffRaw ? (JSON.parse(handoffRaw) as { round: number; at: number }) : null;
  const codes = JSON.parse((await kv.get('pool:codes')) ?? '[]') as string[];
  const pool = await Pool.fromStored(kv, codes).stats();
  const errorsRaw = await kv.get('sys:errors');
  const errores = errorsRaw ? (JSON.parse(errorsRaw) as StatusErrorEntry[]) : [];

  const bots: StatusBot[] = [];
  for (let i = 1; i <= cfg.botCount; i++) {
    const id = `bot-${pad2(i)}`;
    const raw = await kv.get(`bot:${id}`);
    const st = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    if (!st) {
      bots.push({
        id, name: null, avatarId: null, stage: null, pos: null, connected: false,
        nextGestureInS: null, codeMasked: null, state: 'off (sin estado todavía)', error: null,
      });
      continue;
    }
    const stg = st.stage as 'street' | 'venue' | undefined;
    const token = typeof st.token === 'string' ? st.token : undefined;
    const err = st.error as { kind: string; msg: string; at: number } | undefined;
    const cooldown = st.cooldownUntil as number | undefined;
    // "conectado" ≈ el tick corrió hace < 90 s, tiene sesión y no está en error
    const connected = !err && !!token && !!stg && lastTickAt !== null && now - lastTickAt < 90_000;
    const nextGestureAt = st.nextGestureAt as number | undefined;
    bots.push({
      id,
      name: (st.name as string) ?? null,
      avatarId: (st.avatarId as string) ?? null,
      stage: stg ?? null,
      pos: (st.pos as { x: number; y: number }) ?? null,
      connected,
      nextGestureInS: nextGestureAt ? Math.max(0, Math.round((nextGestureAt - now) / 1000)) : null,
      codeMasked: st.code ? maskCode(st.code as string) : null,
      state: err
        ? `error: ${err.kind}`
        : cooldown && now < cooldown
          ? 'en cooldown'
          : connected
            ? stg === 'venue' ? 'en venue' : 'en calle'
            : token ? 'off (entre rondas)' : 'off',
      error: err ? err.msg : null,
    });
  }

  return {
    ok: true,
    enabled: cfg.enabled,
    round,
    lastTickAt,
    nextTickAt: lastTickAt ? lastTickAt + 60_000 : null,
    lastHandoff,
    kv: kvKind,
    pool,
    bots,
    errores,
    config: {
      botCount: cfg.botCount,
      meet: { x: cfg.meetX, y: cfg.meetY },
      gestureRangeS: [cfg.gestureMinS, cfg.gestureMaxS],
      roundSeconds: cfg.roundSeconds,
    },
  };
}

// ---------- mini-UI ----------

function esc(s: string | null | undefined): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const fmt = (ts: number | null): string => (ts ? new Date(ts).toLocaleString('es-AR') : '—');
const fmtIn = (secs: number | null): string => (secs === null ? '—' : `${secs}s`);

export function renderStatusHtml(s: StatusJson): string {
  const avisos: string[] = [];
  if (!s.enabled) avisos.push('BOTS_ENABLED=false: el tick no conecta nada y no reconecta.');
  if (s.kv === 'memoria') {
    avisos.push('KV sin configurar: el estado no persiste entre rondas (en Vercel los bots re-onboardean y queman códigos). Configurá KV_REST_API_URL y KV_REST_API_TOKEN.');
  }
  if (s.pool.total > 0 && s.pool.restantes === 0 && s.round === 0) {
    avisos.push('Pool de códigos agotado: cargá más códigos del editor.');
  }
  if (s.pool.total > 0 && s.pool.restantes < s.config.botCount) {
    avisos.push(`Quedan ${s.pool.restantes} códigos para ${s.config.botCount} bots: si algún bot necesita re-onboarding, va a quedar frenado.`);
  }

  const botsRows = s.bots
    .map(
      (b) => `<tr class="${b.connected ? 'ok' : b.state.startsWith('error') ? 'bad' : ''}">
  <td>${esc(b.id)}</td><td>${esc(b.name)}</td><td>${esc(b.avatarId)}</td>
  <td>${esc(b.stage ?? '—')}</td><td>${b.pos ? `${b.pos.x},${b.pos.y}` : '—'}</td>
  <td>${b.connected ? 'sí' : 'no'}</td><td>${fmtIn(b.nextGestureInS)}</td>
  <td>${esc(b.codeMasked ?? '—')}</td><td>${esc(b.state)}</td></tr>`,
    )
    .join('\n');

  const errRows = s.errores
    .slice(0, 10)
    .map((e) => `<tr><td>${esc(new Date(e.at).toLocaleString('es-AR'))}</td><td>${esc(e.kind)}</td><td>${esc(e.msg)}</td></tr>`)
    .join('\n');

  const poolPct = s.pool.total > 0 ? Math.round(((s.pool.usados + s.pool.quemados) / s.pool.total) * 100) : 0;

  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>Ciberdelia · bots</title>
<style>
  :root{--bg:#0d0f14;--panel:#151823;--ink:#d9e2ec;--dim:#7b8698;--neon:#7cffb2;--rose:#ff5d8f;--amber:#ffc66e}
  body{background:var(--bg);color:var(--ink);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin:0;padding:24px}
  h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;color:var(--dim);text-transform:uppercase;letter-spacing:.08em;margin:28px 0 8px}
  a{color:var(--neon)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:16px 0}
  .card{background:var(--panel);border:1px solid #232838;border-radius:10px;padding:12px}
  .k{color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em}
  .v{font-size:16px;margin-top:4px}
  .avisos{margin:12px 0}
  .aviso{background:#2b1e22;border:1px solid var(--rose);color:var(--rose);border-radius:8px;padding:8px 12px;margin:6px 0}
  .ok .aviso{border-color:var(--amber);color:var(--amber)}
  table{border-collapse:collapse;width:100%;background:var(--panel);border-radius:10px;overflow:hidden}
  th,td{padding:7px 10px;text-align:left;border-bottom:1px solid #232838;font-size:12.5px;white-space:nowrap}
  th{color:var(--dim);font-weight:400;text-transform:uppercase;font-size:11px;letter-spacing:.06em}
  tr.ok td:first-child{color:var(--neon)}tr.bad td{color:var(--rose)}
  .bar{height:10px;background:#232838;border-radius:6px;overflow:hidden;margin:6px 0}
  .bar>div{height:100%;background:linear-gradient(90deg,var(--neon),#4dd6ff)}
  .muted{color:var(--dim)}
  .badge{display:inline-block;border-radius:6px;padding:2px 8px;font-size:12px;border:1px solid}
  .badge.on{color:var(--neon);border-color:var(--neon)}
  .badge.off{color:var(--rose);border-color:var(--rose)}
</style></head><body>
<h1>Ciberdelia · bots presenciales</h1>
<span class="muted">ronda ${s.round} · server tick ${fmt(s.lastTickAt)} · próximo tick ≈ ${fmt(s.nextTickAt)} · último handoff ${s.lastHandoff ? `ronda ${s.lastHandoff.round} (${fmt(s.lastHandoff.at)})` : '—'} · KV: ${s.kv}</span>
<div style="margin-top:8px">estado: <span class="badge ${s.enabled ? 'on' : 'off'}">${s.enabled ? 'prendido' : 'apagado'}</span></div>

${avisos.length ? `<div class="avisos">${avisos.map((a) => `<div class="aviso">${esc(a)}</div>`).join('')}</div>` : ''}

<div class="grid">
  <div class="card"><div class="k">bots</div><div class="v">${s.config.botCount}</div><div class="muted">en sala: ${s.bots.filter((b) => b.connected).length}</div></div>
  <div class="card"><div class="k">gestos</div><div class="v">${s.config.gestureRangeS[0]}–${s.config.gestureRangeS[1]}s</div><div class="muted">cada bot, uniforme</div></div>
  <div class="card"><div class="k">punto de encuentro</div><div class="v">${s.config.meet.x},${s.config.meet.y}</div><div class="muted">venue 24×20</div></div>
  <div class="card"><div class="k">ronda</div><div class="v">${s.config.roundSeconds}s</div><div class="muted">cron cada 60s</div></div>
</div>

<h2>pool de códigos</h2>
<div class="muted">total ${s.pool.total} · usados ${s.pool.usados} · quemados ${s.pool.quemados} · restantes ${s.pool.restantes}</div>
<div class="bar"><div style="width:${poolPct}%"></div></div>

<h2>bots</h2>
<table><thead><tr><th>id</th><th>nombre</th><th>avatar</th><th>stage</th><th>pos</th><th>conectado</th><th>próximo gesto</th><th>código</th><th>estado</th></tr></thead>
<tbody>
${botsRows || '<tr><td colspan="9" class="muted">todavía no corrió ningún tick</td></tr>'}
</tbody></table>

<h2>errores recientes</h2>
<table><thead><tr><th>cuándo</th><th>tipo</th><th>detalle</th></tr></thead>
<tbody>
${errRows || '<tr><td colspan="3" class="muted">sin errores</td></tr>'}
</tbody></table>

<p class="muted" style="margin-top:24px">JSON: <a href="?format=json">/api/status?format=json</a> · se actualiza solo cada 30 s · tokens y códigos siempre enmascarados</p>
</body></html>`;
}
