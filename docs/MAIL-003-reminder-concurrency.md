# MAIL-003 — Concurrencia de recordatorios

## Diagnóstico y alcance

Base: `main` actualizado desde `origin`, commit `34ce716146972ef04c1b8972249a5280f0decad1`.
Rama: `fix/reminder-concurrency`. Fecha: 17 de diciembre de 2026.

El worker leía reservas fuera de la transacción que creaba los recordatorios. Una cancelación o reprogramación podía eliminar los trabajos y, a continuación, el worker volver a crearlos con esa lectura antigua. Tras adquirir el lease, el envío usaba la copia seleccionada sin comprobar si el trabajo seguía existiendo o si la reserva seguía confirmada. Además, `update` fallaba cuando una invalidación eliminaba el trabajo durante la adquisición o el envío, pudiendo detener el resto del lote. Las transiciones financieras a `PAYMENT_REVIEW` no invalidaban los recordatorios pendientes.

Se modifica exclusivamente el protocolo de generación, invalidación y entrega de la cola y sus pruebas. No cambia el modelo de datos ni se añaden migraciones. Se mantienen las claves existentes, el contenido de los demás correos y los comportamientos de PAY-001, PAY-002 y BUG-001.

## Solución y orden de concurrencia

1. **Generación:** la consulta inicial solo proporciona candidatos. Para cada candidato se adquiere `agenda` en una transacción corta y se relee la reserva. Debe existir, estar `CONFIRMED`, conservar el inicio y destinatario observados y estar en el intervalo abierto `(ahora, ahora + 24 h)`. El `upsert` ocurre bajo ese mismo bloqueo. Si la mutación ganó, no se recrea el recordatorio antiguo; si ganó la generación, la mutación posterior lo invalida.
2. **Adquisición:** `email` serializa la selección entre instancias. Se omiten trabajos con un bloqueo activo `email-job:<id>` mediante `pg_try_advisory_xact_lock`. Se incrementa `attempts` y se establece un lease de 60 segundos usando `updateMany`; si desapareció el candidato, se continúa con los demás. El lease queda confirmado antes del envío.
3. **Propiedad:** una transacción independiente adquiere el bloqueo PostgreSQL por trabajo y lo conserva durante SMTP. El par `(id, attempts)` identifica al propietario del intento. Un propietario antiguo no puede enviar ni escribir el resultado de un intento recuperado. Otra instancia no recupera un envío activo aunque el lease venza.
4. **Revalidación e inicio:** dentro de una segunda transacción corta se adquiere `agenda`, se bloquea la fila `EmailJob` con `FOR UPDATE` y se relee. Debe existir, estar pendiente, pertenecer al intento y tener lease vigente. Para `reminder:` se comprueban reserva existente, estado, inicio ISO exacto, intervalo futuro de 24 horas y destinatario. Un recordatorio inválido se elimina. La fila bloqueada también ordena una eliminación directa concurrente.
5. **SMTP:** se invoca `sendMail` dentro de esa sección crítica, pero **su promesa no se espera allí**. Se confirma y libera `agenda`; la espera de SMTP mantiene solamente el bloqueo por trabajo. Se adjunta inmediatamente un manejador de rechazo para evitar rechazos no manejados mientras termina la transacción corta.
6. **Resultado:** éxito y fallo utilizan `updateMany` condicionado por propietario y estado pendiente. Una eliminación concurrente es un resultado válido de cero filas, no una excepción ni una recreación. Se conserva el backoff `min(3600, 2^intentos_previos * 30)` segundos y el máximo de ocho adquisiciones. Los trabajos agotados permanecen pendientes para revisión.
7. **Invalidación:** cancelar, reprogramar y las ramas financieras que pasan a `PAYMENT_REVIEW` eliminan pendientes en la misma transacción de agenda que modifica la reserva. Los correos ya marcados como enviados no se eliminan.

### Límite y semántica del inicio

El **inicio lógico del envío es la invocación de `transport.sendMail`**, ordenada con las mutaciones mediante `agenda`. No es la adquisición del lease ni la aceptación remota de SMTP. Una mutación confirmada antes de ese punto impide iniciar el recordatorio obsoleto. Una mutación posterior puede terminar mientras SMTP está pendiente: el correo ya iniciado puede llegar con la información anterior. Esta semántica evita mantener el bloqueo global de agenda durante la latencia de red.

Cada instancia procesa **un correo a la vez**, como máximo diez adquisiciones por tick; `running` evita ticks superpuestos. Con N instancias hay como máximo N llamadas SMTP activas en condiciones normales y un propietario activo por trabajo. No se introduce un límite global fijo para trabajos distintos. Los bloqueos son PostgreSQL, no mutex locales. Durante el inicio se necesitan dos conexiones simultáneas del pool por instancia: una para el guard por trabajo y otra para la transacción corta. Dimensionar el pool con margen para las peticiones normales; un pool de una sola conexión no permite este protocolo.

La transacción del guard tiene timeout de 120 segundos. Se mantienen `connectionTimeout = 10 s` y `socketTimeout = 15 s` del transporte. El timeout de socket mide inactividad, no duración total. La exclusión dura mientras se conserva el guard; no es una garantía frente a pérdida de conexión, caída de proceso o expiración de esa transacción.

## Pruebas deterministas

`backend/test/integration/notifications.test.ts` conserva las pruebas anteriores y añade barreras de promesas, sin sleeps para ordenar carreras:

- Cancelación después de consultar candidatos, antes de generar: no recrea el recordatorio.
- Cancelación y reprogramación después del commit del lease, antes de invocar SMTP.
- Cambio real mediante `PaymentsService.apply` de `CONFIRMED` a `PAYMENT_REVIEW` antes del envío.
- Eliminación tras el lease y entre selección y adquisición: ningún error detiene los demás trabajos.
- Cambio de destinatario y fecha pasada antes del envío: se descarta la copia obsoleta.
- Dos instancias con clientes Prisma distintos: el lease vigente impide duplicados.
- Lease vencido antes del inicio: el antiguo propietario no envía tras la recuperación.
- SMTP bloqueado y lease vencido: la segunda instancia no duplica; la cancelación termina antes de resolver SMTP, demostrando que agenda está libre.
- Fallo SMTP controlado después de cancelación o reprogramación: no resucita el trabajo; la nueva fecha puede generar su propio recordatorio.
- Entrega normal única; reintentos, backoff, ocho intentos y recuperación de leases existentes.

`backend/test/integration/email-delivery.test.ts` conserva la recuperación de contraseña con SMTP real y añade entrega de confirmación, cancelación y recuperación de reserva mediante sus productores reales. Comprueba en Mailpit destinatario, cuerpo, asunto, una entrega por trabajo y un intento. Las pruebas de carreras simulan exclusivamente el transporte para controlar el orden; las operaciones de reserva y cola usan PostgreSQL real.

## Entorno y resultados

PostgreSQL 16 Alpine y Mailpit v1.27.4 en contenedores exclusivos `mail003-postgres` y `mail003-mailpit`. PostgreSQL usa tmpfs, base `mail003_test` y puerto local 15432. Mailpit usa 11025/18025. Credenciales sintéticas de prueba; sin SMTP autenticado ni token de pagos. Cada integración crea y elimina su propio esquema aleatorio mediante el arnés existente. No se utilizan datos de clientes ni se modifican contenedores o volúmenes de demostración.

Validación local final (todos con código de salida 0):

| Comando | Resultado |
| --- | --- |
| `npm run db:generate` | Prisma Client generado; sin migraciones nuevas |
| `npm run typecheck` | Correcto |
| `npm test` | 26 pruebas aprobadas |
| `npm run test:integration` | 76 pruebas aprobadas, incluidas PAY-001, PAY-002, BUG-001 y SMTP real |
| `npm run test:coverage` | 102 pruebas aprobadas; líneas globales 92,68 %, worker 98,32 %, ramas del worker 85,96 % |
| `npm run build` | Backend y frontend compilados |
| `npm run test:frontend` | 18 pruebas aprobadas |
| `node scripts/check-structure.mjs` | Correcto |
| `git diff --check` | Sin errores |

La suite específica `npm run test:notifications` pasa sus 22 pruebas. Ninguna prueba anterior se eliminó. Las barreras añadidas se ajustaron para restaurar los métodos originales del proxy Prisma entre escenarios; la ejecución final completa pasa sin esperas arbitrarias. Los resultados de GitHub Actions se consultan sobre el commit publicado y se enlazan en el PR; este documento registra los resultados locales.

## Riesgos residuales y operación

- SMTP y PostgreSQL no comparten una transacción. Un correo aceptado por SMTP no se puede retirar. Si el proceso pierde la respuesta o falla antes de persistir `sentAt`, un reintento puede duplicarlo. El `Message-ID` estable ayuda a correlacionar, pero no garantiza deduplicación ni entrega exactamente una vez.
- Una pérdida del guard o su timeout puede permitir recuperación mientras el resultado remoto sigue siendo incierto. El límite de ocho intentos y el backoff se conservan; no se promete exclusión física ilimitada frente a particiones de red.
- La cola y las transiciones soportadas dependen del protocolo `agenda`. Escrituras SQL externas a la reserva que omitan ese bloqueo no participan en la garantía. La eliminación directa del trabajo sí se ordena con el inicio por el bloqueo de fila.
- La selección examina los candidatos disponibles para saltar guards ocupados; colas muy grandes aumentan el coste de esa consulta y deben vigilarse. Los guards consumen una conexión durante SMTP, sin retener agenda.
- Desplegar todas las instancias del worker con esta versión, deteniendo/drenando las antiguas. Un worker antiguo no respeta el nuevo guard ni revalida. No se requiere migración o transformación de trabajos; los existentes se revalidan antes de enviarse.
- Una invalidación posterior al inicio puede borrar el trabajo mientras el correo termina de salir. No se conserva en esa fila una confirmación de entrega ya eliminada; la auditoría de reserva sigue registrando la mutación.
