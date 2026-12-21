# v129 — Carritos: archivo automático a los 14 días + revive

**Orden (Gabriel, 2026-12-20):** carritos/órdenes sin pagar se archivan
automáticamente a los 14 días. Sin mensajes nuevos.

## Ciclo de vida
- Carrito `open`, sin depósito y sin orden vinculada, creado (o revivido)
  hace **más de 14 días** → `status: 'archived'` + sello `archivedAt`,
  con entrada de auditoría `cart.archive`. Idempotente: nunca se
  re-sella.
- El archivo corre perezoso en las lecturas relevantes (cart-rescue,
  derivación CRM — que alimenta etapas/seguimientos/totales y la cola
  de dispatch —, propuestas del cliente, lista admin de carritos) y
  además monta el sweep existente de seguimiento (antes de elegir
  recordatorios: un archivado jamás recibe recordatorio).
- **Nada se borra:** el carrito y el cliente quedan en el CRM para
  siempre, con su historial. **Ningún mensaje nuevo:** archivar no
  envía nada; remind/remind-text/relay/deposit-nudge rechazan
  archivados.
- Fuera de toda superficie viva por construcción (`open` es el filtro):
  cart-rescue y su total de depósitos esperando, seguimientos CRM de
  depósito, `openDepositDue`, etapa automática `deposito_pendiente`
  (cae a `cotizado`), cola de dispatch y propuestas del cliente.

## Revive (el enlace sigue funcionando)
- El cliente abre el enlace archivado → revive: `open`, `archivedAt`
  limpio, `revivedAt` sellado y **ventana fresca de 14 días** (nunca
  se re-archiva al instante). La vista previa del admin NO revive
  (muestra banner "Archived estimate"); un retorno de pago sí.
- Pagar revive igual: checkout hospedado, embedded, member-check y
  cualquier liquidación que aterrice (`settleCartPayment`, incl.
  webhook de una sesión abierta antes del archivo) convierten normal.
- Admin: botón **Unarchive / revive** en la sección archivada del
  panel rescue y en la lista de carritos
  (`POST /api/admin/carts/:id/unarchive`). Editar un archivado también
  lo revive.

## UI / textos
- Panel cart-rescue: sección **Archived — 14+ days unpaid** separada,
  con su conteo, sin botones de recordatorio; el payload trae
  `archivedCount` / `archivedCarts` / `archivedTotalDepositDue`
  (informativo, fuera de todo total vivo).
- Nota de vigencia bilingüe donde el cliente ve el estimado:
  "Estimate valid for 14 days." / "Estimado válido por 14 días." —
  página pública del carrito (según idioma del carrito, con toggle) y
  página del estimado.
- SW `ghs-app-v129`.

## Alcance
Aplica a carritos (las propuestas/órdenes por enlace). Los estimados
de requests conservan su propio `validUntil`/expiración existente; no
se archivan requests.

## Archivos
- `app/server.js`, `app/public/app.js`, `app/public/sw.js`
  (cache `ghs-app-v129`), `tests/run.mjs` (pins SW v129 + bloque v129,
  23 pruebas), este parche.

## Estado
Construido local, suite completa en copia scratch:
**PASS 2456 / FAIL 0** (v128: 2433). NO commiteado, NO publicado —
Gabriel aprueba publicar aparte.
