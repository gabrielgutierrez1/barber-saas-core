# BUG-001: identidad de la solicitud de reserva

`Reservation.initialRequestHash` guarda SHA-256 de un arreglo JSON con versión
`reservation:v1`, serviceId, professionalId, date, time, customerName,
customerEmail y customerPhone, en ese orden. Los UUID se convierten a minúsculas;
fecha y hora conservan sus formatos validados YYYY-MM-DD y HH:mm. Se recortan
espacios exteriores del nombre (se conserva su capitalización) y del correo;
el correo se convierte a minúsculas antes de validarlo. El teléfono elimina
espacios ASCII, paréntesis y guiones, conserva `+` y no infiere códigos de país.
Teléfono omitido y null representan ausencia. Nombre, correo y teléfono se
persisten normalizados.

La huella se escribe únicamente al crear la reserva dentro de la transacción
con el bloqueo de agenda existente. Reintentar con la misma huella devuelve
el ID, estado efectivo y vencimiento existentes, incluso después de reprogramar
o desactivar el servicio. Otra huella devuelve 409 antes de validar disponibilidad.
El reintento no modifica la reserva ni invoca checkout o notificaciones.

## Migración y reservas anteriores

`20261208000000_reservation_initial_request_hash` agrega una columna nullable,
sin borrar registros, modificar migraciones anteriores ni rellenar huellas.
Debe desplegarse antes del backend nuevo. No necesita extensiones PostgreSQL.

Una reserva sin huella siempre devuelve 409 si se reutiliza su token en POST
/api/public/reservations, incluso cuando los campos actuales coinciden. No se
puede reconstruir con certeza la fecha/hora/profesional originales desde el
registro actual; la ausencia de un evento MOVE tampoco prueba que nunca cambió.
No se asigna una huella durante el reintento. Esta limitación es intencional:
consultar el ID conocido, recuperar por correo, pagar, cancelar y reprogramar
siguen usando las rutas existentes. Un cliente antiguo que perdió la respuesta
de creación deberá recuperar su reserva, no crearla nuevamente con otro token.

Las pruebas de booking cubren concurrencia con el mismo token, conflictos por
cada campo, normalización, ausencia de teléfono, reprogramación confirmada a otro
día/hora/profesional, ausencia de correos/pagos duplicados y acceso/checkout/
cancelación de registros sin huella. Las pruebas usan PostgreSQL descartable y
aplican las migraciones reales en esquemas aleatorios.
