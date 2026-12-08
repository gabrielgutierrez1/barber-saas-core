# PR #18: revisión de seguridad e integración de main

Validación local realizada el 2026-12-08 sobre `fix/security-hardening-and-access`.
Se integró `origin/main` en `3ab3a3ee` (merge del PR #19), sin modificar `main`.

## Conflicto y correcciones

El único conflicto textual estaba en los imports de
`backend/test/integration/booking.test.ts`: se conservaron `createHash` de BUG-001
y los imports de filesystem, sistema y rutas de las pruebas de imágenes.
Se conservaron todos los casos de ambos padres (22 nombres de pruebas de main,
21 de la rama original), incluidos idempotencia, continuación de checkout,
permisos STAFF y eliminación de imágenes. Se añadió acceso OWNER/anónimo.

- `TRUST_PROXY_HOPS`: configuración estricta 0–10, valor predeterminado 0,
  error de arranque ante valores inválidos; pruebas con Express real comprueban
  que XFF no sustituye la IP directa y que solo se consume el salto configurado.
- Galería: bloqueo PostgreSQL para escritura y limpieza, borrado posterior al
  commit con nueva lectura de referencias; rechazo 409 al reutilizar un archivo
  eliminado. Prueba determinista de restauración entre commit y limpieza,
  rollback, enlaces simbólicos, directorios, rutas inválidas, URLs externas y
  conservación de cargas sin referencias. No hay barridos de directorios.
- Se mantienen `OwnerGuard`, pestaña Clientes oculta para STAFF y carga de datos
  restringida a OWNER; se añade la misma restricción al contenido de la pestaña.
- Restauración de entorno de aplicación, SMTP, webhook y uploads; eliminación de
  directorios temporales al terminar, incluso cuando una prueba falla.

La configuración de proxy y las condiciones operativas de uploads están en
[deployment.md](deployment.md). Si falla una limpieza puede quedar un huérfano;
se prioriza conservar archivos. Un editor con una imagen eliminada debe subirla
nuevamente. Todas las instancias deben compartir uploads y este flujo de escritura.

## Resultados reales

Node 22.23.5, npm 10.9.9, PostgreSQL 16 y Mailpit 1.27.4 locales en contenedores
exclusivos para esta revisión. Base descartable `barber_pr18_test`; cada prueba
crea/migra un esquema aleatorio y lo elimina al terminar. No se usó la base de
la instalación existente.

| Comando | Resultado |
| --- | --- |
| `npm run db:generate` | OK, Prisma Client 6.19.3 |
| `npm run typecheck` | OK |
| `npm test` | 14/14, 0 omitidas |
| `npm run test:integration` | 49/49, 0 omitidas |
| `npm run test:coverage` | 63/63, 0 omitidas |
| `npm run build` | OK, backend y frontend |
| `npm run test:frontend` | 11/11, 0 omitidas |
| `git diff --check` y `git diff --cached --check` | OK |
| `node scripts/check-structure.mjs` | OK |

Cobertura con la configuración existente de c8: 89.89% sentencias/líneas,
89.45% ramas y 78.20% funciones. Este porcentaje corresponde a auth,
notifications, payments y reservations; no representa todo el repositorio.
Las nuevas pruebas de proxy y galería sí se ejecutan en la suite de cobertura.

Los resultados de GitHub Actions del commit publicado se registran en la
descripción del PR. El PR queda abierto para revisión manual, sin auto-merge.
