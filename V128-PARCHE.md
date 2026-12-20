# v128 — Dirección pendiente, fotos obligatorias, check-in, review cerrado+pagado

**Orden (Gabriel, 2026-12-20):** "Todo menos 2" — mejoras 1, 3, 4 y 5.
NO se construyó el recordatorio de carritos abandonados (#2).

## 1) Técnicos viejos sin dirección
- `pubUser` expone solo `homeAddressOnFile` (boolean) al trabajador — nunca
  la dirección.
- Banner/formulario no bloqueante en el dashboard (`homeAddressCard128`):
  calle/ciudad/ZIP con la misma validación y nota de privacidad de v127,
  EN/ES. Los trabajos se siguen viendo.
- `POST /api/me/home-address` (worker-only): valida igual que v127
  (`400 HOME_ADDRESS_REQUIRED`), guarda en `u.internal`, limpia el profile,
  actualiza `profile.city`, audita. La respuesta no devuelve la dirección.
  Al guardar, el flag admin "No home address on file" se limpia.

## 3) Fotos obligatorias pa' cerrar
- El gate servidor de v125 se mantiene y ahora devuelve
  `code: 'PHOTOS_REQUIRED'`; el cliente muestra el error EN/ES
  (`photosRequiredErr`).
- Botón "Mark done" deshabilitado hasta que BEFORE y AFTER estén en el job.

## 4) Check-in del técnico
- Botón "📍 Ya llegué / Arrived" disponible desde Claimed y On my way.
- Servidor sella `j.checkedInAt` (primera vez) al pasar a Arrived; el evento
  `arrived` ya caía en el timeline permanente.
- Trabajador ve confirmación con hora; admin ve pill "📍 Checked in: …" en
  la tarjeta del job + timeline.

## 5) Review Google cerrado + pagado
- `maybeAskGoogleReview`: si la orden tiene job vinculado, el ask espera a
  que el job esté Done (fotos enviadas). Órdenes pagadas sin job conservan
  el ask al pagar (regla establecida). B2B/invoice sigue excluido.
- Si pagó primero y cierra después, el PATCH de Done dispara el ask.
- In-app bilingüe según idioma de la orden/cuenta; email ya era bilingüe.
  Link oficial https://g.page/r/Ce0oW03tmveIEBM/review (override admin igual).
  One-shot por `reviewAskedAt`, como antes. Sin envíos externos nuevos fuera
  de la automatización existente aprobada.

## Archivos
- `app/server.js`, `app/public/app.js`, `app/public/index.html`,
  `app/public/sw.js` (cache `ghs-app-v128`), `tests/run.mjs` (pins SW v128 +
  bloque v128), este parche.

## Estado
Construido local, suite completa corrida en copia scratch. NO commiteado,
NO publicado — Gabriel aprueba publicar aparte.
