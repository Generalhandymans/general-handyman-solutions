# V123-PARCHE — PARCHE DE ESTABILIDAD (la "big patch")

**Estado: CONSTRUIDO Y PROBADO EN LOCAL — NO PUBLICADO.** Esperando el "dale" de Gabriel, igual que v122 (producción sigue en v121). Este parche se construye SOBRE el estado local actual (v122 incluido). No toca `app/data.json`.

Orden de Gabriel (2026-12-03): la página debe funcionar siempre, sola, 24/7 — sin que él tenga que pedir el arreglo cada vez. Su miedo concreto: que un cliente pague y un bug haga que GHS no reciba/registre el dinero.

---

## 1. LA CAUSA RAÍZ (probada, no sospechada)

**El secreto de firma del webhook no coincide con el secreto del endpoint vivo en Stripe.**

Evidencia (dashboard de Stripe, 2026-12-03 ~8:52 AM PT):
- Ambos endpoints aparecían **Disabled**, con **97/97 entregas fallidas** en la semana (100% de error); los fallos recientes eran en su mayoría eventos `invoice.payment_failed`.
- Al **reenviar un evento real y firmado** (`evt_1UhUvBLu9cCIcixBC7eoNOpX`, `invoice.payment_failed`) al endpoint apex, la app respondió **HTTP 400 `{"error":"bad signature"}`** — idéntico a la respuesta de una prueba sin firma. La firma de Stripe es válida; el secreto configurado en la app no es el de ese endpoint.
- El endpoint apex (`https://generalhandymans.app/api/stripe/webhook`, id `we_1UX7hMLu9cCIcixBXwI9oLp6`) fue **reactivado** en esa sesión y quedó **Active**. El endpoint del subdominio `app.` quedó **Disabled** (ver §5).

Consecuencia: desde el 23 de noviembre, CADA entrega — pagos reales incluidos — moría en la verificación de firma, hasta que Stripe desactivó los endpoints el 2 de diciembre. Los "timeouts / other errors" del historial de Stripe son ruido secundario (ver §3); el bloqueador probado es el secreto.

El diseño del handler NO es el problema: la verificación es HMAC-SHA256 sobre el cuerpo crudo con comparación de tiempo constante (`verifyStripeSig`, server.js:2737) y los pagos se registraban bien antes del 23 de noviembre.

### ⚠️ PASO DE DESPLIEGUE OBLIGATORIO (Gabriel, en Render + Stripe)

> **Alinear la variable de entorno `STRIPE_WEBHOOK_SECRET` en Render con el "signing secret" del endpoint `we_1UX7hMLu9cCIcixBXwI9oLp6`.**
> En Stripe: Developers → Webhooks → endpoint `generalhandymans.app/api/stripe/webhook` → *Signing secret* → Reveal → copiar ese valor (`whsec_…`) y pegarlo en Render → servicio `general-handyman-solutions-app` → Environment → `STRIPE_WEBHOOK_SECRET` → Save (redeploy).
>
> **Ruta sin caída (nueva en v123):** pegar primero el secreto correcto en **`STRIPE_WEBHOOK_SECRET_2`** y redeployar — la app acepta AMBOS secretos, así las entregas se recuperan sin tocar el primario; después, con calma, se pone el mismo valor en `STRIPE_WEBHOOK_SECRET` y se limpia el `_2`.
>
> Sin este paso, el endpoint apex —aunque Active— seguirá rechazando todo con 400 y Stripe lo volverá a desactivar.

## 2. DEFECTOS REALES ENCONTRADOS EN EL CÓDIGO (y corregidos)

1. **Un evento "veneno" ganaba un 500 y el endpoint moría por reintentos.** La ruta del webhook (antes server.js:10541-10547) respondía `500 webhook handler failed` si `handleStripeEvent` lanzaba. Stripe reintenta el mismo evento por días → más fallos → desactivación. **Ahora:** todo evento con firma válida recibe **200 siempre**; el fallo se registra (consola + auditoría + notificación admin, máx. 1/hora), se guarda el evento en `db.stripeFailedEvents` para replay, y el dinero queda cubierto por las rutas redundantes (verificación al regresar de Stripe, auto-reparación del carrito v94, endpoints de confirmación de membresía).
2. **El registro de deduplicación consumía el evento ANTES de procesarlo.** `handleStripeEvent` anota el `event.id` al entrar (server.js:4223); si el procesamiento lanzaba a la mitad, la reentrega de Stripe entraba, veía el id y salía sin procesar — asentamiento parcial perdido en silencio. **Ahora:** al registrar un fallo se **retira el id del registro**, así el replay (o una reentrega) sí reprocesa el evento.
3. **Un solo secreto de firma = un solo punto de fallo silencioso.** Solo existía `STRIPE_WEBHOOK_SECRET` (server.js:1369). **Ahora:** `STRIPE_WEBHOOK_SECRET_2` (server.js:1379) como segundo secreto aceptado, con rotación sin caída; si un evento verifica con el secundario, queda anotado en el log. Los rechazos ahora registran **qué secretos están configurados (solo nombres, jamás valores) y el id del evento rechazado** (server.js:~10650).
4. **Faltaba la red de `uncaughtException`.** Existía `unhandledRejection` (v80.7) pero un throw síncrono en un timer/callback mataba el proceso → restart de Render → cold start → timeouts de webhook. **Ahora:** `process.on('uncaughtException', …)` que registra y mantiene el proceso vivo (server.js:6811), la misma disciplina de v80.7.
5. **El arranque podía colgar para siempre.** El servidor solo escucha DESPUÉS de cargar el estado de Supabase (server.js:11436) y ese fetch no tenía timeout: un Supabase colgado = la página nunca abre el puerto. **Ahora:** `AbortSignal.timeout(15000)` (server.js:58); el timeout cae en la puerta segura existente (load 'failed' → `save()` se niega a sobrescribir el estado cloud).
6. **`readRawBody` decodificaba por trozos** (`b += c`, server.js:2575): un carácter UTF-8 multibyte partido entre dos paquetes TCP se convertía en caracteres de reemplazo y corrompía la entrada del HMAC — causa latente de "bad signature" intermitente. **Ahora:** `Buffer.concat` y una sola decodificación (server.js:2585). (No es la causa del apagón — el secreto sí — pero elimina una clase entera de falsos rechazos.)

## 3. LO QUE YA ESTABA SÓLIDO (verificado, sin cambios)

- **Verificación de firma:** HMAC-SHA256, `timingSafeEqual`, tolerancia de 300 s; firma genuinamente mala → 400, con alarma admin (v94). El bug del "cuerpo ya parseado" NO existe: el webhook lee el cuerpo crudo antes de cualquier parseo.
- **Deduplicación por id de evento** (registro de 1,000 ids, v101 M5) + asentamientos idempotentes en cada rama (carrito, factura, membresía, PI).
- **`save()` a prueba de corrupción:** escritura local atómica (tmp + rename, v101) y escrituras a Supabase serializadas por una sola cola (`sbQueue`). Nada que arreglar.
- **Redundancia de asentamiento (v94):** el carrito verifica su sesión de Stripe al abrirse y se auto-repara; las páginas de factura/invitación verifican su sesión al regreso; `homecare-confirm` / `membership-confirm` verifican la suscripción contra Stripe a demanda. Las membresías SÍ están cubiertas por estas rutas de confirmación; lo único que dependía solo del webhook eran los eventos de ciclo de vida (renovaciones, fallos de cobro) — por eso el replay de v123 importa.
- **Emails fuera del camino crítico:** `fireAutomation` es fire-and-forget; `stripeApi`/`stripeGet` ya tenían timeout de 20 s.
- **`/api/health` ya es barato** (sin I/O) — nada que optimizar en código.

## 4. LO NUEVO, EN RESUMEN (todo en `app/server.js`)

- Webhook: 200 garantizado para eventos con firma válida; eventos fallidos guardados (máx. 50, con cuerpo crudo) en `db.stripeFailedEvents`.
- `GET /api/admin/stripe/webhook-failed` — lista de eventos fallidos (sin cuerpos) para el admin.
- `POST /api/admin/stripe/webhook-replay` — reprocesa los eventos guardados y borra los que ya asientan; los que siguen fallando quedan guardados y sin consumir.
- `GET /api/admin/system` ahora incluye `stripeWebhook: { processedEvents, failedEvents, lastFailureAt }`.
- Doble secreto de firma (`STRIPE_WEBHOOK_SECRET` + `STRIPE_WEBHOOK_SECRET_2`) y logs de rechazo con nombres de secretos + id de evento (sin valores).
- Red `uncaughtException`, timeout de 15 s en la carga de arranque, `readRawBody` con `Buffer.concat`.

## 5. FUERA DEL CÓDIGO (decisiones/acciones de Gabriel)

- **Endpoint `app.generalhandymans.app`:** corta la conexión (respuesta vacía, verificado) — es un problema de DNS/redirección del subdominio, NO de código. Quedó Disabled en Stripe; la acción limpia es **borrar ese endpoint en el dashboard** para que deje de contar como fallo. El apex es el único endpoint que debe existir.
- **Plan de hosting:** `app/render.yaml` declara **`plan: free`** — el free tier de Render duerme el servicio y cada despertar es un cold start largo; es la explicación probable de los timeouts históricos de Stripe y de la sensación de que "la página se cae". Subir a un plan siempre-activo es decisión y gasto de Gabriel; el código no puede compensar un servidor dormido.
- **Paso de despliegue del §1** (alinear `STRIPE_WEBHOOK_SECRET`) — sin eso, ningún parche recupera las entregas.

## 6. EL DEFECTO DE LOS TÉRMINOS (cláusula 13) — NO EXISTE EN EL CÓDIGO ACTUAL

Se reportó que los Términos saltan del 12 al 14. En la fuente local actual, `app/public/index.html` líneas 529–542, las cláusulas corren **1 → 14 completas**, con la 13 ("Changes to these terms") presente en la línea 541. El salto visto en vivo corresponde al archivo viejo servido por producción (v121); el archivo actual ya lo trae corregido y el arreglo viajará con la próxima publicación aprobada. **No se hizo ningún cambio por este punto.**

## 7. TESTS

Suite completa del repo (método estándar: copia limpia, `APP_DIR` apuntado a la copia, datos de prueba limpios):

- **Corrida 1: PASS 2227 / FAIL 0**
- **Corrida 2: PASS 2227 / FAIL 0** (idénticas)

Base v122: 2212. **+15 tests nuevos de v123**, entre ellos:
- Tipo de evento desconocido → 200; evento sin `data.object` → 200.
- Firma mala → 400 (se mantiene el único rechazo legítimo).
- Evento veneno con firma válida (cuerpo no-JSON) → **200** (antes 500), queda contado en `/api/admin/system` y listado en `webhook-failed`.
- El mismo evento entregado dos veces se procesa **una** sola vez (el contador de procesados crece exactamente 1).
- Replay: prohibido sin admin (401/403); con admin corre y reporta con honestidad el evento imparseable como "sigue fallando".
- **Multi-secreto en vivo** (servidor dedicado con ambos secretos): firmado con el primario → 200; firmado con `STRIPE_WEBHOOK_SECRET_2` → 200; firmado con un tercer secreto desconocido → 400.
