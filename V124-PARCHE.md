# V124-PARCHE — La tarjeta vive en la página de Gabriel (pago embebido en el carrito público)

**Fecha:** 2026-12-04 · **Orden de Gabriel (textual):** "I dont want to use a stripe link i want to use my page" · "Haz la tarjeta embebida en el carrito" · "Arreglame eso, pero ya y que pueda pagar" · "que todo trabaje con seguridad y que sin bugs".
**Suite:** PASS **2244** / FAIL **0**, dos corridas idénticas (baseline v123: 2227; +17 pruebas nuevas de v124, y el pin estático v54 actualizado a la nueva doctrina).
**Publica junto con v122 + v123** (ya estaban en el árbol, verdes, esperando el "dale"; esta orden los publica).

## El caso que lo obligó

Colleen Sass (207 Taft St, Fairfield) debía $75 por el ajuste de su puerta (carrito payFull `CRT-40AC0E60E8A2326654`). Dos veces — 1 y 4 de diciembre — abrió el link, llenó sus datos, apretó Pay… y nunca llegó a la página de la tarjeta: el servidor (plan gratis de Render) estaba dormido y el redirect a Stripe murió esperando. La segunda vez su pantalla le dio a entender que ya había pagado SIN meter tarjeta: en admin no existía orden ni pago alguno ($0.00 collected, el carrito seguía abierto). Diagnóstico en vivo esa misma noche: con el servidor despierto, el endpoint de checkout respondió en 1.25 s con una sesión de Stripe válida — el riel funcionaba; lo que fallaba era el CAMINO (redirect fuera de la página + servidor dormido).

Gabriel rechazó la salida fácil (mandarle un link directo de Stripe): **el cliente paga en SU página.**

## Qué cambia (alcance exacto, nada más)

### 1. Pago embebido en la página pública del carrito (`/cart/:id`)
- El botón Pay de un carrito SIN join ahora corre el flujo embebido: el servidor crea un **PaymentIntent** por el monto que toca HOY según la ley de apartado existente (`cartSplit`: $50 flat si el total ≤ $300, 40% si es mayor; carrito payFull cobra el total completo) y la página monta el **Payment Element de Stripe ahí mismo**, sin salir de `generalhandymans.app`.
- Los datos de la tarjeta viven SOLO dentro del iframe de Stripe; nuestro servidor jamás los toca. La llave publicable se sirve renderizada en la página (`STRIPE_PK`); ningún secreto viaja al cliente.
- Tras el éxito en Stripe.js, la página llama a un endpoint público de confirmación que **verifica el PI en el servidor** (estado `succeeded`, metadata que ata PI↔carrito↔checkout, y monto recibido == monto esperado del split) y SOLO entonces liquida por el camino existente (`settleCartPayment` → `convertCartToRequest`). Idempotente: un checkout ya liquidado responde `already:true` y jamás duplica la orden (probado: re-confirm + replay del webhook = exactamente una orden).
- Cada intento embebido crea una **foto (snapshot) de checkout pendiente** (`db.cartCheckouts`, kind `cart-link-embedded`) que espeja el patrón de seguridad del riel de cuentas: el monto esperado queda fijado en el servidor ANTES de cobrar; la confirmación compara contra esa foto, nunca contra lo que diga el cliente.
- Un intento nuevo **reemplaza** al anterior (se cancela el PI vivo en Stripe; un PI ya pagado NUNCA se invalida — sigue liquidable), y si el cliente cae al checkout hosted, los intentos embebidos vivos también se reemplazan: una sola puerta viva por carrito, como manda la doctrina v78.
- El **webhook** `payment_intent.succeeded` ahora también liquida el kind `cart-link-embedded` (si el cliente cierra la página justo después de pagar, el pago igual se registra; un checkout desconocido se grita en el log, nunca se pierde en silencio).
- Rate limiting existente (`checkoutCreateBlocked`) en ambos endpoints nuevos; validación de nombre/email/dirección idéntica a la del handler hosted; sesiones de trabajador bloqueadas (403) como en el checkout público actual.
- Textos nuevos EN|ES en el diccionario de la página (la app nunca mezcla idiomas en una pantalla): carga del formulario, banner de fallo y botón de respaldo.

### 2. El join NO cambia
Si el cliente marca la casilla de HomeCare, el flujo sigue siendo el **redirect hosted existente** (suscripción + mes gratis no caben en un PaymentIntent suelto). El servidor además RECHAZA `join:true` en el endpoint embebido (`useHosted:true`) para que ningún cliente fuerce la puerta equivocada.

### 3. Regla "When" de Gabriel (2026-12-04)
La sección **When** (fecha preferida / ventana / notas de horario) pertenece a **estimates y carritos de apartado** (reservas a futuro) — **NUNCA a invoices** (pago de trabajo ya hecho). En carritos payFull-efectivos (`cartPayFull`) la página ya no renderiza el bloque When y el checkout no lo requiere. Nació de este mismo caso: el carrito de $75 de Colleen mostraba el When, ella llenó datos de "cita", apretó Pay y creyó que había pagado.

### 4. Estado de fallo DURO (la lección v80.1, aplicada)
Si el Payment Element no monta o la creación del PI falla, la página muestra un **banner grande e imposible de ignorar**: "⚠️ Your payment was NOT completed — Nothing was charged to your card", con un botón de respaldo que corre el flujo hosted existente (la puerta de emergencia solo aparece cuando algo falló). **Nada en la pantalla puede parecer un éxito sin un pago verificado por el servidor**: el único estado "pagado" que existe es el que renderiza el servidor tras verificar — la página se recarga hacia esa vista, jamás la inventa el cliente.

## La lección de v80.1 y cómo este build la evita

En v80.1 el Payment Element embebido en la SPA nunca montó de forma confiable en navegadores reales y el flujo se retiró en v80.5. Las causas sospechosas de entonces y el antídoto aplicado aquí:

| Riesgo v80.1 | Antídoto v124 |
|---|---|
| La página es la SPA con conexiones SSE vivas que podían estrangular los límites HTTP/1.1 por host y colgar el fetch de config | La página del carrito es una página **server-rendered independiente, sin SSE**; no compite por conexiones |
| La llave publicable llegaba por un fetch a `/api/stripe/config` que podía colgarse sin timeout (etapa CFG) | La llave viaja **renderizada en el HTML** por el servidor — la etapa CFG no existe |
| Stripe.js podía no cargar y la UI esperaba para siempre | Cargador con **timeout duro de 10 s** y promesa que siempre resuelve: si Stripe no está, salta el banner (etapa JS) |
| Sin señal de "montó / no montó" | El elemento reporta `ready`/`loaderror`; un **vigía de 15 s** sin `ready` = fallo MOUNT declarado, no espera infinita |
| Un fallo dejaba al cliente en tierra de nadie | Cada etapa tiene código (NET / PI / CFG / JS / INIT / MOUNT / CONFIRM) que se imprime como `ref:` en el banner — soporte puede diagnosticar sin adivinar — y el respaldo hosted está a un toque |
| Confirmación confiada al cliente | La confirmación **verifica en el servidor** PI + metadata + monto exacto antes de crear la orden |

Si aun así el elemento no montara en producción, el comportamiento degradado es el banner + hosted — el cliente siempre puede pagar; nunca queda atrapado ni "pagado" por error.

## Lo que NO cambia
- El botón de saldo (balance) de un carrito ya reservado sigue en el flujo hosted existente.
- La página de invoice (`/invoice/:token`) y la de estimate no se tocaron (la de estimate sigue sin Stripe.js, pin estático actualizado para decirlo).
- El riel embebido de cuentas (`/api/cart/checkout` + confirm, kind `cart-checkout`) intacto; el del link público es su espejo, no su reemplazo.
- Montos SIEMPRE derivados en el servidor. `app/data.json` no viaja en el push.

## Pruebas nuevas (17)
Página payFull sin bloque When · página de apartado con When · PI payFull por el total ($75→7500) con metadata de amarre · PI de apartado $250 → $50 (5000) · PI $635 → 40% (25400) · `join:true` rechazado en la puerta embebida · confirm con PI sin pagar no crea nada · confirm con monto alterado (7400) rechazado · checkout bajo el carrito equivocado = 404 · PI ajeno rechazado · la confirmación correcta crea la orden pagada ($75, `paid`) · re-confirm + replay de webhook = exactamente una orden (`already:true`) · la página renderiza el estado PAID del servidor · el apartado se reserva como `deposit` ($50 de $250, saldo $200) · estáticos del cableado + pin SW v124.
