import { Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { DateTime } from 'luxon';
import { Database, lock } from '../../common/database';
import { renderEmail } from './email-template';
@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  constructor(private db: Database) {}
  onModuleInit() {
    if (process.env.BACKGROUND_JOBS !== 'false')
      this.timer = setInterval(() => void this.tick(), 30_000);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  async tick() {
    if (this.running || !process.env.SMTP_HOST) return;
    this.running = true;
    try {
      const salon = await this.db.salon.findUniqueOrThrow({ where: { id: 1 } });
      const reminders = await this.db.reservation.findMany({
        where: {
          status: 'CONFIRMED',
          startsAt: { gt: new Date(), lt: new Date(Date.now() + 24 * 3600_000) },
        },
      });
      for (const r of reminders) {
        await this.db.$transaction(async (tx) => {
          await lock(tx, 'agenda');
          const current = await tx.reservation.findUnique({ where: { id: r.id } });
          if (
            !current ||
            current.status !== 'CONFIRMED' ||
            current.startsAt.getTime() !== r.startsAt.getTime() ||
            current.customerEmail !== r.customerEmail ||
            current.startsAt.getTime() <= Date.now() ||
            current.startsAt.getTime() >= Date.now() + 24 * 3600_000
          )
            return;
          const key = `reminder:${current.id}:${current.startsAt.toISOString()}`;
          await tx.emailJob.upsert({
            where: { key },
            update: {},
            create: {
              key,
              to: current.customerEmail,
              subject: `Recordatorio: ${salon.name}`,
              text: `Te esperamos el ${DateTime.fromJSDate(current.startsAt).setZone(salon.timeZone).toFormat('dd/MM/yyyy HH:mm')} para ${current.serviceName}. Contacto: ${salon.contactPhone}`,
            },
          });
        });
      }

      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        ...(process.env.SMTP_USER
          ? { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } }
          : {}),
        connectionTimeout: 10000,
        socketTimeout: 15000,
      });
      try {
        for (let i = 0; i < 10; i++) {
          const job = await this.db.$transaction(async (tx) => {
            await lock(tx, 'email');
            const candidates = await tx.emailJob.findMany({
              where: {
                sentAt: null,
                attempts: { lt: 8 },
                availableAt: { lte: new Date() },
                OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            });
            for (const candidate of candidates) {
              const [guard] = await tx.$queryRaw<{ acquired: boolean }[]>`
                SELECT pg_try_advisory_xact_lock(hashtext(${`email-job:${candidate.id}`})) AS acquired`;
              if (!guard.acquired) continue;
              // Invalidation may delete a selected row before lease acquisition.
              const claimed = await tx.emailJob.updateMany({
                where: { id: candidate.id, sentAt: null, attempts: candidate.attempts },
                data: { leaseUntil: new Date(Date.now() + 60_000), attempts: { increment: 1 } },
              });
              if (claimed.count) return candidate;
            }
            return null;
          });
          if (!job) break;
          // The per-job guard outlives the agenda transaction and the SMTP call.
          // A recovered lease cannot start another send while this guard is held.
          await this.db.$transaction(
            async (guard) => {
              const [held] = await guard.$queryRaw<{ acquired: boolean }[]>`
              SELECT pg_try_advisory_xact_lock(hashtext(${`email-job:${job.id}`})) AS acquired`;
              if (!held.acquired) return;
              const ownership = { id: job.id, attempts: job.attempts + 1, sentAt: null };
              let delivery: Promise<unknown> | undefined;
              await this.db.$transaction(async (tx) => {
                await lock(tx, 'agenda');
                // Serialize even direct deletion with the logical start of delivery.
                await tx.$queryRaw`SELECT id FROM "EmailJob" WHERE id = ${job.id}::uuid FOR UPDATE`;
                const current = await tx.emailJob.findFirst({ where: ownership });
                if (!current || !current.leaseUntil || current.leaseUntil.getTime() <= Date.now())
                  return;
                if (current.key.startsWith('reminder:')) {
                  const match = /^reminder:([0-9a-f-]{36}):(.+)$/i.exec(current.key);
                  const reservation = match
                    ? await tx.reservation.findUnique({ where: { id: match[1] } })
                    : null;
                  if (
                    !reservation ||
                    reservation.status !== 'CONFIRMED' ||
                    reservation.startsAt.toISOString() !== match![2] ||
                    reservation.startsAt.getTime() <= Date.now() ||
                    reservation.startsAt.getTime() >= Date.now() + 24 * 3600_000 ||
                    reservation.customerEmail !== current.to
                  ) {
                    await tx.emailJob.deleteMany({ where: ownership });
                    return;
                  }
                }
                // Linearization point: invoking sendMail while agenda is locked.
                // Do not await SMTP here. Later mutations cannot recall an initiated send.
                try {
                  delivery = Promise.resolve(
                    transport.sendMail({
                      from: process.env.SMTP_FROM,
                      to: current.to,
                      subject: current.subject,
                      text: current.text,
                      html: renderEmail(current, salon, process.env.PUBLIC_WEB_URL!),
                      messageId: `<${current.id}@${new URL(process.env.PUBLIC_WEB_URL!).hostname}>`,
                    }),
                  );
                } catch (error) {
                  delivery = Promise.reject(error);
                }
                // Attach immediately: SMTP may reject before the transaction commits.
                void delivery.catch(() => {});
              });
              if (!delivery) return;
              try {
                await delivery;
                await this.db.emailJob.updateMany({
                  where: ownership,
                  data: { sentAt: new Date(), leaseUntil: null },
                });
              } catch {
                await this.db.emailJob.updateMany({
                  where: ownership,
                  data: {
                    leaseUntil: null,
                    availableAt: new Date(
                      Date.now() + Math.min(3600, 2 ** job.attempts * 30) * 1000,
                    ),
                  },
                });
                console.error(JSON.stringify({ event: 'email_delivery_failed', jobId: job.id }));
              }
            },
            { timeout: 120_000 },
          );
        }
      } finally {
        transport.close?.();
      }
    } catch {
      console.error(JSON.stringify({ event: 'notification_worker_failed' }));
    } finally {
      this.running = false;
    }
  }
}
@Module({ providers: [NotificationsService] })
export class NotificationsModule {}
