# Ciberdelia · bots presenciales

Pre-rellena la venue de tu fiesta **Ciberdelia** con bots quietos: entran con código de invitado,
se forman en anillo cerca del punto de encuentro y tiran un gesto de vez en cuando. Nada más.

- **Sí** hace: presencia continua (handoff por token), `move.goto` al punto de encuentro una sola vez,
  `bubble.send` ocasional con jitter, `/api/status` legible, modo local persistente.
- **No** hace (prohibido por el contrato): chat, wall, acciones, `/admin/*`. El cliente manda
  **solo 4 tipos de frame**: `session.hello`, `code.redeem`, `move.goto`, `bubble.send`.
- Protocolo relevado contra **Ciberdelia 0.9.9**. Si el servidor cambia algo no listado, queda
  visible en `/api/status` y en los logs (no se adivina).
- Códigos y tokens **siempre enmascarados** en logs y status (`FIESTA-…-34`, `a1b2c3…`).

---

## Cómo funciona (en 30 segundos)

Vercel Functions no mantiene WebSockets abiertos para siempre, así que el sistema corre en
**rondas con handoff**:

```
Cron de Vercel (cada 60 s) ──► /api/cron/tick
                                 │  ronda: conecta los N bots (50 s), después cede
                                 │
        ┌────────────────────────┴────────────────────────┐
        ▼                                                  ▼
   wss://<tu-host>/ws                        KV (Upstash): token, código,
   (Ciberdelia 0.9.9)                        pos, nextGestureAt, pool, ronda…
```

1. Cada tick conecta los bots **con el mismo token de sesión** de la ronda anterior (guardado en KV).
   Al hacer `hello` con un token vigente, el servidor reemplaza el socket viejo (al viejo le llega
   `4001`): el avatar **nunca sale de la sala**, sin parpadeos.
2. La ronda vive `ROUND_SECONDS` (default 50 s) y cede ordenadamente. Entre el cierre y el tick
   siguiente hay ~10 s de gap que cubre la **gracia de 30 s** del servidor.
3. Sesión nueva (primera vez o expirada > 12 h): onboarding completo = `hello` con perfil
   (nombre + avatar) y canjeo de un **código fresco sin usar** (un código = un bot, jamás reutilizado).
4. Cada bot camina una sola vez al punto de encuentro (`MEET_X`,`MEET_Y`) con un offset determinístico
   (espiral de ángulo dorado, radio 1–3 tiles) para que se vean como grupo natural, y ahí se queda quieto.
5. Cada tanto (uniforme entre `GESTURE_MIN_S` y `GESTURE_MAX_S`) tira un emoji ponderado de la lista
   de 20. El `nextGestureAt` vive en KV, así que sobrevive los handoffs sin sincronizarse en masa.

---

## Requisitos

- Tu servidor Ciberdelia andando, con su URL base (ej. `https://fiesta.tudominio.com`).
- El `.txt` de códigos que exporta el editor de Ciberdelia (una línea por código).
- Cuentas: **GitHub** (gratis), **Vercel** (gratis o Pro, ver la sección del cron),
  **Upstash** (gratis, para el KV).
- Para el modo local: Node 20 o newer.

---

## Deploy en Vercel, paso a paso (para no-programadores)

### 1) Crear el KV en Upstash (2 minutos)

1. Entrá a <https://console.upstash.com> → **Create database** → tipo **Redis**.
2. Nombre libre (ej. `ciberdelia-bots`), región cercana, plan **Free** → **Create**.
3. Entrá a la base → pestaña **REST API** → copiá dos valores:
   - `UPSTASH_REDIS_REST_URL` (empieza con `https://...`)
   - `UPSTASH_REDIS_REST_TOKEN` (un string largo)

Son exactamente los que van en las variables `KV_REST_API_URL` y `KV_REST_API_TOKEN` del paso 3.

### 2) Subir este repo a GitHub

1. Descargá/descomprimí esta carpeta (`ciberdelia-bots`).
2. En GitHub: **New repository** → nombre libre (ej. `ciberdelia-bots`) → **Private** → Create.
3. En la página del repo vacío: **uploading an existing file** → arrastrá **todo el contenido** de la
   carpeta (no la carpeta misma) → **Commit changes**.

> Importante: `codes.txt` y `.env` están en `.gitignore` — si los arrastrás igual, GitHub no los sube.
> Los códigos van igualmente como variable de entorno en el paso siguiente, no hace falta subirlos.

### 3) Importar en Vercel y configurar variables

1. En <https://vercel.com> → **Add New → Project** → importá el repo `ciberdelia-bots` →
   Framework Preset: **Other** (se detecta solo) → no toques nada más todavía.
2. Antes de Deploy, abrí **Environment Variables** y cargá:

| Variable | Valor | Obligatoria |
|---|---|---|
| `SERVER_URL` | Base de tu Ciberdelia, ej. `https://fiesta.tudominio.com` | sí |
| `BOTS_CODES` | **El contenido entero del .txt del editor, pegado** (un código por línea) | sí (o `BOTS_CODES_URL` o `codes.txt`, ver abajo) |
| `KV_REST_API_URL` | El `UPSTASH_REDIS_REST_URL` de Upstash | sí |
| `KV_REST_API_TOKEN` | El `UPSTASH_REDIS_REST_TOKEN` de Upstash | sí |
| `BOT_COUNT` | Cuántos bots (default `12`, ver "Dimensionar" más abajo) | no |
| `MEET_X` / `MEET_Y` | Punto de encuentro en tiles (default `12` / `10`; venue es 24×20) | no |
| `GESTURE_MIN_S` / `GESTURE_MAX_S` | Rango del intervalo de gestos (default `45` / `120`) | no |
| `ROUND_SECONDS` | Vida de cada ronda (default `50`; dejale margen al cron de 60 s) | no |
| `BOTS_ENABLED` | Kill-switch: `true` / `false` | no |
| `BOT_NAMES` | Nombres separados por coma (default: lista curada rioplatense) | no |
| `CRON_SECRET` | Si la seteás, el tick exige `Authorization: Bearer <valor>` (o `?key=`) | no |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` | no |

3. **Deploy**. El build es rapidito (no hay nada que compilar).

### 4) Verificar

- Abrí `https://<tu-proyecto>.vercel.app/api/status` → tenés que ver la mini-UI con los bots,
  el pool y (después del primer tick) `ronda 1`.
- En el cliente real de Ciberdelia, a los ~3 minutos tenés que ver los bots en grupo cerca del
  punto de encuentro, quietos, con nombre y avatar distintos.
- El JSON está en `/api/status?format=json`.

### 5) El cron (el punto que más importa según tu plan)

**Plan Pro (o superior):** no hacés nada. `vercel.json` ya declara el cron cada minuto apuntando a
`/api/cron/tick` y Vercel lo dispara solo. Fin.

**Plan Hobby (gratis):** Vercel limita los crons a **una vez por día** y el deploy **falla** con un
cron por minuto ("Hobby accounts are limited to daily Cron Jobs"). Dos pasos para saltearlo gratis:

1. Abrí `vercel.json` y **borrá** el bloque `"crons": [...]` entero (dejá el resto). Guardá y subí el cambio.
2. Creáte cuenta gratis en <https://cron-job.org> → **Create Cronjob**:
   - **URL**: `https://<tu-proyecto>.vercel.app/api/cron/tick`
   - **Schedule**: every 1 minute (Advanced → `* * * * *`)
   - **Request method**: GET
   - Si seteaste `CRON_SECRET`: abrí **Advanced → Headers** y agregá el header
     `Authorization` = `Bearer <tu CRON_SECRET>` (o más simple: la URL con `?key=<tu CRON_SECRET>`).

> Sin `CRON_SECRET`, cualquier que conozca la URL puede disparar un tick. No es grave (el handoff
> hace que no se dupliquen bots), pero si querés cerrarla, seteala.

---

## Uso local (sin Vercel)

```bash
npm install
cp .env.example .env        # y completá SERVER_URL, KV_* si querés probar contra producción
cp codes.txt.example codes.txt   # y pegá códigos de prueba (NO lo subas a git)
```

| Comando | Qué hace |
|---|---|
| `npm run bots` | Modo persistente: los bots corren de corrido, sin cron (ideal para staging, o Fly/Render/Railway). Ctrl+C cede ordenadamente. |
| `npm run tick` | Una ronda suelta (lo mismo que el cron), para probar handoffs: corralo dos veces y vas a ver "retomo sesión con token …". |
| `npm run mock` | Servidor falso de Ciberdelia en `http://127.0.0.1:8787` para probar sin tu server real (`SERVER_URL=http://127.0.0.1:8787 npm run bots`). |
| `npm run status` | Estado en JSON (o `FORMAT=html npm run status` para la mini-UI). |
| `npm test` | Suite completa: parser de códigos, envelope, máquina de estados contra WS mockeado, handoff. |
| `npm run typecheck` | Chequeo de tipos. |

**KV local:** si no configurás `KV_REST_API_URL`/`KV_REST_API_TOKEN`, el modo local usa un
archivo `.kv-state.json` (gitignored) para persistir entre corridas — así `npm run tick` dos veces
no quema códigos de más. `KV_FILE` cambia la ruta. En Vercel **sin** KV configurado el sistema se
niega a correr de forma útil: `/api/status` te avisa en rojo.

---

## Leer `/api/status`

- **estado** (`prendido`/`apagado`): refleja `BOTS_ENABLED`.
- **ronda / server tick / próximo tick / último handoff**: el pulso del cron.
- **pool de códigos**: total, usados, quemados (`bad_code`), restantes.
- **cada bot**: nombre, avatar, stage (`venue`/`street`), pos, conectado, próximo gesto en X s,
  código enmascarado, estado (`en venue`, `en calle`, `en cooldown`, `error: <tipo>`).
- **errores recientes**: lo último que salió mal (con timestamp y tipo).
- Avisos grandes arriba: KV faltante, pool agotado, bots frenados.

---

## Prender / apagar todo

- `BOTS_ENABLED=false` en Vercel (Settings → Environment Variables → Redeploy): el tick deja de
  conectar y de reconectar. Los avatares caen cuando venza la gracia (~2 min máximo: 60 s de cron
  + 30 s de gracia). Volver a `true` restaura la presencia solo (mismos tokens, sin códigos nuevos).
- En local: frená `npm run bots` con Ctrl+C (cede ordenadamente) o setea `BOTS_ENABLED=false` en `.env`
  al arrancar.

---

## Dimensionar `BOT_COUNT`

- Hard cap 60 y la venue tiene 150 sesiones: **dejá lugar a los humanos**. Sugerencia del contrato:
  bots ≤ 20 % de la concurrencia humana esperada (si esperás 60 personas → 12 bots, el default).
- Un bot consume: 1 código (una sola vez), 1 cupo de venue mientras viva, y ~1 gesto cada 45–120 s.

---

## Estructura del repo

```
api/cron/tick.ts      ← endpoint del cron (una ronda por invocación)
api/status.ts         ← GET /api/status (HTML + JSON)
lib/bot.ts            ← máquina de estados por bot (offline→hello→redeem→goto→idle→handoff)
lib/round.ts          ← runner de rondas (cron y modo persistente comparten esto)
lib/kv.ts             ← KV: Upstash REST / archivo local / memoria
lib/codes.ts          ← parser del .txt + pool (claim atómico HSETNX: un código = un bot)
lib/protocol.ts       ← envelope {t,d}, 40 avatares, 20 emojis, máscaras
lib/ring.ts           ← punto de encuentro + anillo determinístico + vecinos de fallback
lib/status.ts         ← armado del JSON + mini-UI
scripts/bots.ts       ← npm run bots (persistente)
scripts/tick.ts       ← npm run tick (una ronda)
scripts/mock-server.ts← npm run mock (Ciberdelia de mentira)
tests/                ← vitest: 44 tests, incl. servidor WS mockeado y handoff
```

---

## Consumo y costo del KV

Con `BOT_COUNT=12` y gestos 45–120 s, el sistema hace **~13–15 comandos/min** (~20 mil/día,
~600 mil/mes): 1 `MGET` de los estados, 4 escrituras de sistema (ronda, tick, handoff, pool) y
~9 escrituras de gestos. El free tier de Upstash incluye **500 mil comandos/mes**; si te pasás,
el excedente sale ~US$0,20 por cada 100 mil (centavos). Si querés quedar cómodo dentro del free:
subí `GESTURE_MIN_S`/`GESTURE_MAX_S` (menos escrituras) o bajá `BOT_COUNT`.
Las vistas de `/api/status` (~15 lecturas) son despreciables salvo que las dejés refrescando solo todo el día.

---

## Problemas comunes

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| Deploy falla con "Hobby accounts are limited to daily Cron Jobs" | Plan Hobby + cron por minuto | Borrá el bloque `crons` de `vercel.json` y usá cron-job.org (sección 5) |
| `/api/status` en rojo: "KV sin configurar" | Faltan `KV_REST_API_URL`/`KV_REST_API_TOKEN` | Cargalas y redeploiá. Sin KV los bots re-onboardearían cada tick y quemarían códigos: mejor no prender el cron hasta tenerlas |
| "tenés N códigos y pedís M bots" | Pool insuficiente para `BOT_COUNT` | Exportá más códigos del editor o bajá `BOT_COUNT` |
| Bot en `error: token_conflict` | Un `4001` fuera de handoff: token duplicado/comprometido (o dos sistemas corriendo a la vez con el mismo KV) | Frená una de las fuentes. El bot reintenta solo tras 30 min |
| `code_full` en status | La venue está llena (capacidad 150) | Normal: el bot reintenta en la ronda siguiente sin quemar códigos |
| Pool agotado pero bots off | Se acabaron los códigos sin usar | Cargá más (más códigos en `BOTS_CODES` + redeploy) |
| Los bots no aparecen | Cron no corriendo: revisá "próximo tick" en status | Plan Hobby: ¿borraste los crons y configuraste cron-job.org? ¿El header `Authorization` está bien? |
| Dos bots con el mismo nombre | Server rechazó y probó variantes | Solo pasa si `BOT_NAMES` tiene repetidos; el sistema reintentó 5 veces y frenó |
| Quiero resetear un bot de cero | — | Borrá su clave `bot:bot-NN` en Upstash (o el archivo `.kv-state.json` local) |

---

## Tests

`npm test` corre 44 tests con vitest, entre ellos:

- **Parser del .txt**: trailing newline, líneas vacías, mayúsculas, inválidos, duplicados.
- **Envelope**: frames exactos `{t,d}` sin campos de más, ≤ 4096 bytes, solo los 4 tipos.
- **Máquina de estados** (WS mockeado real en localhost): `hello → redeem → goto → idle → gesto`,
  reintento de nombre (`bad_name`), `bad_code` con espaciado ≥ 15 s, `code_full` sin quemar códigos,
  `move_blocked` con vecinos de fallback.
- **Handoff**: segundo `hello` con el mismo token reemplaza el socket (4001 esperado en el viejo),
  conserva `nextGestureAt`, no re-canjea el código; `4001` fuera de handoff frena el bot y alerta.

---

## Criterios de aceptación (cómo verificarlos)

- [ ] Deploy + env vars + cron → en ≤ 3 min, `BOT_COUNT` avatares quietos cerca de (`MEET_X`, `MEET_Y`),
      con nombre y avatar distintos → miralo desde un cliente real y en `/api/status`.
- [ ] Apagar y prender el cron no duplica bots ni quema códigos: el pool "usados" queda igual
      (handoff por token; probado en `tests/handoff.test.ts`).
- [ ] En 10 min de status, cada bot tira 3–8 gestos con jitter real (intervalo uniforme 45–120 s;
      el `nextGestureAt` persiste en KV y no se resetea al reconectar).
- [ ] `/api/status` refleja bots, pool, handoff y errores, con códigos/tokens enmascarados.
- [ ] `BOTS_ENABLED=false` → sala sin bots en ≤ 2 min (60 s de cron + 30 s de gracia);
      volver a `true` recupera presencia solo.
- [ ] Ningún mensaje fuera de los 4 tipos permitidos: verificable con `LOG_LEVEL=debug` (y los tests
      lo asertan contra el server mockeado).

---

## Notas de protocolo (resumen del contrato)

- Envelope siempre `{"t": "<tipo>", "d": {…}}`, JSON stringify, máx 4096 bytes, 30 msg/s por conexión.
- Heartbeat: ping del servidor cada 15 s → el cliente `ws` responde pong automáticamente (no se deshabilita).
- Cierres: `1012` = restart → reconexión con backoff 1/2/5 s (máx 30). `4001` = sesión reemplazada:
  esperado durante handoff propio; fuera de handoff → frenar el bot y alertar.
- `code.redeem`: 5 intentos fallidos por minuto → reintentos espaciados ≥ 15 s; `bad_code` quema y
  pasa al siguiente (máx 3 por bot); `code_full` → backoff a la próxima ronda sin quemar otros códigos.
- `move.goto`: un solo envío por onboarding, enteros 0–23 / 0–19; ante `move_blocked`/`move_too_far`
  se prueban hasta 8 vecinos en anillos crecientes.
- Sesiones: gracia de reconexión 30 s, TTL 12 h (cada handoff renueva `lastSeen`, así que la sesión
  no expira mientras el cron viva).
- Idioma de logs/UI: español rioplatense, como el servidor.
