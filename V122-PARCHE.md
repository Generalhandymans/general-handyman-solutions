# V122-PARCHE — Luces navideñas FOTO-PRIMERO: nunca más un precio plano a ciegas

**Orden de Gabriel (2026-11-27, textual):** tras la revisión de precios
en modo Project Manager, Gabriel mandó actualizar "eso de las luces"
para trabajar así de aquí en adelante: **la instalación de luces se
cotiza con la FOTO de la casa** — el precio base cubre techos estándar
trabajados desde la escalera, y los techos inclinados o con picos se
cotizan **por zonas** después de ver la foto (la estructura que él
mismo fijó el 2026-11-26 en 110 Hearthstone: $295 zonas 2+3 / $450 el
jale completo). Nace de Becky: casa de UN piso vendida a precio plano
de $215 cuyo techo salió inclinado — el precio no cubría ni el riesgo
ni las horas, y el jale quedó sin terminar.

## Qué cambia

### 1. El asistente (app/server.js) — el cambio de fondo
- **Detección de intención de luces** en `assistantHandleMessage`,
  antes del ruteo normal: christmas/holiday/xmas lights, roofline,
  permanent (outdoor) lights, Govee, luces de navidad/navideñas,
  hang/put up/poner/instalar/colgar (las) luces. **Los retiros
  (take-down) quedan FUERA** de este flujo — conservan su manejo
  normal (take ?down|takedown|remove|quitar|retirar|bajar|desinstalar).
- Al detectar luces: la sesión queda con
  `pendingEscalation = 'lights_photo_quote'` y la respuesta es
  `action: 'escalate'` con el texto nuevo de `assistantLightsReply` —
  el cliente ve el formulario con el botón **"Send it to Gabriel"**
  (el botón de apartado se oculta, como en toda escalación).
- `assistantLightsReply` lee los precios de arranque **en vivo desde
  SERVER_MENU** (`holiday-lights` $215 / `holiday-lights-two-story`
  $295), como manda la ley del asistente: si el catálogo cambia, el
  texto sigue. El texto dice: precio desde $215/$295 para techo
  estándar desde escalera, solo mano de obra (el cliente pone las
  luces); inclinados y picos **por zonas** cuando Gabriel ve la foto;
  foto gratis por el botón de la cámara; Gabriel confirma el precio
  exacto personalmente, lunes a sábado. EN y ES.
- El caso aterriza en admin como cualquier escalación (6 puntos de
  captura, fotos adjuntas, transcript), con la razón
  `lights_photo_quote` visible en `/api/admin/assistant-cases`.
- **Sin ruta de carrito:** las luces ya NO pueden terminar en un
  checkout a precio plano desde el chat (nunca estuvieron en
  ASSISTANT_ROUTES; ahora tampoco caen en el fallback genérico).

### 2. El menú (app.js + index.html + 9 landings) — la condición escrita
La meta de los dos servicios de instalación deja de decir "Book
early / Reserva temprano" y pasa a declarar la condición:
- EN: `Standard roofline — steep roofs priced by photo`
- ES: `Techo estándar — inclinados se cotizan con foto`

43 reemplazos en total: catálogo EN/ES de app.js, las tarjetas
destacadas EN/ES de app.js, la tarjeta estática de index.html y las
listas EN/ES de las 9 landings (handyman ×8 + electrical-fairfield).

### 3. Service worker
`ghs-app-v120` → `ghs-app-v122` (hay cambios de cliente: app.js).
Los 11 pins históricos de la suite se actualizaron al nuevo nombre,
como en cada bump.

## Qué NO se tocó
- **Ningún precio.** Los $215/$295 quedan igual; los otros dos
  hallazgos de la revisión PM (blinds-install-deal $55 y
  holiday-lights-takedown-two-story $225) siguen **pendientes de la
  decisión de Gabriel** — este parche no los mueve.
- Los retiros de luces (takedown $85/$225) conservan precio, menú y
  manejo normal.
- El resto del asistente: cotizaciones, depósitos, membresías y
  escalaciones byte-idénticos fuera del nuevo bloque de luces.
- `app/data.json` NO se tocó y NO viaja, como siempre.

## Pruebas — PASS 2212 / FAIL 0, dos corridas idénticas
Suite completa desde copia scratch en /tmp con APP_DIR apuntando al
árbol fusion (base v121: 2203; **+9 nuevos de v122**):
- EN "hang Christmas lights" → escalación `lights_photo_quote`, SIN
  quote y sin servicio comprable.
- La respuesta enmarca $215/$295 leídos del catálogo y nombra la
  regla inclinado/foto/zonas.
- ES "poner las luces de navidad" → misma escalación, en español
  (foto/zonas).
- "Take down my Christmas lights" NO entra al flujo foto-primero.
- Regresión: la TV sigue cotizando $175 del catálogo.
- Foto + escalación → el caso aparece en admin con razón
  `lights_photo_quote` y 1 foto adjunta.
- Pins estáticos: la regla vive en el server con precios desde
  SERVER_MENU; las metas EN/ES declaran la condición (cero "Book
  early"/"Reserva temprano" en app.js); SW en `ghs-app-v122`.

## Archivos del parche
`app/server.js` · `app/public/app.js` · `app/public/index.html` ·
`app/public/sw.js` · `app/public/landings/` (9 archivos) ·
`tests/run.mjs` · `V122-PARCHE.md` (este).
