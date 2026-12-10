# PAY-001: recuperación del worker de conciliación

La consulta inicial de PostgreSQL podía rechazar la promesa lanzada por `setInterval`
y generar un `unhandledRejection`. Ahora `tick()` captura el fallo del ciclo y conserva
el `finally` que libera `running`. Los errores por reserva siguen siendo independientes;
los fallos al actualizar `updatedAt` ahora se registran en vez de silenciarse.

Los eventos JSON `reconciliation_worker_failed` (etapa `scan`),
`reconciliation_failed`, `payment_apply_failed` y `reconciliation_update_failed`
identifican la operación y, cuando corresponde, la reserva o pago. No incluyen
excepciones crudas, credenciales ni respuestas del proveedor.

Se conserva el intervalo de 60 segundos, el lote de 10 y la rotación existente.
No se agrega backoff exponencial: durante una caída total la consulta inicial falla
una vez por minuto y termina el ciclo; conservar esa cadencia evita demorar la
recuperación y la detección de aprobaciones o devoluciones. El bloqueo `running`
evita superposición dentro del proceso. No es un bloqueo distribuido.

`BACKGROUND_JOBS=false` impide crear el intervalo. El cierre lo cancela y elimina
su referencia; una operación ya iniciada puede terminar, sin nuevos ciclos.
No cambian checkout, webhooks, conciliación manual, estados ni idempotencia.

## Pruebas reproducibles

Después de `npm run db:generate` y `npm run build:backend`:

- `node --import tsx --test backend/test/payment-worker.test.ts`: mocks de base y
  proveedor, temporizador virtual, caída y recuperación, fallos por etapa,
  exclusión concurrente, configuración, cierre y logs sin contenido sensible.
- `npm run test:integration`: incluye PAY-001 en `payment-consistency.test.ts`,
  con PostgreSQL aislado y Mercado Pago simulado. Verifica que una caída y un timeout
  no confirmen el pago y que reintentar después no duplique pagos ni notificaciones.

La integración exige `TEST_DATABASE_URL` con nombre de base que contenga `test`;
el helper crea y elimina un esquema aleatorio por prueba. SMTP y Mailpit también
deben apuntar a servicios descartables. No se requieren credenciales de Mercado Pago.

## Validación local (2026-12-10)

Pasaron `npm run db:generate`, `npm run typecheck`, `npm test` (24 pruebas),
`npm run test:integration` (50 pruebas), `npm run test:coverage`, `npm run build`,
`npm run test:frontend` (11 pruebas), `git diff --check` y el chequeo de estructura.
La cobertura de líneas de pagos fue 91,85 %. Se usaron contenedores exclusivos de
PostgreSQL y Mailpit, con credenciales ficticias y proveedor de pagos simulado.
