import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { DateTime } from 'luxon';
import type { ReservationStatus } from '@prisma/client';
import { testApp } from '../helpers/test-app';
import { restoreEnvironment } from '../helpers/environment';

test('cola de notificaciones: fallos, reintentos y reservas', { timeout: 60_000 }, async (t) => {
  restoreEnvironment(t, ['SMTP_HOST', 'SMTP_FROM', 'SMTP_USER', 'SMTP_PASSWORD']);
  process.env.SMTP_HOST = 'smtp.invalid';
  process.env.SMTP_FROM = 'no-reply@salon.test';
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASSWORD;
  const { db, worker, app } = await testApp(t);
  let failing = false;
  const delivered: nodemailer.SendMailOptions[] = [];
  const send = t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async (mail: nodemailer.SendMailOptions) => {
      if (failing) throw new Error('controlled SMTP unavailable');
      delivered.push(mail);
    },
  }));
  const errors = t.mock.method(console, 'error', () => {});
  const fresh = (id: string) => db.emailJob.findUniqueOrThrow({ where: { id } });
  const enqueue = (attempts = 0) =>
    db.emailJob.create({
      data: {
        key: `test:${randomUUID()}`,
        to: 'client@example.test',
        subject: 'Notificación',
        text: 'Texto plano',
        attempts,
      },
    });

  await t.test(
    'SMTP caído conserva el trabajo y programa 30 segundos; recuperado libera lease',
    async () => {
      const job = await enqueue();
      failing = true;
      const before = Date.now();
      await worker.tick();
      const failed = await fresh(job.id);
      assert.equal(failed.sentAt, null);
      assert.equal(failed.attempts, 1);
      assert.equal(failed.leaseUntil, null);
      assert.ok(failed.availableAt.getTime() >= before + 30_000);
      assert.ok(failed.availableAt.getTime() <= Date.now() + 30_000);
      assert.equal(errors.mock.calls.length, 1);
      assert.deepEqual(JSON.parse(errors.mock.calls[0].arguments[0]), {
        event: 'email_delivery_failed',
        jobId: job.id,
      });
      failing = false;
      await worker.tick();
      assert.equal((await fresh(job.id)).attempts, 1, 'no adelanta el reintento');
      await db.emailJob.update({ where: { id: job.id }, data: { availableAt: new Date(0) } });
      await worker.tick();
      const recovered = await fresh(job.id);
      assert.ok(recovered.sentAt);
      assert.equal(recovered.attempts, 2);
      assert.equal(recovered.leaseUntil, null);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].text, job.text);
      assert.ok(String(delivered[0].html).includes('Salón SMTP &amp; Spa'));
      await worker.tick();
      assert.equal(delivered.length, 1);
      assert.equal((await fresh(job.id)).attempts, 2);
    },
  );

  await t.test('backoff exponencial hasta una hora y máximo de ocho intentos', async () => {
    const job = await enqueue();
    failing = true;
    for (let attempt = 0; attempt < 8; attempt++) {
      await db.emailJob.update({ where: { id: job.id }, data: { availableAt: new Date(0) } });
      const before = Date.now();
      await worker.tick();
      const row = await fresh(job.id);
      const backoff = Math.min(3600, 2 ** attempt * 30) * 1000;
      assert.equal(row.attempts, attempt + 1);
      assert.equal(row.sentAt, null);
      assert.equal(row.leaseUntil, null);
      assert.ok(row.availableAt.getTime() >= before + backoff);
      assert.ok(row.availableAt.getTime() <= Date.now() + backoff);
    }
    failing = false;
    await db.emailJob.update({ where: { id: job.id }, data: { availableAt: new Date(0) } });
    const count = delivered.length;
    await worker.tick();
    assert.equal(delivered.length, count);
    assert.equal((await fresh(job.id)).attempts, 8);
    assert.equal((await fresh(job.id)).sentAt, null, 'agotado permanece para revisión');
  });

  await t.test('respeta lease vigente y recupera lease vencido', async () => {
    const job = await enqueue();
    await db.emailJob.update({
      where: { id: job.id },
      data: { leaseUntil: new Date(Date.now() + 60_000) },
    });
    await worker.tick();
    assert.equal((await fresh(job.id)).attempts, 0);
    await db.emailJob.update({ where: { id: job.id }, data: { leaseUntil: new Date(0) } });
    await Promise.all([worker.tick(), worker.tick()]);
    assert.equal((await fresh(job.id)).attempts, 1);
    assert.equal((await fresh(job.id)).leaseUntil, null);
    assert.equal(delivered.filter((m) => m.messageId?.startsWith(`<${job.id}@`)).length, 1);
  });

  const service = await db.service.create({
    data: { name: 'Corte SMTP', price: 12000, durationMin: 30 },
  });
  const professional = await db.professional.create({
    data: {
      name: 'Profesional',
      openingHour: 0,
      closingHour: 24,
      workDays: [1, 2, 3, 4, 5, 6, 7],
      services: { connect: { id: service.id } },
    },
  });
  const reservation = (status: ReservationStatus, hours: number) =>
    db.reservation.create({
      data: {
        serviceId: service.id,
        professionalId: professional.id,
        serviceName: service.name,
        customerName: 'Ana',
        customerEmail: `booking-${randomUUID()}@example.test`,
        startsAt: new Date(Date.now() + hours * 3600_000),
        endsAt: new Date(Date.now() + hours * 3600_000 + 1800_000),
        expiresAt: new Date(Date.now() + 600_000),
        bookingTokenHash: randomUUID(),
        priceSnapshot: 12000,
        status,
      },
    });
  const { ReservationsService } = await import('../../dist/modules/reservations/reservations.js');
  const reservations = app.get(ReservationsService);

  await t.test(
    'solo confirmadas futuras dentro de 24 horas reciben un recordatorio único',
    async () => {
      const valid = await reservation('CONFIRMED', 2);
      for (const status of ['CANCELLED', 'EXPIRED', 'PENDING_PAYMENT', 'PAYMENT_REVIEW'] as const)
        await reservation(status, 3);
      await reservation('CONFIRMED', -2);
      await reservation('CONFIRMED', 25);
      await worker.tick();
      await worker.tick();
      const reminders = await db.emailJob.findMany({ where: { key: { startsWith: 'reminder:' } } });
      assert.equal(reminders.length, 1);
      assert.equal(reminders[0].key, `reminder:${valid.id}:${valid.startsAt.toISOString()}`);
      assert.equal(reminders[0].to, valid.customerEmail);
      assert.ok(
        reminders[0].text.includes(
          DateTime.fromJSDate(valid.startsAt)
            .setZone('America/Santiago')
            .toFormat('dd/MM/yyyy HH:mm'),
        ),
      );
      assert.ok(reminders[0].sentAt);
      assert.equal(reminders[0].attempts, 1);
    },
  );

  await t.test(
    'cancelar elimina recordatorio pendiente y envía la cancelación una sola vez',
    async () => {
      const r = await reservation('CONFIRMED', 4);
      failing = true;
      await worker.tick();
      const old = await db.emailJob.findUniqueOrThrow({
        where: { key: `reminder:${r.id}:${r.startsAt.toISOString()}` },
      });
      assert.equal(old.sentAt, null);
      await reservations.cancel(r.id, 'test');
      await reservations.cancel(r.id, 'test');
      assert.equal(await db.emailJob.count({ where: { id: old.id } }), 0);
      failing = false;
      await worker.tick();
      await worker.tick();
      const mails = delivered.filter((m) => m.to === r.customerEmail);
      assert.equal(mails.length, 1);
      assert.ok(String(mails[0].subject).includes('Reserva cancelada'));
      assert.ok(String(mails[0].text).includes('Ana, tu reserva de Corte SMTP'));
    },
  );

  await t.test(
    'reprogramar elimina recordatorio antiguo e informa nueva fecha en la zona del salón',
    async () => {
      const r = await reservation('CONFIRMED', 6);
      failing = true;
      await worker.tick();
      const oldKey = `reminder:${r.id}:${r.startsAt.toISOString()}`;
      assert.equal(await db.emailJob.count({ where: { key: oldKey, sentAt: null } }), 1);
      const next = DateTime.now().setZone('America/Santiago').plus({ hours: 10 }).startOf('hour');
      await reservations.move(
        r.id,
        { date: next.toISODate()!, time: next.toFormat('HH:mm'), professionalId: professional.id },
        'test',
      );
      assert.equal(await db.emailJob.count({ where: { key: oldKey } }), 0);
      failing = false;
      await worker.tick();
      await worker.tick();
      const mails = delivered.filter((m) => m.to === r.customerEmail);
      assert.equal(mails.length, 2, 'solo aviso de cambio y recordatorio nuevo');
      assert.ok(mails.some((m) => String(m.subject).includes('Reprogramada')));
      assert.ok(mails.some((m) => String(m.subject).includes('Recordatorio')));
      for (const mail of mails)
        assert.ok(String(mail.text).includes(next.toFormat('dd/MM/yyyy HH:mm')));
      assert.equal(
        await db.emailJob.count({ where: { key: { startsWith: `reminder:${r.id}:` } } }),
        1,
      );
    },
  );

  await t.test('sin SMTP configurado no intenta procesar la cola', async () => {
    delete process.env.SMTP_HOST;
    const count = send.mock.calls.length;
    await worker.tick();
    assert.equal(send.mock.calls.length, count);
  });
});

const barrier = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test('MAIL-003: concurrencia determinista de recordatorios', { timeout: 90_000 }, async (t) => {
  restoreEnvironment(t, ['SMTP_HOST', 'SMTP_FROM']);
  process.env.SMTP_HOST = 'smtp.invalid';
  process.env.SMTP_FROM = 'test@example.test';
  const { db, worker, app } = await testApp(t);
  const { Database } = await import('../../dist/common/database.js');
  const { NotificationsService } = await import(
    '../../dist/modules/notifications/notifications.js'
  );
  const { ReservationsService } = await import('../../dist/modules/reservations/reservations.js');
  const { PaymentsService } = await import('../../dist/modules/payments/payments.js');
  const otherDb = new Database();
  t.after(() => otherDb.$disconnect());
  const other = new NotificationsService(otherDb);
  const reservations = app.get(ReservationsService);
  const payments = app.get(PaymentsService);
  const service = await db.service.create({
    data: { name: 'MAIL-003', price: 12000, durationMin: 30 },
  });
  const professional = await db.professional.create({
    data: {
      name: 'MAIL-003',
      openingHour: 0,
      closingHour: 24,
      workDays: [1, 2, 3, 4, 5, 6, 7],
      services: { connect: { id: service.id } },
    },
  });
  const create = () =>
    db.reservation.create({
      data: {
        serviceId: service.id,
        professionalId: professional.id,
        serviceName: service.name,
        customerName: 'Prueba',
        customerEmail: `${randomUUID()}@example.test`,
        startsAt: DateTime.now().plus({ hours: 2 }).startOf('hour').toJSDate(),
        endsAt: DateTime.now().plus({ hours: 2 }).startOf('hour').plus({ minutes: 30 }).toJSDate(),
        expiresAt: new Date(),
        bookingTokenHash: randomUUID(),
        priceSnapshot: 12000,
        status: 'CONFIRMED',
      },
    });
  const delivered: nodemailer.SendMailOptions[] = [];
  let smtp: (mail: nodemailer.SendMailOptions) => Promise<void> = async (mail) => {
    delivered.push(mail);
  };
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: (mail: nodemailer.SendMailOptions) => smtp(mail),
  }));
  const errors = t.mock.method(console, 'error', () => {});
  const originalTransaction = db.$transaction;
  const transaction = db.$transaction.bind(db);
  // Pause after the lease transaction has COMMITTED, before the worker continues.
  const pauseLease = (st: import('node:test').TestContext) => {
    const reached = barrier(),
      resume = barrier();
    let paused = false;
    db.$transaction = (async (...args: Parameters<typeof transaction>) => {
      const result = await transaction(...args);
      if (!paused && result && typeof result === 'object' && 'key' in result) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      return result;
    }) as typeof db.$transaction;
    st.after(() => {
      db.$transaction = originalTransaction;
    });
    st.after(() => resume.resolve());
    return { reached, resume };
  };
  const clear = async () => {
    await db.emailJob.deleteMany();
    await db.paymentAttempt.deleteMany();
    await db.reservation.deleteMany();
    delivered.length = 0;
  };
  await t.test('cancelación durante generación no recrea el trabajo', async (st) => {
    await clear();
    const r = await create();
    const reached = barrier(),
      resume = barrier();
    const find = db.reservation.findMany.bind(db.reservation);
    db.reservation.findMany = (async (...args: Parameters<typeof find>) => {
      const rows = await find(...args);
      reached.resolve();
      await resume.promise;
      return rows;
    }) as typeof db.reservation.findMany;
    st.after(() => {
      db.reservation.findMany = find;
    });
    const ticking = worker.tick();
    await reached.promise;
    try {
      await reservations.cancel(r.id, 'owner');
    } finally {
      resume.resolve();
    }
    await ticking;
    assert.equal(await db.emailJob.count({ where: { key: { startsWith: 'reminder:' } } }), 0);
    assert.equal(delivered.length, 1);
    assert.match(String(delivered[0].subject), /cancelada/);
  });
  for (const change of ['cancel', 'move', 'review', 'delete', 'recipient', 'past'] as const) {
    await t.test(`${change} después del lease y antes de SMTP`, async (st) => {
      await clear();
      const r = await create();
      const gate = pauseLease(st);
      const ticking = worker.tick();
      await gate.reached.promise;
      try {
        if (change === 'cancel') await reservations.cancel(r.id, 'owner');
        if (change === 'move') {
          const next = DateTime.now()
            .setZone('America/Santiago')
            .plus({ hours: 5 })
            .startOf('hour');
          await reservations.move(
            r.id,
            {
              date: next.toISODate()!,
              time: next.toFormat('HH:mm'),
              professionalId: professional.id,
            },
            'owner',
          );
        }
        if (change === 'review') {
          await payments.apply({
            id: randomUUID(),
            externalReference: r.id,
            amount: 1,
            currency: 'CLP',
            status: 'approved',
            refundedAmount: 0,
            updatedAt: new Date(),
          });
          assert.equal(
            (await db.reservation.findUniqueOrThrow({ where: { id: r.id } })).status,
            'PAYMENT_REVIEW',
          );
          assert.equal(await db.emailJob.count({ where: { key: { startsWith: 'reminder:' } } }), 0);
        }
        if (change === 'delete') await db.emailJob.deleteMany();
        if (change === 'recipient')
          await db.reservation.update({
            where: { id: r.id },
            data: { customerEmail: 'changed@example.test' },
          });
        if (change === 'past')
          await db.reservation.update({ where: { id: r.id }, data: { startsAt: new Date(0) } });
        await db.emailJob.create({
          data: {
            key: `other:${randomUUID()}`,
            to: 'other@example.test',
            subject: 'Otro',
            text: 'Continúa',
          },
        });
      } finally {
        gate.resume.resolve();
      }
      await ticking;
      assert.equal(delivered.filter((m) => String(m.subject).includes('Recordatorio')).length, 0);
      assert.ok(delivered.some((m) => m.to === 'other@example.test'));
      assert.equal(
        errors.mock.calls.filter((c) =>
          String(c.arguments[0]).includes('notification_worker_failed'),
        ).length,
        0,
      );
    });
  }
  await t.test(
    'eliminación entre selección y adquisición del lease permite continuar',
    async () => {
      await clear();
      const r = await create();
      await db.emailJob.create({
        data: {
          key: `reminder:${r.id}:${r.startsAt.toISOString()}`,
          to: r.customerEmail,
          subject: 'Recordatorio',
          text: 'Prueba',
          createdAt: new Date(0),
        },
      });
      await db.emailJob.create({
        data: {
          key: 'other:selection',
          to: 'other@example.test',
          subject: 'Otro',
          text: 'Siguiente',
        },
      });
      const selected = barrier(),
        resume = barrier();
      let paused = false;
      const extended = otherDb.$extends({
        query: {
          emailJob: {
            async findMany({ args, query }) {
              const rows = await query(args);
              if (!paused && rows.length) {
                paused = true;
                selected.resolve();
                await resume.promise;
              }
              return rows;
            },
          },
        },
      });
      const selectedWorker = new NotificationsService(extended as unknown as typeof db);
      const ticking = selectedWorker.tick();
      await selected.promise;
      try {
        await reservations.cancel(r.id, 'owner');
      } finally {
        resume.resolve();
      }
      await ticking;
      assert.ok(delivered.some((mail) => mail.to === 'other@example.test'));
      assert.equal(delivered.filter((m) => String(m.subject).includes('Recordatorio')).length, 0);
      assert.equal(delivered.filter((m) => String(m.subject).includes('cancelada')).length, 1);
      assert.equal(
        errors.mock.calls.filter((c) =>
          String(c.arguments[0]).includes('notification_worker_failed'),
        ).length,
        0,
      );
    },
  );
  await t.test('propietario antiguo no envía después de recuperar el lease', async (st) => {
    await clear();
    await create();
    const gate = pauseLease(st);
    const ticking = worker.tick();
    await gate.reached.promise;
    try {
      await db.emailJob.updateMany({ data: { leaseUntil: new Date(0) } });
      await other.tick();
    } finally {
      gate.resume.resolve();
    }
    await ticking;
    assert.equal(delivered.length, 1);
    assert.equal((await db.emailJob.findFirstOrThrow()).attempts, 2);
  });
  await t.test('dos instancias, lease vencido durante SMTP y agenda disponible', async () => {
    await clear();
    const r = await create();
    const entered = barrier(),
      finish = barrier();
    smtp = async (mail) => {
      delivered.push(mail);
      entered.resolve();
      await finish.promise;
    };
    const ticking = worker.tick();
    await entered.promise;
    try {
      await db.emailJob.updateMany({ data: { leaseUntil: new Date(0) } });
      await other.tick();
      assert.equal(delivered.length, 1, 'guard impide recuperar un envío activo');
      // Must finish BEFORE SMTP resolves: the global agenda lock is not held.
      await reservations.cancel(r.id, 'owner');
    } finally {
      finish.resolve();
    }
    await ticking;
    smtp = async (mail) => {
      delivered.push(mail);
    };
    assert.equal(delivered.filter((m) => String(m.subject).includes('Recordatorio')).length, 1);
    const sent = await db.emailJob.findFirstOrThrow({
      where: { key: { startsWith: 'reminder:' } },
    });
    assert.ok(sent.sentAt, 'la cancelación conserva el resultado del envío ya iniciado');
    assert.equal(sent.attempts, 1);
  });
  for (const change of ['cancel', 'move'] as const) {
    await t.test(`fallo SMTP concurrente con ${change} no resucita el trabajo`, async () => {
      await clear();
      const r = await create();
      const entered = barrier(),
        fail = barrier();
      smtp = async (mail) => {
        if (String(mail.subject).includes('Recordatorio')) {
          entered.resolve();
          await fail.promise;
          throw new Error('SMTP controlado');
        }
        delivered.push(mail);
      };
      const ticking = worker.tick();
      await entered.promise;
      try {
        if (change === 'cancel') await reservations.cancel(r.id, 'owner');
        else {
          const next = DateTime.now()
            .setZone('America/Santiago')
            .plus({ hours: 5 })
            .startOf('hour');
          await reservations.move(
            r.id,
            {
              date: next.toISODate()!,
              time: next.toFormat('HH:mm'),
              professionalId: professional.id,
            },
            'owner',
          );
        }
      } finally {
        fail.resolve();
      }
      await ticking;
      smtp = async (mail) => {
        delivered.push(mail);
      };
      await worker.tick();
      assert.equal(
        await db.emailJob.count({ where: { key: `reminder:${r.id}:${r.startsAt.toISOString()}` } }),
        0,
      );
      assert.equal(
        delivered.filter((m) => String(m.subject).includes('Recordatorio')).length,
        change === 'move' ? 1 : 0,
      );
    });
  }
  await t.test(
    'dos instancias seleccionan el mismo recordatorio; envío normal único',
    async (st) => {
      await clear();
      await create();
      const gate = pauseLease(st);
      const ticking = worker.tick();
      await gate.reached.promise;
      try {
        await other.tick();
      } finally {
        gate.resume.resolve();
      }
      await ticking;
      await other.tick();
      assert.equal(delivered.length, 1);
      const job = await db.emailJob.findFirstOrThrow();
      assert.equal(job.attempts, 1);
      assert.ok(job.sentAt);
    },
  );
  const freshJob = (id: string) => db.emailJob.findUniqueOrThrow({ where: { id } });
  const reminderKey = (r: { id: string; startsAt: Date }) =>
    `reminder:${r.id}:${r.startsAt.toISOString()}`;
  const moveTo = (id: string, startsAt: Date, professionalId = professional.id) => {
    const local = DateTime.fromJSDate(startsAt).setZone('America/Santiago');
    return reservations.move(
      id,
      { date: local.toISODate()!, time: local.toFormat('HH:mm'), professionalId },
      'owner',
    );
  };
  const reviewAndConfirm = async (id: string, inspectReview: () => Promise<void>) => {
    await payments.apply({
      id: randomUUID(),
      externalReference: id,
      amount: 1,
      currency: 'CLP',
      status: 'approved',
      refundedAmount: 0,
      updatedAt: new Date(),
    });
    assert.equal(
      (await db.reservation.findUniqueOrThrow({ where: { id } })).status,
      'PAYMENT_REVIEW',
    );
    await inspectReview();
    const validPaymentId = randomUUID();
    await payments.apply({
      id: validPaymentId,
      externalReference: id,
      amount: 12000,
      currency: 'CLP',
      status: 'approved',
      refundedAmount: 0,
      updatedAt: new Date(),
    });
    await reservations.review(
      id,
      { status: 'CONFIRMED', note: 'Pago verificado', paymentAttemptId: validPaymentId },
      'owner',
    );
    assert.equal((await db.reservation.findUniqueOrThrow({ where: { id } })).status, 'CONFIRMED');
  };

  const { JwtService } = await import('@nestjs/jwt');
  const owner = await db.user.create({
    data: {
      name: 'Owner MAIL-003',
      email: 'owner-mail003@example.test',
      passwordHash: 'unused-test-hash',
      role: 'OWNER',
    },
  });
  const staff = await db.user.create({
    data: {
      name: 'Staff MAIL-003',
      email: 'staff-mail003@example.test',
      passwordHash: 'unused-test-hash',
      role: 'STAFF',
    },
  });
  const ownerToken = await app.get(JwtService).signAsync({ sub: owner.id, version: 0 });
  const staffToken = await app.get(JwtService).signAsync({ sub: staff.id, version: 0 });
  const retry = async (id: string, token = ownerToken) => {
    const response = await fetch(`${await app.getUrl()}/api/admin/notifications/${id}/retry`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    await response.text();
    return response.status;
  };
  await t.test(
    'reintento administrativo no roba el octavo envío activo con lease vencido',
    async () => {
      await clear();
      const r = await create();
      const job = await db.emailJob.create({
        data: {
          key: reminderKey(r),
          to: r.customerEmail,
          subject: 'Recordatorio',
          text: 'Prueba',
          attempts: 7,
        },
      });
      const entered = barrier(),
        finish = barrier();
      smtp = async (mail) => {
        delivered.push(mail);
        entered.resolve();
        await finish.promise;
      };
      const ticking = worker.tick();
      await entered.promise;
      try {
        await db.emailJob.update({ where: { id: job.id }, data: { leaseUntil: new Date(0) } });
        assert.equal(await retry(job.id), 409);
        assert.equal((await freshJob(job.id)).attempts, 8);
        await other.tick();
        assert.equal(delivered.length, 1);
      } finally {
        finish.resolve();
        await ticking;
      }
      await ticking;
      assert.ok((await freshJob(job.id)).sentAt);
      assert.equal((await freshJob(job.id)).attempts, 8);
      assert.equal(await retry(job.id), 409);
      await other.tick();
      await worker.tick();
      assert.equal(delivered.length, 1);
      smtp = async (mail) => {
        delivered.push(mail);
      };
    },
  );
  await t.test(
    'reintento agotado legítimo, OwnerGuard y exclusión de enlaces privados',
    async () => {
      await clear();
      const job = await db.emailJob.create({
        data: {
          key: 'reservation:exhausted',
          to: 'retry@example.test',
          subject: 'Reserva',
          text: 'Prueba',
          attempts: 8,
        },
      });
      assert.equal(await retry(job.id, ''), 401);
      assert.equal(await retry(job.id, staffToken), 403);
      assert.equal((await freshJob(job.id)).attempts, 8);
      assert.equal(await retry(job.id), 201);
      assert.equal((await freshJob(job.id)).attempts, 0);
      await worker.tick();
      assert.ok((await freshJob(job.id)).sentAt);
      assert.equal(delivered.length, 1);
      for (const key of ['reset:private', 'booking-access:private']) {
        const restricted = await db.emailJob.create({
          data: {
            key,
            to: 'private@example.test',
            subject: 'Acceso',
            text: 'Prueba',
            attempts: 8,
          },
        });
        assert.equal(await retry(restricted.id), 409);
        assert.equal((await freshJob(restricted.id)).attempts, 8);
      }
    },
  );

  const substitute = await db.professional.create({
    data: {
      name: 'Otro profesional',
      openingHour: 0,
      closingHour: 24,
      workDays: [1, 2, 3, 4, 5, 6, 7],
      services: { connect: { id: service.id } },
    },
  });
  for (const change of ['same-time', 'professional', 'review-cycle', 'away-and-back'] as const) {
    await t.test(`identidad lógica conservada durante SMTP: ${change}`, async () => {
      await clear();
      const r = await create();
      const entered = barrier(),
        finish = barrier();
      smtp = async (mail) => {
        delivered.push(mail);
        if (String(mail.subject).includes('Recordatorio')) {
          entered.resolve();
          await finish.promise;
        }
      };
      const ticking = worker.tick();
      await entered.promise;
      const job = await db.emailJob.findUniqueOrThrow({ where: { key: reminderKey(r) } });
      try {
        await db.emailJob.update({ where: { id: job.id }, data: { leaseUntil: new Date(0) } });
        if (change === 'same-time') await moveTo(r.id, r.startsAt);
        if (change === 'professional') await moveTo(r.id, r.startsAt, substitute.id);
        if (change === 'away-and-back') {
          await moveTo(r.id, new Date(r.startsAt.getTime() + 3 * 3600_000));
          assert.equal((await freshJob(job.id)).sentAt, null);
          await moveTo(r.id, r.startsAt);
        }
        if (change === 'review-cycle')
          await reviewAndConfirm(r.id, async () => {
            assert.equal((await freshJob(job.id)).sentAt, null, 'revisión conserva fila activa');
            await other.tick();
          });
        await other.tick();
        assert.equal((await freshJob(job.id)).attempts, 1);
        assert.equal(await db.emailJob.count({ where: { key: reminderKey(r) } }), 1);
        assert.equal(
          delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
          1,
        );
      } finally {
        finish.resolve();
        await ticking;
      }
      await ticking;
      smtp = async (mail) => {
        delivered.push(mail);
      };
      assert.ok((await freshJob(job.id)).sentAt, 'el resultado persiste en la fila original');
      await other.tick();
      await worker.tick();
      assert.equal(
        delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
        1,
      );
    });
  }
  await t.test(
    'cambio de profesional sin envío activo conserva identidad, backoff e intentos',
    async () => {
      await clear();
      const r = await create();
      const availableAt = new Date(Date.now() + 3600_000);
      const job = await db.emailJob.create({
        data: {
          key: reminderKey(r),
          to: r.customerEmail,
          subject: 'Recordatorio',
          text: 'Prueba',
          attempts: 8,
          availableAt,
        },
      });
      await moveTo(r.id, r.startsAt, substitute.id);
      await moveTo(r.id, r.startsAt, substitute.id);
      const unchanged = await freshJob(job.id);
      assert.equal(unchanged.attempts, 8);
      assert.deepEqual(unchanged.availableAt, availableAt);
      await other.tick();
      assert.equal(
        delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
        0,
      );
    },
  );
  await t.test(
    'fallo tras revisión y reconfirmación conserva backoff y permite reintento posterior',
    async () => {
      await clear();
      const r = await create();
      const entered = barrier(),
        finish = barrier();
      smtp = async (mail) => {
        if (String(mail.subject).includes('Recordatorio')) {
          entered.resolve();
          await finish.promise;
          throw new Error('fallo SMTP controlado');
        }
        delivered.push(mail);
      };
      const ticking = worker.tick();
      await entered.promise;
      const job = await db.emailJob.findUniqueOrThrow({ where: { key: reminderKey(r) } });
      try {
        await reviewAndConfirm(r.id, async () => {
          await other.tick();
        });
      } finally {
        finish.resolve();
        await ticking;
      }
      await ticking;
      const failed = await freshJob(job.id);
      assert.equal(failed.sentAt, null);
      assert.equal(failed.attempts, 1);
      assert.equal(failed.leaseUntil, null);
      assert.ok(failed.availableAt.getTime() > Date.now());
      smtp = async (mail) => {
        delivered.push(mail);
      };
      await other.tick();
      assert.equal(
        delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
        0,
      );
      await db.emailJob.update({ where: { id: job.id }, data: { availableAt: new Date(0) } });
      await other.tick();
      assert.equal((await freshJob(job.id)).attempts, 2);
      assert.ok((await freshJob(job.id)).sentAt);
      await worker.tick();
      assert.equal(
        delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
        1,
      );
    },
  );
  await t.test(
    'otro horario permite entrega nueva y conserva éxito del horario anterior',
    async () => {
      await clear();
      const r = await create();
      const entered = barrier(),
        finish = barrier();
      let first = true;
      smtp = async (mail) => {
        delivered.push(mail);
        if (first && String(mail.subject).includes('Recordatorio')) {
          first = false;
          entered.resolve();
          await finish.promise;
        }
      };
      const ticking = worker.tick();
      await entered.promise;
      const job = await db.emailJob.findUniqueOrThrow({ where: { key: reminderKey(r) } });
      try {
        await moveTo(r.id, new Date(r.startsAt.getTime() + 3 * 3600_000));
        await other.tick();
        assert.equal(
          delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
          2,
        );
      } finally {
        finish.resolve();
        await ticking;
      }
      await ticking;
      assert.ok((await freshJob(job.id)).sentAt);
      const reminders = await db.emailJob.findMany({ where: { key: { startsWith: 'reminder:' } } });
      assert.equal(reminders.length, 2);
      assert.ok(reminders.every((job) => job.sentAt && job.attempts === 1));
      await other.tick();
      assert.equal(
        delivered.filter((mail) => String(mail.subject).includes('Recordatorio')).length,
        2,
      );
      smtp = async (mail) => {
        delivered.push(mail);
      };
    },
  );
});
