import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DateTime } from 'luxon';
import bcrypt from 'bcryptjs';
import { testApp } from '../helpers/test-app';
import { restoreEnvironment } from '../helpers/environment';
import { continueBookingCheckout } from '../../../frontend/src/lib/booking-checkout';
import { ApiError } from '../../../frontend/src/lib/types';

test('instalación independiente: reservas, pagos y autenticación', { timeout: 90_000 }, async (t) => {
  restoreEnvironment(t, ['MP_WEBHOOK_SECRET']);
  const { app, db } = await testApp(t);
  const { PaymentsService, PaymentProvider } = await import('../../dist/modules/payments/payments.js');
  const url = await app.getUrl();
  await db.salon.update({
    where: { id: 1 },
    data: { name: 'Salón de prueba', timeZone: 'UTC', contactEmail: 'test@example.com' },
  });
  const owner = await db.user.create({
    data: {
      name: 'Owner',
      email: 'owner@example.com',
      passwordHash: await bcrypt.hash('test-password-123', 4),
      role: 'OWNER',
    },
  });
  const s1 = await db.service.create({ data: { name: 'Corte', price: 12000, durationMin: 30 } }),
    s2 = await db.service.create({ data: { name: 'Barba', price: 8000, durationMin: 30 } });
  const staff = await db.professional.create({
    data: {
      name: 'Profesional A',
      openingHour: 0,
      closingHour: 24,
      workDays: [1, 2, 3, 4, 5, 6, 7],
      services: { connect: [{ id: s1.id }, { id: s2.id }] },
    },
  });
  const other = await db.professional.create({
    data: {
      name: 'Profesional B',
      openingHour: 0,
      closingHour: 24,
      workDays: [1, 2, 3, 4, 5, 6, 7],
      services: { connect: [{ id: s1.id }] },
    },
  });
  const date = DateTime.utc().plus({ days: 2 }).toISODate()!;
  const body = (serviceId = s1.id, professionalId = staff.id, time = '12:00') => ({
    serviceId,
    professionalId,
    date,
    time,
    customerName: 'Cliente',
    customerEmail: 'client@example.com',
    bookingToken: randomBytes(32).toString('hex'),
  });
  const request = async (path: string, body?: unknown, token?: string) => {
    const res = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, data: await res.json() };
  };
  let first: any, firstBody: any;
  await t.test('bloquea concurrencia entre servicios del mismo profesional', async () => {
    const a = body(),
      b = body(s2.id);
    const results = await Promise.all([
      request('/api/public/reservations', a),
      request('/api/public/reservations', b),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const index = results.findIndex((r) => r.status === 201);
    first = results[index].data;
    firstBody = index === 0 ? a : b;
  });
  await t.test('permite dos profesionales a la misma hora', async () =>
    assert.equal((await request('/api/public/reservations', body(s1.id, other.id))).status, 201),
  );
  await t.test('reintentar el mismo token devuelve la misma reserva', async () => {
    const result = await request('/api/public/reservations', firstBody);
    assert.equal(result.data.id, first.id);
    assert.equal(await db.reservation.count(), 2);
    const hijacked = await request('/api/public/reservations', {
      ...firstBody,
      customerEmail: 'attacker@example.com',
    });
    assert.equal(hijacked.status, 409);
  });
  await t.test('token incorrecto no expone reservas', async () =>
    assert.equal(
      (
        await request(`/api/public/reservations/${first.id}/status`, {
          bookingToken: 'f'.repeat(64),
        })
      ).status,
      404,
    ),
  );
  const payments = app.get(PaymentsService),
    provider = app.get(PaymentProvider);
  await t.test('checkout concurrente genera una sola preferencia y permite reintento', async () => {
    let calls = 0;
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    provider.checkout = async () => {
      calls++;
      entered();
      await gate;
      return { preferenceId: 'test-preference', checkoutUrl: 'https://example.com/checkout' };
    };
    const firstCheckout = payments.checkout(first.id, firstBody.bookingToken);
    await started;
    await assert.rejects(payments.checkout(first.id, firstBody.bookingToken));
    release();
    const results = await Promise.allSettled([firstCheckout]);
    assert.equal(calls, 1);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    await payments.checkout(first.id, firstBody.bookingToken);
    assert.equal(calls, 1);
  });
  await t.test('URL approved no confirma; webhook exige firma y verifica proveedor', async () => {
    const before = await request(`/api/public/reservations/${first.id}/status?status=approved&collection_status=approved`, { bookingToken: firstBody.bookingToken });
    assert.equal(before.data.status, 'PENDING_PAYMENT');
    process.env.MP_WEBHOOK_SECRET = 'test-webhook-secret';
    const ts = String(Date.now());
    const requestId = 'test-request';
    const hash = createHmac('sha256', process.env.MP_WEBHOOK_SECRET)
      .update(`id:900;request-id:${requestId};ts:${ts};`).digest('hex');
    const get = provider.get;
    let calls = 0;
    provider.get = async () => {
      calls++;
      return { id: '900', externalReference: first.id, status: 'pending',
        amount: firstBody.serviceId === s1.id ? 12000 : 8000,
        currency: 'CLP', updatedAt: new Date() };
    };
    try {
      await assert.rejects(payments.webhook('900', `ts=${ts},v1=bad`, requestId, { type: 'payment', data: { id: '900' } }));
      assert.equal(calls, 0);
      await payments.webhook('900', `ts=${ts},v1=${hash}`, requestId, { type: 'payment', data: { id: '900' } });
      assert.equal(calls, 1);
      assert.equal((await db.reservation.findUniqueOrThrow({ where: { id: first.id } })).status, 'PENDING_PAYMENT');
      await db.paymentAttempt.delete({ where: { id: '900' } });
    } finally { provider.get = get; }
  });
  await t.test('rechazo seguido de otro pago aprobado confirma sin bloquearse', async () => {
    const amount = firstBody.serviceId === s1.id ? 12000 : 8000;
    await payments.apply({
      id: '100',
      externalReference: first.id,
      status: 'rejected',
      amount,
      currency: 'CLP',
      updatedAt: new Date('2026-01-01'),
    });
    await payments.apply({
      id: '101',
      externalReference: first.id,
      status: 'approved', refundedAmount: 0,
      amount,
      currency: 'CLP',
      updatedAt: new Date('2026-01-02'),
    });
    assert.equal(
      (await db.reservation.findUniqueOrThrow({ where: { id: first.id } })).status,
      'CONFIRMED',
    );
    assert.equal(await db.paymentAttempt.count(), 2);
    await payments.apply({
      id: '101',
      externalReference: first.id,
      status: 'approved', refundedAmount: 0,
      amount,
      currency: 'CLP',
      updatedAt: new Date('2026-01-02'),
    });
    assert.equal(await db.emailJob.count(), 1);
    const confirmation = await db.emailJob.findFirstOrThrow();
    assert.equal(confirmation.to, firstBody.customerEmail);
    assert.match(confirmation.subject, /Salón de prueba.*confirmada/i);
    assert.ok(confirmation.text.includes(first.id));
    assert.ok(confirmation.text.includes(`${date.slice(8)}/${date.slice(5, 7)}/${date.slice(0, 4)} 12:00`));
  });
  await t.test('un reembolso y eventos antiguos no revierten el estado', async () => {
    const amount = firstBody.serviceId === s1.id ? 12000 : 8000;
    await payments.apply({
      id: '101',
      externalReference: first.id,
      status: 'refunded',
      refundedAmount: amount,
      amount,
      currency: 'CLP',
      updatedAt: new Date('2026-01-03'),
    });
    await payments.apply({
      id: '101',
      externalReference: first.id,
      status: 'approved', refundedAmount: 0,
      amount,
      currency: 'CLP',
      updatedAt: new Date('2026-01-02'),
    });
    assert.equal(
      (await db.paymentAttempt.findUniqueOrThrow({ where: { id: '101' } })).status,
      'refunded',
    );
    assert.equal(
      (await db.reservation.findUniqueOrThrow({ where: { id: first.id } })).status,
      'PAYMENT_REVIEW',
    );
  });
  let token = '';
  await t.test('administración requiere sesión; login funciona', async () => {
    assert.equal((await request('/api/admin/reservations')).status, 401);
    const login = await request('/api/auth/login', {
      email: owner.email,
      password: 'test-password-123',
    });
    assert.equal(login.status, 201);
    token = login.data.accessToken;
  });
  await t.test('padrón e historial requieren sesión y permiten OWNER', async () => {
    for (const path of ['/api/admin/customers', '/api/admin/customers/history?email=client@example.com']) {
      assert.equal((await request(path)).status, 401);
      assert.equal((await request(path, undefined, token)).status, 200);
    }
  });
  await t.test('panel y cliente coinciden en reservas vencidas', async () => {
    const r = await request('/api/public/reservations', body(s1.id, staff.id, '14:00'));
    await db.reservation.update({ where: { id: r.data.id }, data: { expiresAt: new Date(0) } });
    assert.equal(
      (
        await request(`/api/public/reservations/${r.data.id}/status`, {
          bookingToken: r.data.bookingToken,
        })
      ).data.status,
      'EXPIRED',
    );
    const page = await request('/api/admin/reservations?page=1', undefined, token);
    assert.equal(page.data.items.find((x: any) => x.id === r.data.id).status, 'EXPIRED');
    assert.equal(page.data.total, 3);
  });
  await t.test('pagos tardíos no confirman horarios vencidos', async () => {
    const r = await db.reservation.findFirstOrThrow({ where: { status: 'EXPIRED' } });
    await payments.apply({
      id: '102',
      externalReference: r.id,
      status: 'approved', refundedAmount: 0,
      amount: r.priceSnapshot,
      currency: 'CLP',
      updatedAt: new Date(),
    });
    assert.equal(
      (await db.reservation.findUniqueOrThrow({ where: { id: r.id } })).status,
      'PAYMENT_REVIEW',
    );
  });
  await t.test('bloqueos del profesional se reflejan en disponibilidad', async () => {
    const block = await request(
      '/api/admin/blocks',
      {
        professionalId: staff.id,
        startsAt: `${date}T16:00:00Z`,
        endsAt: `${date}T17:00:00Z`,
        reason: 'Descanso',
      },
      token,
    );
    assert.equal(block.status, 201);
    const slots = await request(
      `/api/public/availability?serviceId=${s1.id}&professionalId=${staff.id}&date=${date}`,
    );
    assert(!slots.data.slots.includes('16:00'));
    assert(!slots.data.slots.includes('16:30'));
    assert.equal(
      (await request('/api/public/reservations', body(s1.id, staff.id, '16:00'))).status,
      409,
    );
  });
  await t.test('importe incorrecto queda auditado sin confirmar', async () => {
    const bad = {
      id: 'bad-amount',
      externalReference: first.id,
      status: 'approved', refundedAmount: 0,
      amount: 1,
      currency: 'CLP',
      updatedAt: new Date(),
    };
    assert.deepEqual(await payments.apply(bad), { review: true });
    assert.deepEqual(await payments.apply(bad), { duplicate: true });
    assert.equal(await db.paymentAttempt.count({ where: { id: 'bad-amount' } }), 1);
    assert.equal(
      await db.auditEvent.count({ where: { reservationId: first.id, action: 'AMOUNT_MISMATCH' } }),
      1,
    );
  });
  const pending = async (time: string) => {
    const b = body(s1.id, staff.id, time);
    const res = await request('/api/public/reservations', b);
    assert.equal(res.status, 201);
    return res.data.id as string;
  };
  await t.test('conciliación sigue con los demás pagos si uno es inconsistente', async () => {
    const id = await pending('18:00');
    const found: Record<string, any> = {
      'mismatch-1': {
        id: 'mismatch-1',
        externalReference: id,
        status: 'rejected',
        amount: 999,
        currency: 'CLP',
        updatedAt: new Date('2026-02-01'),
      },
      'broken-1': null,
      'ok-1': {
        id: 'ok-1',
        externalReference: id,
        status: 'approved', refundedAmount: 0,
        amount: 12000,
        currency: 'CLP',
        updatedAt: new Date('2026-02-02'),
      },
    };
    provider.search = async () => Object.keys(found);
    provider.get = async (paymentId: string) => {
      if (!found[paymentId]) throw new Error('provider timeout');
      return found[paymentId];
    };
    assert.deepEqual(await payments.reconcile(id), { checked: 3, verified: 2, duplicates: 0, failed: 1, ignored: 0, insufficient: 0, searchFailed: false });
    const r = await db.reservation.findUniqueOrThrow({ where: { id } });
    assert.equal(r.status, 'CONFIRMED');
    assert.equal(r.approvedPaymentId, 'ok-1');
  });
  await t.test('pago duplicado queda pendiente sin degradar la reserva confirmada', async () => {
    const r = await db.reservation.findFirstOrThrow({ where: { approvedPaymentId: 'ok-1' } });
    await payments.apply({
      id: 'dup-1',
      externalReference: r.id,
      status: 'approved', refundedAmount: 0,
      amount: 12000,
      currency: 'CLP',
      updatedAt: new Date('2026-02-03'),
    });
    assert.equal(
      (await db.reservation.findUniqueOrThrow({ where: { id: r.id } })).status,
      'CONFIRMED',
    );
    const slots = await request(
      `/api/public/availability?serviceId=${s1.id}&professionalId=${staff.id}&date=${date}`,
    );
    assert(!slots.data.slots.includes('18:00'));
    assert.equal(
      (await request('/api/public/reservations', body(s2.id, staff.id, '18:00'))).status,
      409,
    );
  });
  await t.test('reembolso de una reserva cancelada la mantiene cancelada', async () => {
    const id = await pending('20:00');
    await payments.apply({
      id: 'cancel-1',
      externalReference: id,
      status: 'approved', refundedAmount: 0,
      amount: 12000,
      currency: 'CLP',
      updatedAt: new Date('2026-03-01'),
    });
    assert.equal((await request(`/api/admin/reservations/${id}/cancel`, {}, token)).status, 201);
    await payments.apply({
      id: 'cancel-1',
      externalReference: id,
      status: 'refunded',
      refundedAmount: 12000,
      amount: 12000,
      currency: 'CLP',
      updatedAt: new Date('2026-03-02'),
    });
    assert.equal((await db.reservation.findUniqueOrThrow({ where: { id } })).status, 'CANCELLED');
    assert.equal(
      await db.auditEvent.count({ where: { reservationId: id, action: 'REFUND_RECORDED' } }),
      1,
    );
    const slots = await request(
      `/api/public/availability?serviceId=${s1.id}&professionalId=${staff.id}&date=${date}`,
    );
    assert(slots.data.slots.includes('20:00'));
  });
  await t.test('personal no puede modificar catálogo ni resolver pagos', async () => {
    await db.user.create({
      data: {
        name: 'Personal',
        email: 'staff@example.com',
        role: 'STAFF',
        passwordHash: await bcrypt.hash('test-password-123', 4),
      },
    });
    const login = await request('/api/auth/login', {
      email: 'staff@example.com',
      password: 'test-password-123',
    });
    assert.equal(
      (
        await request(
          '/api/admin/services',
          { name: 'Otro', price: 5000, durationMin: 30 },
          login.data.accessToken,
        )
      ).status,
      403,
    );
    assert.equal(
      (await request('/api/admin/customers', undefined, login.data.accessToken)).status,
      403,
    );
    assert.equal(
      (
        await request(
          '/api/admin/customers/history?email=client@example.com',
          undefined,
          login.data.accessToken,
        )
      ).status,
      403,
    );
    for (const action of ['reconcile', 'review']) {
      const body = action === 'review' ? { status: 'CANCELLED', note: 'Intento' } : {};
      assert.equal((await request(`/api/admin/reservations/${first.id}/${action}`, body, login.data.accessToken)).status, 403);
      assert.equal((await request(`/api/admin/reservations/${first.id}/${action}`, body)).status, 401);
    }
  });
  await t.test('recuperación utiliza token de un solo uso', async () => {
    await request('/api/auth/forgot-password', { email: 'staff@example.com' });
    const user = await db.user.findUniqueOrThrow({ where: { email: 'staff@example.com' } });
    assert(user.resetTokenHash);
    const job = await db.emailJob.findFirstOrThrow({ where: { key: { startsWith: 'reset:' } } });
    const resetToken = job.text.match(/reset=([a-f0-9]{64})/)?.[1];
    assert(resetToken);
    assert.equal(
      (
        await request('/api/auth/reset-password', {
          token: resetToken,
          password: 'a-new-password-123',
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await request('/api/auth/reset-password', {
          token: resetToken,
          password: 'a-new-password-123',
        })
      ).status,
      401,
    );
  });
  await t.test(
    'impide reprogramar o cancelar reservas pasadas, no envía spam al cancelar pendientes y permite mover con servicio desactivado',
    async () => {
      const emailsBefore = await db.emailJob.count();
      const pendingBody = body(s1.id, staff.id, '21:00');
      const createdPending = await request('/api/public/reservations', pendingBody);
      assert.equal(createdPending.status, 201);
      assert.equal(
        (
          await request(`/api/public/reservations/${createdPending.data.id}/cancel`, {
            bookingToken: pendingBody.bookingToken,
          })
        ).status,
        201,
      );
      assert.equal(await db.emailJob.count(), emailsBefore);

      const confirmedBody = body(s1.id, staff.id, '21:30');
      const createdConfirmed = await request('/api/public/reservations', confirmedBody);
      assert.equal(createdConfirmed.status, 201);
      await payments.apply({
        id: 'lifecycle-1',
        externalReference: createdConfirmed.data.id,
        status: 'approved', refundedAmount: 0,
        amount: 12000,
        currency: 'CLP',
        updatedAt: new Date('2026-04-01'),
      });
      await db.reservation.update({
        where: { id: createdConfirmed.data.id },
        data: {
          startsAt: new Date(Date.now() - 3600_000),
          endsAt: new Date(Date.now() - 1800_000),
        },
      });
      assert.equal(
        (
          await request(`/api/public/reservations/${createdConfirmed.data.id}/move`, {
            bookingToken: confirmedBody.bookingToken,
            professionalId: staff.id,
            date,
            time: '22:00',
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await request(`/api/public/reservations/${createdConfirmed.data.id}/cancel`, {
            bookingToken: confirmedBody.bookingToken,
          })
        ).status,
        409,
      );

      // Reprogramar cita futura confirmada funciona incluso si el servicio se desactivó del catálogo público.
      const futureStart = DateTime.fromISO(`${date}T21:30:00Z`).toJSDate();
      await db.reservation.update({
        where: { id: createdConfirmed.data.id },
        data: {
          startsAt: futureStart,
          endsAt: new Date(futureStart.getTime() + 1800_000),
        },
      });
      await db.service.update({ where: { id: s1.id }, data: { active: false } });
      assert.equal(
        (
          await request(`/api/public/reservations/${createdConfirmed.data.id}/move`, {
            bookingToken: confirmedBody.bookingToken,
            professionalId: staff.id,
            date,
            time: '22:00',
          })
        ).status,
        201,
      );
      await db.service.update({ where: { id: s1.id }, data: { active: true } });

      // Al actualizar la galería se eliminan del disco las imágenes locales huérfanas.
      const uploadDir = mkdtempSync(join(tmpdir(), 'salon-uploads-'));
      const previousUploadDir = process.env.UPLOAD_DIR;
      t.after(() => {
        if (previousUploadDir === undefined) delete process.env.UPLOAD_DIR;
        else process.env.UPLOAD_DIR = previousUploadDir;
        rmSync(uploadDir, { recursive: true, force: true });
      });
      process.env.UPLOAD_DIR = uploadDir;
      const oldImg = '11111111-1111-4111-8111-111111111111.webp';
      const keptImg = '22222222-2222-4222-8222-222222222222.webp';
      writeFileSync(join(uploadDir, oldImg), 'old');
      writeFileSync(join(uploadDir, keptImg), 'kept');
      const patchContent = async (gallery: { url: string; caption: string }[]) =>
        fetch(`${url}/api/admin/content`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            address: 'Av. Principal 123',
            about: 'Barbería',
            cancellationPolicy: 'Política',
            privacyPolicy: 'Privacidad',
            faqs: [],
            gallery,
          }),
        });
      assert.equal(
        (
          await patchContent([
            { url: `/api/public/images/${oldImg}`, caption: 'Foto 1' },
            { url: `/api/public/images/${keptImg}`, caption: 'Foto 2' },
          ])
        ).status,
        200,
      );
      assert.equal(
        (await patchContent([{ url: `/api/public/images/${keptImg}`, caption: 'Foto 2' }])).status,
        200,
      );
      assert.equal(existsSync(join(uploadDir, oldImg)), false);
      assert.equal(existsSync(join(uploadDir, keptImg)), true);
    },
  );
  await t.test('cerrar sesión revoca el JWT', async () => {
    await request('/api/auth/logout', {}, token);
    assert.equal((await request('/api/admin/reservations', undefined, token)).status, 401);
  });
});

test('BUG-001: identidad inmutable de la solicitud', { timeout: 90_000 }, async (t) => {
  const { app, db } = await testApp(t);
  const { PaymentsService, PaymentProvider } = await import('../../dist/modules/payments/payments.js');
  const { ReservationsService } = await import('../../dist/modules/reservations/reservations.js');
  const reservations = app.get(ReservationsService);
  await db.salon.update({ where: { id: 1 }, data: { timeZone: 'UTC' } });
  const service = await db.service.create({ data: { name: 'Corte', price: 12000, durationMin: 30 } });
  const otherService = await db.service.create({ data: { name: 'Barba', price: 8000, durationMin: 30 } });
  const professionals = await Promise.all(['A', 'B'].map(name => db.professional.create({ data: {
    name, openingHour: 0, closingHour: 24, workDays: [1, 2, 3, 4, 5, 6, 7],
    services: { connect: [{ id: service.id }, { id: otherService.id }] },
  } })));
  const original = {
    serviceId: service.id, professionalId: professionals[0].id,
    date: DateTime.utc().plus({ days: 2 }).toISODate()!, time: '12:00',
    customerName: 'Cliente', customerEmail: 'client@example.com',
    customerPhone: '+56 9 1234 5678', bookingToken: randomBytes(32).toString('hex'),
  };
  const url = await app.getUrl();
  const post = async (body: unknown, path = '/api/public/reservations') => {
    const res = await fetch(url + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const results = await Promise.all([post(original), post(original)]);
  assert.deepEqual(results.map(r => r.status), [201, 201]);
  const id = results[0].data.id;
  assert.equal(results[1].data.id, id);
  assert.equal(await db.reservation.count(), 1);
  const stored = await db.reservation.findUniqueOrThrow({ where: { id } });
  assert.match(stored.initialRequestHash!, /^[a-f0-9]{64}$/);
  for (const change of [
    { date: DateTime.utc().plus({ days: 3 }).toISODate()! }, { time: '12:30' },
    { serviceId: otherService.id }, { professionalId: professionals[1].id },
    { customerName: 'Otro cliente' }, { customerEmail: 'other@example.com' },
    { customerPhone: '+56999999999' }, { customerPhone: null },
  ]) {
    assert.equal((await post({ ...original, ...change })).status, 409, JSON.stringify(change));
  }
  const equivalent = await post({ ...original, customerName: ' Cliente ',
    customerEmail: ' CLIENT@EXAMPLE.COM ', customerPhone: '+56(9)1234-5678',
    serviceId: service.id.toUpperCase(), professionalId: professionals[0].id.toUpperCase() });
  assert.equal(equivalent.status, 201);
  assert.equal(equivalent.data.id, id);
  const payments = app.get(PaymentsService), provider = app.get(PaymentProvider);
  let checkoutCalls = 0;
  provider.checkout = async () => {
    checkoutCalls++;
    return { preferenceId: `idempotency-preference-${checkoutCalls}`, checkoutUrl: 'https://example.com/checkout' };
  };
  await payments.checkout(id, original.bookingToken);
  assert.equal((await post(original)).data.id, id);
  await payments.checkout(id, original.bookingToken);
  assert.equal(checkoutCalls, 1);
  await payments.apply({ id: 'idempotency-payment', externalReference: id, status: 'approved', refundedAmount: 0,
    amount: 12000, currency: 'CLP', updatedAt: new Date() });
  const move = { professionalId: professionals[1].id,
    date: DateTime.utc().plus({ days: 3 }).toISODate()!, time: '15:00' };
  assert.equal((await post({ ...move, bookingToken: original.bookingToken },
    `/api/public/reservations/${id}/move`)).status, 201);
  const moved = await db.reservation.findUniqueOrThrow({ where: { id } });
  const emails = await db.emailJob.count();
  const retry = await post(original);
  assert.equal(retry.status, 201);
  assert.equal(retry.data.id, id);
  assert.equal(retry.data.status, 'CONFIRMED');
  assert.equal((await post({ ...original, ...move })).status, 409);
  assert.deepEqual(await db.reservation.findUniqueOrThrow({ where: { id } }), moved);
  assert.equal(moved.initialRequestHash, stored.initialRequestHash);
  assert.equal(await db.reservation.count(), 1);
  assert.equal(await db.emailJob.count(), emails);
  assert.equal(await db.paymentAttempt.count(), 1);
  assert.equal(checkoutCalls, 1);

  // Legacy rows retain NULL; neither moved nor unchanged rows prove an original request.
  await db.reservation.update({ where: { id }, data: { initialRequestHash: null } });
  for (const body of [original, { ...original, ...move }]) {
    await assert.rejects(reservations.create(body), { status: 409 });
  }
  assert.equal((await reservations.status(id, original.bookingToken)).status, 'CONFIRMED');
  assert.equal((await reservations.owned(id, original.bookingToken)).initialRequestHash, null);
  const legacyToken = randomBytes(32).toString('hex');
  const legacy = await db.reservation.create({ data: {
    serviceId: service.id, professionalId: professionals[0].id, serviceName: service.name,
    customerName: original.customerName, customerEmail: original.customerEmail,
    startsAt: stored.startsAt, endsAt: stored.endsAt, expiresAt: stored.expiresAt,
    priceSnapshot: service.price, customerPhone: stored.customerPhone,
    bookingTokenHash: createHash('sha256').update(legacyToken).digest('hex'),
  } });
  assert.equal(legacy.initialRequestHash, null);
  await assert.rejects(reservations.create({ ...original, bookingToken: legacyToken }), { status: 409 });
  assert.equal((await reservations.status(legacy.id, legacyToken)).id, legacy.id);
  // The HTTP checkout route validates the public return origin before calling the stub provider.
  process.env.PUBLIC_WEB_URL = 'https://booking.example.com';
  // Exercise the same frontend continuation used by reserve(), against the real HTTP API.
  const paths: string[] = [];
  const frontendRequest = async <T>(path: string, init?: RequestInit): Promise<T> => {
    paths.push(path);
    const response = await fetch(url + path, {
      ...init, headers: { 'Content-Type': 'application/json', Origin: 'https://booking.example.com' },
    });
    const data = await response.json();
    if (!response.ok) throw new ApiError(data.message, response.status);
    return data as T;
  };
  const legacySaved = { id: legacy.id, bookingToken: legacyToken, payload: {
    ...original, bookingToken: legacyToken,
  } };
  const beforeRetryCount = await db.reservation.count();
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await continueBookingCheckout(legacySaved, () => {}, frontendRequest), 'https://example.com/checkout');
  }
  assert.equal(checkoutCalls, 2); // One preference for the modern booking, one for legacy.
  assert.equal(await db.reservation.count(), beforeRetryCount);
  assert.equal((await db.reservation.findUniqueOrThrow({ where: { id: legacy.id } })).initialRequestHash, null);
  assert.deepEqual(paths, Array(2).fill([
    `/api/public/reservations/${legacy.id}/status`, `/api/public/reservations/${legacy.id}/checkout`,
  ]).flat());
  await reservations.cancel(legacy.id, 'customer');
  assert.equal((await reservations.status(legacy.id, legacyToken)).status, 'CANCELLED');
  assert.equal(await continueBookingCheckout(legacySaved, () => {}, frontendRequest), '/resultado');
  await assert.rejects(continueBookingCheckout({ ...legacySaved, bookingToken: 'f'.repeat(64) }, () => {}, frontendRequest), { status: 404 });
  assert.equal(checkoutCalls, 2);
  assert.equal(await db.reservation.count(), beforeRetryCount);
  const noPhone = { ...original, time: '18:00', customerPhone: undefined,
    bookingToken: randomBytes(32).toString('hex') };
  const absent = await reservations.create(noPhone);
  assert.equal((await reservations.create({ ...noPhone, customerPhone: null } as any)).id, absent.id);
});
