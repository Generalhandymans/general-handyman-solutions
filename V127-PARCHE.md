# v127 — Dirección exacta del técnico en la aplicación

**Orden (Gabriel, 2026-12-20):** cuando el técnico aplica, mete su dirección
exacta pa' que GHS tenga data precisa de dónde vive y despache por cercanía.

## Cambios
- `app/public/index.html` — formulario de aplicación: calle exacta
  (`wHomeStreet`) + ZIP (`wHomeZip`) obligatorios junto a la ciudad existente
  (`wCity` = ciudad de la casa); nota de privacidad bilingüe. Áreas sin cambio.
- `app/public/app.js`
  - Labels/errores EN/ES vía `WT()`: `homeStreetLabel`, `homeZipLabel`,
    `homePrivacyNote`, `homeAddressRequired`, `homeZipInvalid`.
  - `doAuth` bloquea el envío si falta calle/ciudad/ZIP o el ZIP no es válido;
    manda `homeAddress/homeCity/homeZip` en el profile del signup.
  - Admin (lista de trabajadores): línea "🏠 Home (Team only): calle, ciudad
    ZIP" en la tarjeta y en el detalle; pill **"⚠ No home address on file"**
    para trabajadores viejos sin dirección; el Edit del admin puede
    poner/corregir calle/ciudad/ZIP.
- `app/server.js`
  - `/api/signup` (worker): exige calle + ciudad + ZIP válido
    (`400 HOME_ADDRESS_REQUIRED`); sanitiza (160/80 chars, ZIP 5 o ZIP+4).
  - La dirección se guarda en `u.internal` (como los skill ranks del Team),
    NUNCA en `u.profile`: `pubUser` la borra defensivamente, así ningún
    payload de trabajador/cliente ni la automatización `new_worker` la lleva.
  - Solo el endpoint admin `/api/workers` (y la respuesta del PATCH admin)
    adjunta `homeAddress/homeCity/homeZip`. Candidatos de despacho llevan
    solo `homeZip`.
  - Matcher de distancia: la base del técnico es su ZIP + ciudad de casa
    cuando están en archivo (la calle nunca sale del servidor al geocoder);
    fallback ciudad declarada → última ubicación conocida, como antes.
  - PATCH admin acepta `homeAddress/homeCity/homeZip` (ZIP inválido →
    `400 HOME_ZIP_INVALID`) y re-clavea las coordenadas base cacheadas.
- `app/public/sw.js` — cache `ghs-app-v127`.
- `tests/run.mjs` — fixtures de worker signup con dirección, pins SW v127 y
  bloque v127 (requerido, ZIP malo, privacidad signup/me/admin/candidatos,
  flag sin dirección, edición admin, statics).

## Privacidad
Dirección exacta visible SOLO Team/admin. Nunca clientes, nunca otros
técnicos, nunca en el payload del propio trabajador.

## Probado
Suite completa (copia scratch, `APP_DIR` apuntado a la copia, datos en /tmp):
**PASS 2422 / FAIL 0** (2026-12-20).

## Estado
Sin publicar, sin commit, sin push. Gabriel aprueba la publicación por separado.
