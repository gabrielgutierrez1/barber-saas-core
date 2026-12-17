import type { EmailJob } from '@prisma/client';
import type { Tx } from '../../common/database';

// Use the durable logical identity, not the replaceable row ID. Never wait for
// this guard while holding agenda: an active sender may itself need agenda.
export async function tryEmailJobLock(tx: Tx, key: string) {
  const [guard] = await tx.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtext(${`email-job:${key}`})) AS acquired`;
  return guard.acquired;
}

// Caller holds agenda. Other email types do not depend on reservation state.
export async function isEmailJobCurrent(tx: Tx, job: Pick<EmailJob, 'key' | 'to'>) {
  if (!job.key.startsWith('reminder:')) return true;
  const match = /^reminder:([0-9a-f-]{36}):(.+)$/i.exec(job.key);
  const reservation = match ? await tx.reservation.findUnique({ where: { id: match[1] } }) : null;
  const now = Date.now();
  return (
    !!reservation &&
    reservation.status === 'CONFIRMED' &&
    reservation.startsAt.toISOString() === match![2] &&
    reservation.startsAt.getTime() > now &&
    reservation.startsAt.getTime() < now + 24 * 3600_000 &&
    reservation.customerEmail === job.to
  );
}
