# v126 — Sin promo de miembro en estimados que Gabriel manda a hacer

**Regla (Gabriel, 2026-12-17):** "este estilo no pueden nunca ofrecerles que se
hagan miembro con eso del veinte por ciento... estos que yo mando a hacer
nunca pueden tener esa promo."

## Cambios
- `app/server.js`
  - `normalizeEstimate`: guarda `noMemberPromo` en el estimado.
  - `estimatePageHtml`: `canJoin` excluye `e.noMemberPromo` y `r.commercial`;
    el texto de la promo ni viaja en el HTML de esos estimados.
  - `applyEstimateMemberDiscount` + `/estimate/:id/join-checkout`: el precio
    de miembro nunca aplica a estimados sin promo ni comerciales.
  - `/api/admin/estimates/new`: marca el record `teamCreated: true`.
  - Duplicate-estimate: copia `teamCreated` y `commercial`.
- `app/public/app.js`
  - Builder: checkbox "HomeCare member promo" — por defecto APAGADO en
    estimados team-created/comerciales, encendido en los demás; si el
    estimado ya existe, refleja su flag guardado.
  - `readEstimate`: manda `noMemberPromo` según el checkbox.

## Probado local (2026-12-17, server local + data de prueba)
- Estimado con `noMemberPromo`: sin formulario de join, sin texto promo. ✅
- Estimado normal: promo presente. ✅
- Estimado comercial: sin promo. ✅

## Al publicar
1. Push de `app/server.js` + `app/public/app.js` (texto, github push-files).
2. Re-guardar el estimado UFS GHS-91EA66751092DA7D2E con la promo apagada
   (fue creado antes del flag) y verificar el link en vivo sin promo.
