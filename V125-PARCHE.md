# v125 — Sistema de Dispatch (SPEC + BUILD NOTES — Partes 1, 1.5, 2 y 3 + photo gate + extras C–F construidos en local, SIN publicar)
**Pedido por:** Gabriel, 2026-12-04 (diseño) / 2026-12-06 (arranque de sesión)
**Propósito, en sus palabras:** hacerle el dispatch FÁCIL a su primer hombre de oficina (Digipot), pa' que Gabriel deje de ser el cuello de botella.

---

## BUILD NOTES — Parte 1 (fundación) — construida 2026-12-07, solo local

**Suite:** baseline v124 = PASS 2244 / FAIL 0 → con Parte 1 = **PASS 2268 / FAIL 0** (+24 pruebas v125). Nada publicado: sin push, sin tocar `app/data.json`; Gabriel prueba en su teléfono y decide.

### Qué se construyó
1. **El rol `dispatcher`** en el modelo de usuarios existente. Sin signup público: `/api/signup` sigue convirtiendo todo rol no-worker en `customer` (probado — pedir `role:'dispatcher'` en el signup público aterriza como customer). La cuenta SOLO nace desde el admin.
2. **LA PARED (server-side, arriba del router):** una sesión dispatcher solo alcanza `/api/login`, `/api/logout`, `/api/me`, `/api/me/lang`, `/api/auth/forgot`, `/api/auth/reset` y `/api/dispatch/*`. Todo lo demás bajo `/api/` — admin, Stripe/dinero, CRM, el mapa maestro de técnicos, superficies de worker/customer, el SSE — responde **403**. La pared vive en la entrada de `handleRequest`, así que toda ruta futura nace amurallada; la lista de permitidas es la única puerta.
3. **Controles de Gabriel (admin):**
   - `GET /api/admin/dispatchers` — lista + el % de comisión vigente.
   - `POST /api/admin/dispatchers` {name, email, password?} — crea la cuenta (activa, **Fase A**). La contraseña es DEL despachador: Gabriel puede fijar la primera, o dejarla en blanco y el servidor genera una temporal que se devuelve **una sola vez** en la respuesta pa' que Gabriel se la pase. El despachador la puede resetear solo desde el "forgot password" de siempre. Nadie comparte la clave de Gabriel.
   - `PATCH /api/admin/dispatchers/:id` {status} — `disabled` **invalida sus sesiones en el acto** (la regla del worker desactivado, v101 M14) y el login de un dispatcher deshabilitado responde el 401 genérico de siempre (no filtra que la cuenta existe ni por qué). `active` lo reactiva.
   - **% de comisión** en `db.settings.dispatcherCommissionPct` vía el `POST /api/admin/settings` existente (validado 0–100). **Default 5** (la petición de Digipot, NO un acuerdo) hasta que Gabriel fije el suyo. La acumulación de comisiones es parte posterior — la Parte 1 solo guarda y sirve el ajuste.
4. **La pantalla del despachador:** `dispatchBox` en la SPA (tema dark, toggle EN|ES sobre el interruptor único de idioma de la app — un idioma a la vez), alimentada por `GET /api/dispatch/home` → {user, phase:'A', commissionPct, queue: []}. La cola real es la Parte 2; hoy muestra el estado vacío bilingüe. En el admin, la tarjeta "Dispatchers (v125)" trae el % editable, la lista con Disable/Reactivate y el alta.
5. **Todo firmado:** login del dispatcher, altas, bajas, reactivaciones y el cambio de % caen en el audit log existente (`auth.login`, `dispatcher.create`, `dispatcher.disable`, `dispatcher.reactivate`, `admin.settings`) — visibles en el panel "Security & activity log" de Gabriel.
6. SW cache → `ghs-app-v125` (y los pins estáticos de la suite actualizados, como en cada versión).

### Desviaciones de la spec
- Ninguna de fondo. Nota: el login del dispatcher SÍ pasa por el throttle genérico de logins y su baja también mata sesiones ya vivas (más estricto que la spec, a propósito).

## BUILD NOTES — Parte 1.5 (canal directo admin↔dispatcher + archivos) — construida 2026-12-07, solo local

**Pedido por:** Gabriel, 2026-12-07 (a mitad de la sesión de la Parte 1).
**Suite final (Partes 1 + 1.5): PASS 2280 / FAIL 0** (baseline 2244 + 24 de la Parte 1 + 12 de la 1.5).

### Qué se construyó
- **Un hilo privado por despachador** (`db.dispatchThreads`), modelado en los hilos de mensajes por job: mensajes en el registro, mismo freno de ritmo (120/10 min), mismo tope (500 mensajes), notificaciones al otro lado.
- **Adjuntos con la mecánica de la app** (data URLs), extendida de fotos a documentos: imágenes validadas con el validador estructural de fotos existente; documentos con lista cerrada de mimes (PDF, Word, Excel, txt, csv); tope ~5 MB por archivo, máx. 4 por mensaje. Un ejecutable o cualquier otro mime → 400.
- **Rutas:** `GET /api/dispatch/thread` + `POST /api/dispatch/thread/messages` (el despachador), `GET|POST /api/admin/dispatchers/:id/thread[/messages]` (Gabriel), y la descarga `GET /api/dispatch/files/:attId` que sirve los bytes con su mime y nombre.
- **Sellado por dueño:** el payload del hilo trae solo metadatos del adjunto (id, nombre, mime, tamaño, url) — nunca el data URL crudo. La ruta de archivo exige que el archivo viva en el hilo DEL despachador que lo pide: el archivo de otro despachador → **403**; customer → 403; anónimo → 401; id inventado → 404. Gabriel (admin) puede bajar cualquier archivo del canal. Ningún otro almacén de archivos de la app es alcanzable pa'l rol (la pared).
- **El adjunto vive en su mensaje** (registro con id propio `ATT-…`), listo pa' que una parte posterior enlace una work order enviada directo a la cola de dispatch.
- **UI:** en la pantalla del despachador, sección "Messages from the Team / Mensajes del Team" con el hilo, descarga de archivos (fotos en línea, documentos como descarga) y caja de respuesta con adjuntos (él puede devolver, p. ej., la hoja de cierre firmada). En el admin, cada despachador trae su botón "💬 Files & messages" con el mismo hilo y envío de texto + archivos.
- **Firmado:** cada mensaje (ambas direcciones) cae en el audit como `dispatch.message` con el detalle de archivos adjuntos.
- **La baja también mata el canal:** al deshabilitar, las sesiones mueren y el token viejo recibe 401 en el hilo y en los archivos (probado).
- Pruebas nuevas de la 1.5: envío admin con PDF, lectura/descarga exacta de bytes por el dueño, negación cruzada entre despachadores, negación a customer/anónimo, respuesta del despachador con foto, rechazos (ejecutable, mensaje vacío), muerte del canal al deshabilitar, y la firma en el audit.
- **Pin estático actualizado (v101 BAJA-21):** la suite contaba exactamente 2 rutas de mensajes con el freno `msg:` + tope de 500; el canal es la tercera ruta con el MISMO freno y el MISMO tope, así que el pin subió a 3 con la nota en el nombre de la prueba (misma doctrina que los pins actualizados en v124).

## BUILD NOTES — Parte 2 (la cola real + work orders activas + cimientos de radio/mapa) — construida 2026-12-07, solo local

**Suite final (Partes 1 + 1.5 + 2): PASS 2316 / FAIL 0** (baseline 2280 + 36 pruebas nuevas de la Parte 2). Nada publicado: sin push, sin tocar `app/data.json`; Gabriel prueba en su teléfono y decide.

### La cola real (la pantalla del despachador)
- **Es una VISTA, no una copia:** `dispatchQueueSections()` deriva cada fila por request de los mismos registros que lee el admin de Gabriel (CRM `crmAllCustomers`/`crmRow`, carritos, `db.requests`, `db.jobs`) — nunca se duplica data y nunca puede desalinearse. `GET /api/dispatch/home` ahora sirve `sections` + `counts` + la `queue` plana de seguimiento (leads → carritos → órdenes → hoy); las work orders viajan en su propia sección.
- **Las 4 secciones, en el orden de la spec §2:** (a) leads CRM en etapa `nuevo`, el que más espera primero · (b) carritos abiertos sin depósito — la MISMA selección del cart-rescue (`crmCartDepositDue > 0`), depósito mayor primero · (c) órdenes con dinero adentro (`payment.status` deposit/paid) SIN técnico asignado — un job posteado sin reclamar sigue contando; sale de la sección solo cuando un job trae `assignedWorkerId` · (d) jobs de HOY (`schedDate` = día UTC de hoy, la convención de la app) que necesitan cierre: asignados en curso = fotos pendientes; Done con depósito que aún guarda saldo = el cobro del saldo es el cierre.
- **Proyección Fase A (la pared aplicada a los campos):** cada fila lleva SOLO nombre, zona, concepto, monto, estado y edad. Teléfonos/emails de clientes, `payOffer`, ids de Stripe (PI) y el mapa maestro NUNCA entran al payload — probado con búsqueda de cadenas sobre el JSON completo de las secciones.

### Work orders ACTIVAS (pedido de Gabriel, 2026-12-07: "que nosotros podamos tener las work orders activas")
- **Registro vivo** `db.workOrders` — no un archivo: título, alcance, nombre (cliente o vendor), `sourceLabel` (el vendor cuando Gabriel/Digipot lo escribe: NFD, Spartan…), ciudad, dirección del sitio, contacto físico en sitio, instrucciones de fotos/reporte, fecha límite, y el enlace opcional a una orden (`linkedRequestId`, solo admin).
- **El set de campos ES la regla sub-brief:** canales de contacto de la compañía-cliente e identificadores de cobro están **baneados en la puerta** — un create que trae `phone`, `email`, `customerPhone`, `billingEmail`, `cardNumber`, `stripeCustomerId`, etc. recibe **400** en AMBOS lados (admin y dispatcher); el registro ni siquiera tiene dónde guardarlos.
- **Pipeline de estatus (el de Gabriel):** `nueva → asignada → en_curso → hecha → cerrada` — aquí `asignada` = "en el plato de un despachador" (el dispatch a técnicos es la Parte 4). Cada cambio queda en el `history` de la WO y en el audit log con actor + timestamp (`workorder.create` / `workorder.assign` / `workorder.status`).
- **Quién crea:** Gabriel desde su admin (`POST /api/admin/work-orders`, con plato asignable) Y el despachador desde su pantalla (`POST /api/dispatch/work-orders`, aterriza en SU plato, sellada `createdBy` = él, visible al instante en la lista de Gabriel). El despachador también **activa** una WO desde un archivo de SU propio hilo del canal 1.5 (el registro `ATT-…` queda amarrado a la WO); el archivo de OTRO despachador → **403** (el sellado del canal se extiende a la activación). Gabriel puede activar desde cualquier hilo, y la WO cae por default en el plato del dueño de ese hilo.
- **Quién mueve estatus:** Gabriel cualquiera; el despachador solo las suyas — y del pool sin asignar solo puede RECLAMAR (`nueva → asignada` lo pone en su plato; saltar directo a `en_curso` → 403). Una WO `cerrada` solo la reabre Gabriel. La baja del despachador mata también estas superficies (401 en home y en work-orders, probado).

### Cimientos de radio + mapa (reglas de Gabriel, 2026-12-07 — la Parte 4 se construye sobre esto)
- **Coordenadas del sitio en la WO:** `lat/lng` cacheados en el registro, geocodificados UNA vez desde la dirección (o la ciudad como fallback) con el Nominatim de la app (`geocodeQuery`) — el mismo patrón `jobCoords` de los jobs. Sin coordenadas = **offerable:false**, marcado en cada payload: esa WO NO se ofrece hasta ubicar su dirección (nunca se transmite a ciegas).
- **El matcher de 25 millas:** `techsInRadiusForWo()` — técnicos ACTIVOS cuya base (`workerBaseCoords`: ciudad base geocodificada, si no su última posición conocida) cae dentro de **25 millas** del sitio, más cercano primero. El técnico cuya base no se puede medir NO se incluye en silencio: se cuenta (`unmeasuredTechs`, solo vista admin) y queda fuera — una oferta solo va a técnicos que se SABE están dentro del radio.
- **El mapa por WO ("todo por mapa"):** `GET /api/dispatch/work-orders/:id/map` y `GET /api/admin/work-orders/:id/map` sirven el pin del sitio + SOLO los técnicos dentro del radio (nombre, distancia, oficio, pin de su base), renderizados con el Leaflet de la app (mismo tile layer y pines). **La pared se mantiene:** el mapa del despachador es por-WO por construcción — nunca ve el feed del mapa maestro de Gabriel, ni ubicaciones en vivo (`liveLoc`/`lastLoc` crudos no viajan en el payload, probado), ni la banca completa; el payload de Gabriel añade el conteo de técnicos sin medir.
- **UI:** el despachador ve las 4 secciones de la cola + su lista de WOs con selector de estatus, su formulario de alta (solo el set filtrado) y el botón "➕ Work order from this file" en cada adjunto de su hilo; Gabriel ve en su admin el panel "Active work orders" (alta con plato y enlace a orden, selector de estatus y de plato, mapa) y el mismo botón de activación en los hilos.

### Notas de pruebas de la Parte 2
- **Una aserción de la Parte 1 se actualizó:** el home ya no promete la cola vacía del placeholder — ahora verifica la forma viva (`sections` presente). Misma doctrina que el pin BAJA-21 en la 1.5.
- **Los mocks compartidos de Stripe/Resend se cierran tras el bloque v124** (limpieza de la suite ~línea 9334); el fixture de "orden pagada" de la Parte 2 maneja un checkout REAL de carrito en la instancia v125, así que el bloque los reabre (`relisten125`) — v125 corre de último y nada posterior depende de que estén cerrados.
- El fixture de técnicos usa la ruta real: signup con `workerClass:'tecnico'` + activación admin + `POST /api/me/location` (base ≈9 mi entra, ≈45 mi fuera, sin posición = no medible).

### Lo que SIGUE (sin construir)
- **Parte 4:** asignación en dos toques + el flujo de oferta a técnicos — **con la regla de targeting que Gabriel fijó el 2026-12-07 (ver §4): radio de 25 millas, basado en mapa, y posteable por Gabriel O por el despachador** — + enlace work order→cola usando el registro de adjuntos de la 1.5 (la activación ya existe desde la Parte 2; falta el enlace WO→job al asignar).
- **Parte 5:** libro de comisiones (acumula solo con jale COMPLETADO y PAGADO EN FULL; $75 flat = $0 si Gabriel lo confirma — ver decisiones) + aprobación semanal de Gabriel.
- **Parte 6:** botón de escalación "Send it to Gabriel" por fila.

---

## BUILD NOTES — Parte 3 (las 5 plantillas de un toque) — construida 2026-12-07, solo local

### Qué se construyó
- **Endpoint `POST /api/dispatch/templates`** (roles: dispatcher + admin — el muro lo cubre por vivir bajo `/api/dispatch/*`). Renderiza el texto **en el servidor** desde el registro vivo; la app no envía nada: el cliente copia el texto a su propio canal (doctrina v110/v120). Cada render queda en el audit como `dispatch.template` bajo el nombre del actor.
- Las 5 plantillas (EN/ES según `lang` del payload o del registro):
  1. **`tech_outreach`** — desde una WO visible para el actor (o campos city+scope): intro + ciudad + alcance + "¿puedes ir a verlo?" — **SIN precio y SIN dirección del sitio** (la secuencia de despacho fijada; verificado por test, incluido regex de precio).
  2. **`pay_offer`** — monto + la tarifa ($50/hr, mínimo $50); se dispara SOLO después de que el técnico confirma. Con `ref` = job id el servidor toma el payOffer real del jale; si no, el monto viene en el payload.
  3. **`sub_brief`** — SOLO el set del brief: título, sitio (dirección + ciudad), alcance, contacto en sitio, instrucciones de fotos/reporte (default: fotos ANTES/DESPUÉS en la app + reportarle a Gabriel). Nunca teléfono, email ni datos de facturación del cliente.
  4. **`deposit_nudge`** — ES `cartReminderText(c)` verbatim de v110: misma matemática de `cartSplit`, mismo link `/cart/<id>`, el idioma del propio carrito. Nada de texto forkeado.
  5. **`review_ask`** — desde un request; usa `googleReviewUrl()` (el link oficial configurado, el mismo `DEFAULT_GOOGLE_REVIEW_URL`) con la copy gemela a la del CRM (`crmReviewText`).
- **Cliente:** botones en las tarjetas de WO de AMBAS salas (📣 técnico · 💵 pay offer · 📋 brief, vía `copyTemplate125`), y en las filas de la cola (carrito → nudge de depósito; orden pagada → review ask). Strings DISP125 nuevas EN/ES: tplTech/tplPay/tplBrief/tplDeposit/tplReview/tplCopied/tplFailed/tplPayPrompt/relay/relayFailed.

### Decisiones de juicio (Parte 3)
- El pay offer desde una tarjeta de WO pide el monto con `prompt()` — la WO no guarda pago por diseño; el flujo normal (oferta tras confirmar, desde el jale) usa el payOffer real vía `ref`.
- El botón de review ask quedó en las filas de órdenes **pagadas** de la cola (la Fase A ES seguimientos); dispararlo sigue siendo juicio humano, como manda la doctrina de copia.

## BUILD NOTES — Photo gate en jales regulares (pedido nuevo de Gabriel, 2026-12-07) — construido, solo local

- El patrón de las visitas de yard llega a los jales regulares: la rama del worker asignado activo en `PATCH /api/jobs/:id` ahora acepta `beforePhoto`/`afterPhoto` (validados con `isPhotoDataUrl`; **409** si el jale ya está Done) y **`photosDone` se RECHAZA con 400** ("a BEFORE photo and an AFTER photo are required to mark a job done") hasta que AMBAS fotos existan en el jale. Subir las dos fotos en el mismo PATCH que `photosDone` también vale — las fotos se procesan antes que el gate.
- **El trigger de auto-pago al llegar a Done NO se tocó** (`maybePayWorkerForJob` + `accrueCaptainOverride` al final del handler) — el gate solo cierra el camino de ENTRADA a Done.
- `publicJob`: la vista del técnico asignado ahora trae `photosReceived` + `beforePhoto` + `afterPhoto` (la vista del cliente no cambió; el admin ya veía el registro completo).
- **Cliente:** `workerJobBtns` pinta los slots inline de Before/After (`jobPhotoSlots125` — espejo de `loadWorkerYardVisits`: miniaturas + labels de subida + hint `needsPhotos`) en la tarjeta y el detalle del jale; `doneJob` ahora muestra el error del servidor (alert) en vez de fallar en silencio, como `yardVisitStatus`.
- **Fixtures:** 20 sitios históricos de la suite que completaban jales sin fotos ahora suben BEFORE+AFTER primero (marcados con el comentario "v125 photo gate"); el pin original se renombró explicando la razón ("this pin used to complete with NO photos…"), misma doctrina que la Parte 1.5.

## BUILD NOTES — Extras C–F (extensión de alcance de Gabriel, 2026-12-07) — construidos, solo local

### C) Tarjeta de review tras calificar — versión NEUTRA (la regla fijada, NO la de gating)
- `ratingHtml`: tras **CUALQUIER** calificación (1–5 estrellas por igual), la tarjeta de agradecimiento (`googleReviewCard125`) muestra el botón de un toque al link oficial de Google (`GOOGLE_REVIEW_URL` del cliente, el mismo del servidor). **La misma tarjeta para todas las estrellas** — condicionar el botón a 5★ o esconderlo en 1–4★ sería review gating: viola la política de Google y la regla policy-proof de Gabriel. El picker (antes de calificar) no trae la tarjeta. Strings CU nuevas EN/ES (`ratingThanks`/`ratingGoogleAsk`/`ratingGoogleBtn`). Tests VM: 2★ y 5★ muestran la tarjeta idéntica; el picker, ninguna.

### D) Panel de margen en vivo — fórmula de GABRIEL (no la de Gemini)
- `#jMarginPanel` bajo `#jPay`/`#jCustPrice` en `#admSecCreateJob`, en vivo (input/change): **Neto = Precio − Pago al worker − Stripe (2.9% del precio + $0.30) − override de capitán (5% del precio)**. El override es **$0** con el checkbox "Flat $75 service / junk & hauling — no captain override" (default sin marcar — la forma de crear jale no tiene campo de tipo; esta es la vía honesta y simple). **Bajo el piso de 20% de Gabriel se pinta en rojo de marca #e42535** (no 35%). Función pura `ghsMarginPanel125` + `paintMarginPanel125`, cableado en `loadAdmin` (`wireMarginPanel125`). Tests VM: 150/75 → neto $62.85 (41.9%); 75/50 flat → override $0, neto $22.52; 60/50 → 8.3% con `belowFloor`.

### E) Botones relay WhatsApp/SMS de un toque
- **Endpoint `POST /api/dispatch/relay`** (dispatcher + admin): construye server-side `https://wa.me/1<teléfono>?text=…` + fallback `sms:+1…`, con el texto prellenado y el **link directo del registro** (`/cart/<id>` vía `cartReminderText`, o `/estimate/<id>` vía `estimatePageLink`). Kinds: `cart`, `order`, `lead` (texto de reactivación del CRM), `job` (vía su orden enlazada) y `wo` (**SOLO vía su orden enlazada** — una WO jamás guarda un teléfono; sin enlace = 400).
- **Superficies (solo admin/despachador):** tarjetas de requests del admin, tarjetas de cart-rescue, filas de la cola del despachador y tarjetas de WO del admin. **Nada en superficies de cliente** (verificado por test). El teléfono NUNCA viaja en payloads de lista — sale solo dentro del link tras el toque explícito; la proyección Fase A queda intacta (test: el home del despachador sigue sin teléfonos después de usar el relay). Cada relay queda en audit (`dispatch.relay`). En la sala del despachador la tarjeta de WO **no** trae botón de relay: `pubWorkOrder` solo expone `linkedRequestId` al lado de Gabriel — por diseño.
- El cliente abre el wa.me en pestaña nueva y cae a `sms:` si el popup se bloquea (`openRelay125`). El número personal de Gabriel nunca aparece: la línea de negocio (707) 862-3773 vive solo dentro de los textos que arma el servidor.

### F) Intake comercial B2B (#sec-commercial)
- **Tienda:** sección `#sec-commercial` con un `<details>` colapsable "Submit Commercial Work Order": red (NFD · 7-Eleven · MaintenX · PULS · Fix Horizon · Bestfix · Property Manager · Other), WO#, NTE autorizado $, dirección del sitio, ciudad y descripción — más nombre y email de contacto, que `/api/requests` exige (decisión de juicio: sin ellos el endpoint rechaza el envío). Diccionario `COMM125` EN/ES pintado desde `applyMenuLang` (`paintCommercial125`) — el toggle único manda; tema oscuro de la tienda.
- **Servidor:** `POST /api/requests` con `commercial:{network, workOrderNo, nte}` sella `r.commercial` en el registro y pone `estimateDue = 0` (el B2B no paga el fee de estimado residencial).
- **Cola:** un request ES una orden, así que su etapa CRM es 'cotizado' y el loop de leads de la Parte 2 nunca lo mostraría — `dispatchQueueSections` agrega las solicitudes comerciales en estado `New` (sin pago) como leads con `source: 'COMMERCIAL'`, concepto "WO# … · NTE $…" y monto = NTE. Verificado end-to-end: el submit aparece en el home del despachador.

### Notas de pruebas (Parte 3 + photo gate + C–F)
- Suite completa corrida de la forma establecida (copia scratch, `APP_DIR` apuntado a la copia, datos en /tmp): **PASS 2351 / FAIL 0** — base 2316 + **35 tests nuevos**: photo gate 8 · plantillas 10 · relay 5 · comercial 3 · C (review card) 4 · D (margen) 3 · statics 2.
- SW cache sigue en `ghs-app-v125`; **nada publicado**; `app/data.json` intacto (las pruebas corren sobre datos de /tmp).

---

## 1. El rol Dispatcher
- Login PROPIO y revocable dentro de la app (cuenta de despachador, creada y apagada por Gabriel desde su admin).
- El despachador ve SOLO su pantalla de trabajo. **NUNCA ve:** Stripe ni pagos, la contraseña de Gabriel, el mapa maestro de técnicos, totales del negocio, ni la línea de Google Voice.
- Todo lo que hace queda registrado con su nombre (quién mandó qué texto, a quién, cuándo) — visible pa' Gabriel en admin.

## 2. Una sola cola (la pantalla del despachador)
Una lista única, en orden de urgencia, alimentada del CRM existente:
1. Leads nuevos sin contactar
2. Carritos abiertos sin depósito (con monto y días esperando)
3. Jales pagados/agendados sin técnico asignado
4. Jales de hoy que necesitan cierre (fotos / cobro de saldo)
Cada fila: nombre, zona, concepto, monto, etapa — y el botón de la acción que sigue. Nada de andar buscando en chats.

## 3. Plantillas de un toque (Gabriel las aprueba UNA vez; el despachador solo las dispara)
Siguiendo la secuencia de dispatch asentada:
1. **Texto corto al técnico:** intro + ciudad + concepto + "¿puedes ir a verlo?" — SIN precio y SIN dirección.
2. **Oferta de pago** (solo cuando el técnico confirma): $50/hr, mínimo $50, el monto exacto del jale.
3. **Brief del jale** (solo al asignado): dirección, alcance, contacto físico en sitio, instrucciones de fotos/reporte a Gabriel. **NUNCA** teléfono del cliente ni datos de cobro (regla sub-brief).
4. **Nudge de depósito al cliente:** recordatorio corto con su link de carrito.
5. **Pedir review** al cerrar un jale pagado (link oficial de Google).
El despachador NO escribe textos libres al principio: dispara plantillas. Lo que salga del guion se escala.

## 4. Asignación en dos toques
Técnico confirma → botón "Asignar" → la app manda la oferta de pago → al aceptar, manda el brief. Primera respuesta se queda con el jale (regla 2026-11-18). El sistema marca el jale como asignado en la cola y en el CRM.

**Targeting fijado por Gabriel (2026-12-07) — la Parte 4 se construye EXACTAMENTE así:**
- Una work order la puede postear **Gabriel (admin) O el despachador** — ambos lados ya existen desde la Parte 2.
- La oferta llega **SOLO a técnicos dentro de 25 millas del sitio** del trabajo. Sin coordenadas del sitio no hay oferta (la WO queda marcada `offerable:false` hasta que su dirección se ubique) — nunca se transmite a ciegas ni a toda la banca.
- **Todo por mapa:** quien despacha ve el sitio y los técnicos dentro del radio como pines antes de ofrecer. El mapa del despachador es por work order (solo los técnicos de ESA orden); el mapa maestro de técnicos sigue siendo SOLO de Gabriel en su admin.
- Los cimientos ya están construidos y probados en la Parte 2 (coordenadas en la WO, matcher `techsInRadiusForWo`, payloads de mapa por rol). La Parte 4 solo añade el flujo de oferta sobre ellos: texto corto → confirmación → oferta de pago → brief, primero que confirma se lo queda.

## 5. Botón de escalación
**"Send it to Gabriel"** en cada fila: precios raros, quejas, techos inclinados, cualquier cosa fuera de plantilla → le llega a Gabriel como caso, con el contexto completo. El despachador nunca improvisa precios.

## 6. Libro de comisiones (la matemática vive en la app, no en Meta)
- Cada orden lleva atribución de despachador (quién la despachó).
- La comisión se acumula **SOLO cuando el jale está COMPLETADO y PAGADO EN FULL**.
- **% configurable por Gabriel en admin (default: el 5% que pidió Digipot — NO acordado todavía; Gabriel lo fija o lo cambia).**
- Decisión pendiente de Gabriel: si los servicios flat de $75 pagan $0 de comisión (paralelo a la regla del capitán) o también cuentan.
- El despachador ve SU libro: "tus jales: $X → tu comisión: $Y".
- Gabriel aprueba el pago semanal con un toque; el pago sale por fuera de la app (USDC/Solana, el riel que ya se usó con Digipot).

## 7. Fases de encendido (confianza gradual)
- **Fase A:** seguimientos y cobros suaves — nudges de depósito, reviews, limpieza de CRM. Cero promesas a clientes.
- **Fase B:** dispatch a técnicos con plantillas; Gabriel revisa los textos la primera semana.
- **Fase C:** dispatch completo a clientes con escalación.

## 8. Construcción y pruebas
- Orden de build: rol+login → cola → plantillas → asignación → libro de comisiones → escalación.
- Suite completa de tests debe pasar (línea base v124: 2244 PASS / 0 FAIL) antes de presentar.
- **NADA se publica sin el visto bueno de Gabriel**, verificado en vivo en su teléfono primero (STOP TOTAL / regla de presentación).

## Decisiones que siguen siendo de Gabriel
1. % final de comisión (5% = la petición de Digipot, no un acuerdo). **Para la Parte 1 se dejó 5% como default ajustable en su admin** — cambiar el número no es aceptar el acuerdo.
2. Comisión en servicios flat de $75: ¿$0 o cuenta? **Default aprobado pa' construir: $0 (paralelo al capitán)** — aplica cuando exista el libro (Parte 5).
3. Cuándo se le crea la cuenta a Digipot y en qué fase arranca. **Default aprobado: Fase A** (seguimientos) — la cuenta nace en Fase A; Gabriel decide cuándo crearla y cuándo subir de fase.

## BUILD NOTES — Parte 4 (flujo de ofertas a técnicos + asignación) — construida 2026-12-07, solo local

- **Ofertas (`db.jobOffers`):** desde una work order (`POST /api/dispatch/work-orders/:id/offer` y gemelo admin) o desde una orden pagada que aún no tiene jale (`POST /api/dispatch/orders/:id/offer|assign` y gemelo admin). La oferta llega SOLO a técnicos activos dentro de 25 millas del sitio (se reusa el matcher de la Parte 2 para WOs; `techsInRadiusForJob` geocodifica el jale de una orden y aplica el mismo radio). Sin coordenadas no hay oferta (422) y un técnico fuera del radio — o sin base medible — nombrado a mano se rechaza 400, en ofertas Y en asignación directa.
- **Primero que confirma se lo queda:** el técnico ve sus ofertas en su zona (`GET /api/me/job-offers`: título, ciudad, alcance y SU pago — nunca la dirección del sitio; se desbloquea al confirmar). Confirmar crea el jale real (desde WO: `createJobFromWorkOrder`; desde orden: el jale nace `offerOnly` al ofertar) y las ofertas hermanas quedan `superseded` en el acto; un segundo confirm es 409. El jale `offerOnly` NO aparece en el tablero abierto de nadie y un claim directo es 409 — solo lo toma un técnico ofertado.
- **Pago de la oferta (`resolveOfferPay`):** monto explícito > horas × $50 > servicio del menú (`standardServicePay`) > mínimo de jale corto $50; visita de yarda = $50 flat (`flatYard`). La asignación directa (dos toques, admin y despachador) deja constancia como oferta `direct` confirmada.
- **Atribución (`j.dispatchedBy = {kind, id, name}`):** kind `admin` (Gabriel), `dispatcher` (un despachador con nombre) o `bot`. Gabriel decidió 2026-12-07 que el despachador principal es el BOT de GHS: una cuenta de despachador puede crearse con `isBot: true` (`POST /api/admin/dispatchers`) y su atribución nace como `bot` — la Parte 5 trata esos jales aparte.
- **Marcador de pago (`paymentType: 'app' | 'cash'`):** nace en la WO (formularios de ambos lados + PATCH), viaja al jale al confirmar; un jale cash nunca espera un pago de Stripe en ningún paso posterior (la Parte 5 lo lee).
- **La pared de Fase A se mantiene:** el payload de oferta hacia el despachador NO trae el monto del pago ni el precio del cliente (él los teclea al ofertar; nunca se le sirven de vuelta), ni teléfono/email del cliente, ni ids de Stripe — verificado por escaneo de strings en la suite sobre home + libro + escalaciones + lista de WOs.

## BUILD NOTES — Parte 5 (libro de comisiones) — construida 2026-12-07, solo local

- **Devengo (`accrueDispatcherCommission`, espejo del patrón del capitán):** solo con el jale en `Done — photos sent` + atribución de despachador + PAGADO EN FULL. Pagado en full = cash marcado como cobrado por Gabriel/admin (`POST /api/admin/jobs/:id/mark-paid`), u orden con `payment.status === 'paid'` (un depósito solo NO cuenta), u holds capturados que cubren el total. Se dispara al llegar a Done, en el sweep de `/api/jobs` y al marcar pagado; es idempotente (sello `j.dispatchCommission`).
- **La base del %:** lo que entró de verdad (`captainChargedAmount`); en jales sin orden (WOs) el `customerPrice` registrado al ofertar/asignar. El % sale de `db.settings.dispatcherCommissionPct` (default 5, editable por Gabriel).
- **$75 flat = $0:** se reusa la exclusión del capitán (`captainJobExclusion` — flat de $75 y servicios excluidos), el default paralelo-al-capitán aprobado para construir.
- **BOT = la compañía se lo queda:** un jale atribuido al bot escribe una línea explícita en el libro con `status: 'company_kept'`, `amount: 0` y `wouldBe` = lo que la compañía se quedó — nunca error, nunca silencio. Un jale despachado por el propio Gabriel no genera comisión (sello `skipped`, sin línea).
- **Vistas y pago semanal:** el despachador ve SU libro (`GET /api/dispatch/ledger`: líneas + totales accrued/approved/paid/companyKept). Gabriel ve todo (`GET /api/admin/dispatch-ledger`: por despachador, líneas y payouts), aprueba la semana con un toque (`POST /api/admin/dispatch-ledger/approve` — solo admin; crea el payout y mueve las líneas a `approved`) y marca el pago hecho (`.../payouts/:id/paid` → `paid`). El pago en sí sigue manual por USDC, como manda el spec.

## BUILD NOTES — Parte 6 (escalación "Send it to Gabriel") — construida 2026-12-07, solo local

- **Un toque desde cualquier superficie del despachador:** fila de la cola (lead/cart/order/job), tarjeta de WO y el canal sellado — `POST /api/dispatch/escalate` con `{kind, ref, note}`. El servidor arma el contexto honesto: qué es, los hechos de la cola/WO detrás (estado, si ya hay técnico, el concepto y el monto de la cola), la nota del despachador de por qué necesita a Gabriel, y el enlace por id al hilo sellado y/o a la WO. Un despachador no puede escalar una WO de la placa de otro (403).
- **El texto del lado del despachador es honesto:** "Sent to Gabriel — he decides." Nada se promete ni se improvisa: escalar ES la salida del guion.
- **Gabriel lo ve todo en UN lugar de su admin:** panel "🚨 Cases sent to Gabriel" (abiertos primero) alimentado por `GET /api/admin/dispatch-escalations`, con resolver en un toque (`PATCH /api/admin/dispatch-escalations/:id`). El despachador ve el estado de SUS casos en su home y en `GET /api/dispatch/escalations`. Todo queda en la auditoría (`dispatch.escalate` / `dispatch.escalation_status`) y Gabriel recibe la notificación al momento.

## BUILD NOTES — Tracking: los dos links (diseño de Gabriel, 2026-12-07) — construido, solo local

- **Link del técnico:** `appBase + '/#wjob=<jobId>'` — el link por jale que Gabriel o el despachador le mandan (`POST /api/admin/jobs/:id/tech-link`; el despachador: `POST /api/dispatch/tech-link`, solo para jales de SUS work orders). Abrirlo entra por la puerta normal (si no ha iniciado sesión, inicia sesión como siempre) y cae DIRECTO en la tarjeta del jale con "On my way" al frente: la SPA ya abría el detalle con `#wjob=`; si el técnico llega sin sesión, el id se guarda (`sessionStorage.ghsPendingWjob`) y el detalle se abre en cuanto su sesión de técnico existe.
- **Link de tracking del cliente:** página pública por jale, sin cuenta, con token inivinable de 72 bits (`linkId('TRK')` guardado en el jale; `POST /api/admin/jobs/:id/track-link` y gemelo de despachador). El token entra al registro de credenciales públicas: adivinar tokens quema el presupuesto de fallos de la IP. **Revocable por Gabriel** (`POST /api/admin/jobs/:id/revoke-track-link` — el token viejo muere; el siguiente mint es uno nuevo).
- **La página (`GET /track/<token>` + estado `GET /api/track/<token>`):** nombre de pila + foto del técnico, su posición en vivo en el mismo mapa Leaflet de la app y ETA/distancia — SOLO mientras el jale está `On my way` con punto vivo. Antes dice que aún no sale; al llegar (Arrived/Done) muestra el estado cerrado y NINGÚN punto (el servidor borra `liveLoc` al cambiar el estado y el payload solo trae punto en estado `enroute`). Sin historial de ubicación, sin otros jales, sin dirección, sin datos de contacto del cliente ni del técnico.

## BUILD NOTES — Cierre de la Parte 4/5/6 + tracking (2026-12-07)

- Suite completa tras construir las Partes 4, 5, 6 y el parche de tracking: **PASS 2408 / FAIL 0** (línea base al empezar: 2351 / 0 — 57 pruebas nuevas, cero regresiones).
- Orden de publicación (Gabriel, 2026-12-07: "Quiero todo actualizado live"): esta versión completa de v125 (Partes 1–6 + photo gate + extras C–F + tracking) se publica en UN solo deploy con los 6 archivos de siempre; `app/data.json` nunca viaja. El cache del service worker se queda en `ghs-app-v125`.
