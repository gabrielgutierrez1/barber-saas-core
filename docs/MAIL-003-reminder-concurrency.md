# MAIL-003 — Concurrencia de recordatorios

## Diagnóstico y alcance

Base: `main` actualizado desde `origin`, commit `34ce716146972ef04c1b8972249a5280f0decad1`.
Rama: `fix/reminder-concurrency`. Fecha: 17 de diciembre de 2026.

El worker leía reservas fuera de la transacción que creaba los recordatorios. Una cancelación o reprogramación podía eliminar los trabajos y, a continuación, el worker volver a crearlos con esa lectura antigua. Tras adquirir el lease, el envío usaba la copia seleccionada sin comprobar si el trabajo seguía existiendo o si la reserva seguía confirmada. Además, `update` fallaba cuando una invalidación eliminaba el trabajo durante la adquisición o el envío, pudiendo detener el resto del lote. Las transiciones financieras a `PAYMENT_REVIEW` no invalidaban los recordatorios pendientes.

Se modifica exclusivamente el protocolo de generación, invalidación, reintento administrativo y entrega de la cola y sus pruebas. No cambia el modelo de datos ni se añaden migraciones. Se mantienen las claves existentes, el contenido de los demás correos y los comportamientos de PAY-001, PAY-002 y BUG-001.

## Corrección focalizada de la revisión del PR #22

Esta revisión parte de `8a98e73172ad8d9e50a76244adab426d7d7c185f`, sin rebase ni cambios de lógica financiera de PAY-001, PAY-002 o PAY-005. Se detectaron dos carreras adicionales:

- `ExperienceController.retry()` podía poner `attempts = 0` durante el octavo SMTP si había vencido el lease. El envío original perdía su propiedad `(id, attempts)` y no podía registrar `sentAt`.
- La invalidación borraba un trabajo activo. La generación podía recrear la misma clave con otro ID, eludir el guard basado en ID y perder el registro de la entrega anterior. Cambiar solamente el nombre del guard no habría preservado ese resultado.

El protocolo compartido usa ahora `email-job:<key>` mediante `tryEmailJobLock`, tanto para seleccionar/enviar como para invalidar y reintentar. La invalidación conserva las filas con guard ocupado. Su clave única impide recrearlas, y el worker original puede persistir `sentAt` incluso después de cancelar o pasar a revisión. Las filas enviadas siguen retenidas, de modo que reconfirmar o volver al mismo horario no genera otra entrega de esa identidad ya satisfecha. No hace falta una migración: se reutilizan `key` único, `sentAt`, `attempts` y los advisory locks existentes.

Reprogramar al mismo inicio, incluido cambiar de profesional, no invalida el recordatorio: el contenido no incluye al profesional ni cambia el horario mostrado. Esto también conserva el backoff y los intentos de trabajos que no están enviándose. Un horario distinto tiene otra clave y admite una nueva entrega legítima. Si SMTP falla y la reserva sigue válida —incluida una reconfirmación durante el envío— se conserva la fila y el backoff. Si al fallar sigue obsoleta, se elimina bajo agenda; no se registra una entrega exitosa ni se recrea la fila desde el callback.

El reintento HTTP adquiere el guard sin esperar y devuelve 409 si está ocupado, aunque el lease haya vencido. Solo restablece trabajos agotados, pendientes y sin lease vigente. OwnerGuard y la exclusión de `reset:` y `booking-access:` permanecen intactos.

## Solución y orden de concurrencia

1. **Generación:** la consulta inicial solo proporciona candidatos. Para cada candidato se adquiere `agenda` en una transacción corta y se relee la reserva. Debe existir, estar `CONFIRMED`, conservar el inicio y destinatario observados y estar en el intervalo abierto `(ahora, ahora + 24 h)`. El `upsert` ocurre bajo ese mismo bloqueo. Si la mutación ganó, no se recrea el recordatorio antiguo; si ganó la generación, la mutación posterior lo invalida.
2. **Adquisición:** `email` serializa la selección entre instancias. Se omiten trabajos con un bloqueo activo `email-job:<key>` mediante `pg_try_advisory_xact_lock`. Se incrementa `attempts` y se establece un lease de 60 segundos usando `updateMany`; si desapareció el candidato, se continúa con los demás. El lease queda confirmado antes del envío.
3. **Propiedad:** una transacción independiente adquiere el bloqueo PostgreSQL por identidad lógica y lo conserva durante SMTP y la persistencia de su resultado. El par `(id, attempts)` identifica al propietario del intento. Un propietario antiguo no puede enviar ni escribir el resultado de un intento recuperado. Otra instancia no recupera un envío activo aunque el lease venza.
4. **Revalidación e inicio:** dentro de una segunda transacción corta se adquiere `agenda`, se bloquea la fila `EmailJob` con `FOR UPDATE` y se relee. Debe existir, estar pendiente, pertenecer al intento y tener lease vigente. Para `reminder:` se comprueban reserva existente, estado, inicio ISO exacto, intervalo futuro de 24 horas y destinatario. Un recordatorio inválido se elimina. La fila bloqueada también ordena una eliminación directa concurrente.
5. **SMTP:** se invoca `sendMail` dentro de esa sección crítica, pero **su promesa no se espera allí**. Se confirma y libera `agenda`; la espera de SMTP mantiene solamente el bloqueo por trabajo. Se adjunta inmediatamente un manejador de rechazo para evitar rechazos no manejados mientras termina la transacción corta.
6. **Resultado:** éxito y fallo utilizan `updateMany` condicionado por propietario y estado pendiente. La invalidación de la aplicación conserva las filas activas para registrar el resultado. Una eliminación directa externa sigue siendo un resultado válido de cero filas, no una excepción ni una recreación. Si SMTP falla, se revalida bajo agenda: se elimina un recordatorio que siga obsoleto o se conserva el backoff si sigue vigente. Se conserva el backoff `min(3600, 2^intentos_previos * 30)` segundos y el máximo de ocho adquisiciones. Los trabajos agotados permanecen pendientes para revisión.
7. **Invalidación:** cancelar, cambiar de horario y las ramas financieras que pasan a `PAYMENT_REVIEW` consultan los pendientes en la misma transacción de agenda que modifica la reserva. Solo eliminan filas cuyo guard pueden adquirir sin esperar. Si el guard está ocupado, conservan la fila para la revalidación o persistencia del worker. Los correos ya marcados como enviados no se eliminan. Un cambio de profesional al mismo inicio no invalida.

### Orden de locks y ausencia de esperas circulares

- Selección: `email` → **try** guard lógico → actualización de lease; commit antes del envío.
- Envío: **try** guard lógico en una transacción independiente → `agenda` en una transacción corta → fila `EmailJob` → invocación SMTP. Agenda y fila se liberan antes de esperar SMTP; el guard permanece hasta persistir el resultado.
- Invalidación: `agenda` → **try** guard lógico → eliminación condicional. Si el guard está ocupado, se conserva la fila y se continúa, sin esperar a SMTP.
- Reintento administrativo: lectura por ID → **try** guard lógico → `updateMany` con las restricciones originales. No toma agenda ni `email`.
- Resultado fallido: con el guard lógico aún retenido, transacción corta `agenda` → revalidación → backoff o eliminación. El éxito solo actualiza el propietario protegido.

Ningún código que tiene agenda espera el guard. Esto evita el ciclo con el worker que ya tiene el guard y necesita agenda. Generación hace `upsert` sin sobrescribir una fila existente; no necesita esperar el guard. Las restricciones de propietario se revalidan en SQL, no solo con una lectura previa.

### Límite y semántica del inicio

El **inicio lógico del envío es la invocación de `transport.sendMail`**, ordenada con las mutaciones mediante `agenda`. No es la adquisición del lease ni la aceptación remota de SMTP. Una mutación confirmada antes de ese punto impide iniciar el recordatorio obsoleto. Una mutación posterior puede terminar mientras SMTP está pendiente: el correo ya iniciado puede llegar con la información anterior. Esta semántica evita mantener el bloqueo global de agenda durante la latencia de red.

Cada instancia procesa **un correo a la vez**, como máximo diez adquisiciones por tick; `running` evita ticks superpuestos. Con N instancias hay como máximo N llamadas SMTP activas en condiciones normales y un propietario activo por clave lógica. No se introduce un límite global fijo para trabajos distintos. Los bloqueos son PostgreSQL, no mutex locales. Durante el inicio se necesitan dos conexiones simultáneas del pool por instancia: una para el guard por trabajo y otra para la transacción corta. Dimensionar el pool con margen para las peticiones normales; un pool de una sola conexión no permite este protocolo.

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
- Octavo SMTP bloqueado, lease vencido y reintento administrativo HTTP: 409, `attempts = 8` intacto, `sentAt` persistido y ninguna segunda entrega con otra instancia.
- Reintento legítimo agotado sin envío activo; respuestas 401/403 sin permiso; exclusión de enlaces de contraseña y reserva.
- SMTP bloqueado con dos instancias durante cambio de profesional, reprogramación al mismo horario, ida y vuelta a otro horario y ciclo real `CONFIRMED → PAYMENT_REVIEW → CONFIRMED`. La fila conserva su ID, hay un único recordatorio y el éxito queda registrado.
- Cambio de profesional sin SMTP activo conserva ID, backoff y ocho intentos agotados.
- Fallo después de revisión/reconfirmación conserva backoff e identidad; después permite un reintento legítimo.
- Un horario distinto permite otra entrega y conserva los resultados de ambos horarios.

Se conserva el escenario anterior de cancelación durante SMTP; su aserción se fortalece para exigir que la fila original quede marcada como enviada, en lugar de desaparecer. No se elimina ninguna prueba anterior.

`backend/test/integration/email-delivery.test.ts` conserva la recuperación de contraseña con SMTP real y añade entrega de confirmación, cancelación y recuperación de reserva mediante sus productores reales. Comprueba en Mailpit destinatario, cuerpo, asunto, una entrega por trabajo y un intento. Las pruebas de carreras simulan exclusivamente el transporte para controlar el orden; las operaciones de reserva y cola usan PostgreSQL real.

## Entorno y resultados

PostgreSQL 16 Alpine y Mailpit v1.27.4 en contenedores exclusivos `mail003-review-postgres` y `mail003-review-mailpit`. PostgreSQL usa tmpfs, base `mail003_test` y puerto local 15432. Mailpit usa 11025/18025. Credenciales sintéticas de prueba; sin SMTP autenticado ni token de pagos. Cada integración crea y elimina su propio esquema aleatorio mediante el arnés existente. No se utilizan datos de clientes ni se modifican contenedores o volúmenes de demostración.

Validación local final de la corrección focalizada (todos con código de salida 0):

| Comando | Resultado |
| --- | --- |
| `npm run db:generate` | Prisma Client generado; sin migraciones nuevas |
| `npm run typecheck` | Correcto |
| `npm test` | 26 pruebas aprobadas |
| `npm run test:integration` | 85 pruebas aprobadas, incluidas PAY-001, PAY-002, BUG-001 y SMTP real |
| `npm run test:coverage` | 111 pruebas aprobadas; líneas globales 92,80 %, worker 98,25 %, ramas del worker 87,27 %; helper de protocolo 100 % líneas |
| `npm run build` | Backend y frontend compilados |
| `npm run test:frontend` | 18 pruebas aprobadas |
| `node scripts/check-structure.mjs` | Correcto |
| `git diff --check` | Sin errores |

La suite específica `npm run test:notifications` pasa sus 31 pruebas. Ninguna prueba anterior se eliminó. Las barreras añadidas se ajustaron para restaurar los métodos originales del proxy Prisma entre escenarios; la ejecución final completa pasa sin esperas arbitrarias. Los resultados de GitHub Actions se consultan sobre el commit publicado y se enlazan en el PR; este documento registra los resultados locales.

## Riesgos residuales y operación

- SMTP y PostgreSQL no comparten una transacción. Un correo aceptado por SMTP no se puede retirar. Si el proceso pierde la respuesta o falla antes de persistir `sentAt`, un reintento puede duplicarlo. El `Message-ID` estable ayuda a correlacionar, pero no garantiza deduplicación ni entrega exactamente una vez.
- Una pérdida del guard o su timeout puede permitir recuperación mientras el resultado remoto sigue siendo incierto. El límite de ocho intentos y el backoff se conservan; no se promete exclusión física ilimitada frente a particiones de red.
- La cola y las transiciones soportadas dependen del protocolo `agenda`. Escrituras SQL externas a la reserva que omitan ese bloqueo no participan en la garantía. La eliminación directa del trabajo sí se ordena con el inicio por el bloqueo de fila.
- La selección examina los candidatos disponibles para saltar guards ocupados; colas muy grandes aumentan el coste de esa consulta y deben vigilarse. Los guards consumen una conexión durante SMTP, sin retener agenda.
- Desplegar todas las instancias del worker con esta versión, deteniendo/drenando las antiguas. Las instancias de la primera versión de MAIL-003 usan un guard por ID, incompatible con este guard por clave. Drenar también esas instancias; no realizar un despliegue mixto de ambos protocolos. No se requiere migración o transformación de trabajos; los existentes se revalidan antes de enviarse.
- Una eliminación SQL externa que ignore el guard puede borrar la fila después del inicio. El guard lógico impide SMTP simultáneo de otra fila con la misma clave mientras está retenido, pero no reconstruye el registro borrado. La garantía de conservar el resultado exige usar la invalidación de la aplicación, que mantiene la fila activa.
