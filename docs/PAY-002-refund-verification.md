# PAY-002 — Verificación financiera de devoluciones

## Diagnóstico

`ReservationsService.review()` limpiaba `reviewRequired` al guardar una nota, aunque Mercado Pago seguía informando un pago aprobado. Además, un duplicado degradaba una reserva confirmada a revisión y mezclaba la disponibilidad del horario con el seguimiento del dinero.

## Diseño y estados

Se mantienen `Reservation.status` (agenda), `PaymentAttempt.status` (proveedor) y `AuditEvent` (gestión administrativa). Se agregan `financialStatus`, `refundedAmount` y `verifiedAt` a cada intento. `reviewRequired` es un indicador de atención, nunca evidencia de reembolso.

| Estado financiero | Significado y transición |
| --- | --- |
| `UNVERIFIED` | Información histórica o evidencia insuficiente. Solo una consulta autenticada puede establecer un estado financiero verificado. Un pago pendiente/rechazado sin incidencia previa no requiere atención administrativa. |
| `APPLIED` | Pago aprobado, íntegro, con importe y moneda válidos, aplicado a una reserva confirmada. Cancelar la reserva lo convierte en `REFUND_REQUIRED`. |
| `REFUND_REQUIRED` | Cobro tardío, duplicado, incorrecto o asociado a una cancelación. Puede aplicarse a una reserva por decisión administrativa si es un pago válido, sin devolución parcial, y el horario está disponible. Nunca se convierte en `REFUNDED` por una nota. |
| `PARTIAL_REFUND` | Hay devolución comprobada inferior al importe cobrado. El saldo sigue pendiente. No sirve como pago íntegro para confirmar la reserva. |
| `REFUNDED` | El proveedor informa `refunded` y el importe acumulado devuelto coincide exactamente con el total original de ese pago. Cierra únicamente ese intento. |
| `CHARGEBACK` | Incidente de contracargo, distinto de una devolución voluntaria; conserva atención requerida. Una nota no lo elimina. |

`verifiedAt` registra la fecha de observación autenticada; por sí sola no demuestra devolución completa. El importe acumulado se conserva incluso si un contracargo posterior omite o reinicia ese dato. La aplicación sigue sin emitir cobros o reembolsos automáticos.

## Evidencia del proveedor

La consulta utiliza `Payment.get` del SDK con credenciales exclusivamente del backend. Los webhooks validan su firma y obtienen nuevamente el pago desde la API; no usan el cuerpo del webhook como evidencia financiera. Se comprueban ID solicitado/devuelto, referencia de reserva (incluida la referencia legada), fecha del proveedor, importe positivo y moneda. Un intento existente no puede cambiar de reserva, importe original ni moneda.

Un cobro incorrecto se compara con el precio de la reserva para impedir su aplicación. Para verificar su devolución se exige devolver **el importe realmente cobrado**, no el precio esperado del servicio. Esto permite resolver, por ejemplo, un cobro erróneo de 5.000 sobre una reserva de 12.000 sin dar por válido ese cobro para la reserva.

La [documentación oficial de reembolsos de Mercado Pago](https://www.mercadopago.cl/developers/es/docs/sales-processing/cancellations-and-refunds) indica consultar el pago para contrastar `status` y `transaction_amount_refunded`. Una devolución parcial puede conservar el estado `approved`; por eso dicho estado no basta para confirmar una reserva ni para declarar una devolución completa. Devoluciones solicitadas o pendientes sin total acreditado conservan la obligación. Los [campos oficiales del reporte](https://www.mercadopago.cl/developers/es/docs/reports/account-money/report-fields) distinguen REFUND de CHARGEBACK.

No se aceptan identificadores de reembolso, importes ni estados del frontend como evidencia. Se utiliza el total acumulado del pago, sin inventar identificadores de reembolso individuales.

## Flujo del propietario

1. Confirmar o cancelar la reserva desde su gestión administrativa. Cancelar libera inmediatamente el horario y conserva los importes pendientes.
2. Realizar la devolución manualmente en Mercado Pago.
3. Pulsar **Verificar en Mercado Pago** desde reservas o pagos. La conciliación consulta los intentos conocidos y los descubiertos por búsqueda, independientemente de su cierre administrativo anterior.
4. Revisar el resultado por intento: pendiente, parcial, verificado o contracargo. El panel muestra importes con su moneda y distingue reserva, pago secundario y obligación financiera.

Las acciones `review`, `reconcile`, historial financiero y auditoría conservan `OwnerGuard`. Se prueba rechazo de STAFF y anónimos. Cancelar una reserva por un flujo permitido no equivale a resolver su dinero.

## Agenda, duplicados y concurrencia

Un duplicado conserva el pago principal y la reserva confirmada. Su devolución no cancela la reserva ni borra otros pendientes. Un reembolso parcial/completo o contracargo del pago principal coloca la reserva en revisión de agenda; se puede cancelarla o elegir otro pago íntegro válido, sin ocultar el incidente anterior.

La consulta externa ocurre antes de abrir la transacción de agenda. La actualización y las decisiones administrativas comparten el bloqueo transaccional `agenda`. `providerUpdatedAt` rechaza respuestas antiguas; los importes acumulados no pueden retroceder. Una repetición idéntica no duplica eventos ni notificaciones. Se permite enriquecer una observación incompleta con la misma fecha del proveedor y verificar registros históricos sin `verifiedAt`.

Los fallos de búsqueda/consulta se registran sin errores crudos, tokens ni datos bancarios. Un fallo de búsqueda no impide consultar pagos ya conocidos. Si fallan todas las consultas, se informa error y se preserva la evidencia anterior. Las respuestas parciales incluyen el número de fallos; `searchFailed` señala una búsqueda fallida aunque se hayan podido consultar intentos conocidos.

## Auditoría y notificaciones

`FINANCIAL_VERIFICATION` registra reserva, pago, actor (propietario o proveedor), estado anterior/posterior, importe, moneda, total devuelto, fecha del proveedor y fecha de observación. Las decisiones administrativas registran sus estados y nota sin sustituir evidencia. La cancelación registra las transiciones financieras afectadas. Los reintentos administrativos idénticos se deduplican por contenido de auditoría bajo el mismo bloqueo.

Las notificaciones de cancelación y decisión no afirman que se devolvió el dinero. Solo `REFUNDED` permite notificar una devolución completa, identificando el pago. Los contracargos generan mensajes de incidente, nunca de devolución voluntaria.

## Migración y compatibilidad

Migración nueva: `backend/prisma/migrations/20261210000000_refund_verification/migration.sql`. No modifica migraciones anteriores ni elimina datos.

Todos los intentos históricos comienzan en `UNVERIFIED`, con importe devuelto y fecha de verificación nulos. Se vuelve a requerir revisión para estados históricos `approved`, `refunded` y `charged_back`, incluso cuando una nota había dejado `reviewRequired = false`. Se conservan las revisiones anteriores, los IDs, importes, monedas, fechas y reservas. La reserva no cambia de estado por la migración. Conciliar un pago principal válido puede limpiarlo como `APPLIED`; los duplicados y cancelados permanecen pendientes.

Aplicar la migración antes de desplegar el backend/frontend nuevos y regenerar Prisma. Evitar convivencia prolongada con el backend anterior, que aún permite limpiar revisiones. No revertir el esquema eliminando los campos: contienen evidencia nueva. Una reversión de aplicación requiere mantener restringida la gestión antigua de pagos.

La prueba de migración reconstruye la tabla anterior dentro de un esquema PostgreSQL descartable, aplica el SQL nuevo sobre registros aprobados, reembolsados, contracargados y rechazados, y verifica conservación de información y reapertura conservadora.

## Validación

Pruebas ejecutadas con PostgreSQL 16 y Mailpit 1.27.4 dedicados, esquemas aleatorios y proveedor simulado. Sin credenciales ni transacciones reales de Mercado Pago.

Resultados locales finales (2026-12-10):

| Comando | Resultado |
| --- | --- |
| `npm run db:generate` | Correcto |
| `npm run typecheck` | Correcto |
| `npm test` | 24 pruebas aprobadas |
| `npm run test:integration` | 54 pruebas aprobadas, incluida migración histórica |
| `npm run test:coverage` | 78 pruebas aprobadas; líneas 90,50 %, ramas 90,83 % en los módulos configurados |
| `npm run build` | Backend y Next.js correctos |
| `npm run test:frontend` | 12 pruebas aprobadas |
| `git diff --check` | Correcto |
| `node scripts/check-structure.mjs` | Correcto |

Los intentos iniciales dentro del sandbox no pudieron completar el runner/conexiones locales; los resultados de esta tabla corresponden a las ejecuciones posteriores autorizadas contra los contenedores aislados. GitHub Actions se comprueba en el PR para el commit publicado.

Se conservan las pruebas de agenda, permisos, idempotencia BUG-001 y recuperación PAY-001. Se actualizan expectativas que antes permitían cerrar un duplicado con una nota: ahora la nota mantiene el pendiente y el test aporta después evidencia del proveedor. Los fixtures de PAY-001 incluyen la consulta de intentos conocidos y la referencia del pago, manteniendo sus aserciones de recuperación.

## Límites y riesgos pendientes

- No se inicia ninguna devolución ni se resuelve automáticamente un contracargo; requiere atención del propietario.
- La verificación acredita el estado informado por Mercado Pago, no el plazo posterior de abono bancario al comprador.
- Una respuesta incompleta, importe contradictorio o versión regresiva conserva el pendiente/evidencia anterior y exige reintento o investigación.
- La búsqueda existente está limitada a 100 resultados; los intentos ya persistidos siempre se incluyen. El worker conserva su ventana de 180 días y lote de 10 reservas. Los casos históricos fuera de esa ventana requieren conciliación manual.
- La migración incrementará temporalmente las revisiones de pagos históricos válidos; es deliberado para no aceptar cierres administrativos como evidencia financiera.
- El bloqueo de agenda es global, como en la arquitectura existente; no se realizan peticiones externas dentro de él.
- Las pruebas del panel cubren etiquetas y acciones mediante tests de frontend y compilación; no sustituyen una revisión visual manual en navegador.
