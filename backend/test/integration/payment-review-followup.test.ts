import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Payment } from 'mercadopago';
import { restoreEnvironment } from '../helpers/environment';
import { testApp } from '../helpers/test-app';

test('PAY-002 follow-up: dashboard, reconciliation and defensive evidence', async (t) => {
  const { app, db } = await testApp(t);
  const { PaymentsService, PaymentProvider } = await import(
    '../../dist/modules/payments/payments.js'
  );
  const { ExperienceController } = await import('../../dist/modules/experience/experience.js');
  const { ReservationsService } = await import('../../dist/modules/reservations/reservations.js');
  const payments = app.get(PaymentsService),
    provider = app.get(PaymentProvider);
  const dashboard = app.get(ExperienceController),
    reservations = app.get(ReservationsService);
  const service = await db.service.create({
    data: { name: 'Corte', price: 12000, durationMin: 30 },
  });
  const professional = await db.professional.create({ data: { name: 'Profesional' } });
  let slot = 0;
  const create = () =>
    db.reservation.create({
      data: {
        serviceId: service.id,
        professionalId: professional.id,
        serviceName: service.name,
        customerName: 'Cliente',
        customerEmail: 'customer@example.test',
        startsAt: new Date(Date.now() + 86400000 + ++slot * 3600000),
        endsAt: new Date(Date.now() + 86400000 + slot * 3600000 + 1800000),
        expiresAt: new Date(Date.now() + 600000),
        bookingTokenHash: randomUUID(),
        priceSnapshot: 12000,
      },
    });
  const evidence = (id: string, reference: string) => ({
    id,
    externalReference: reference,
    status: 'approved',
    amount: 12000,
    currency: 'CLP',
    refundedAmount: 0,
    updatedAt: new Date('2026-01-01'),
  });

  await t.test(
    'confirmed duplicates, cancelled refunds, partials, chargebacks and history stay visible',
    async () => {
      const r = await create();
      await payments.apply(evidence('dash-primary', r.id));
      await payments.apply(evidence('dash-duplicate', r.id));
      let result = await dashboard.dashboard();
      assert.equal(result.agendaReview, 0);
      assert.equal(result.financialReview, 1);
      assert.equal(
        (await db.reservation.findUniqueOrThrow({ where: { id: r.id } })).status,
        'CONFIRMED',
      );
      const cancelled = await create();
      await payments.apply(evidence('dash-cancelled', cancelled.id));
      await reservations.cancel(cancelled.id, 'owner');
      result = await dashboard.dashboard();
      assert.equal(result.agendaReview, 0);
      assert.equal(result.financialReview, 2);
      await payments.apply({
        ...evidence('dash-duplicate', r.id),
        refundedAmount: 2000,
        updatedAt: new Date('2026-01-02'),
      });
      assert.equal((await dashboard.dashboard()).financialReview, 2);
      await payments.apply({
        ...evidence('dash-duplicate', r.id),
        status: 'refunded',
        refundedAmount: 12000,
        updatedAt: new Date('2026-01-03'),
      });
      assert.equal((await dashboard.dashboard()).financialReview, 1);
      await payments.apply({ ...evidence('dash-chargeback', r.id), status: 'charged_back' });
      await db.paymentAttempt.create({
        data: {
          id: 'dash-historical',
          reservationId: cancelled.id,
          status: 'refunded',
          amount: 12000,
          currency: 'CLP',
          reviewRequired: true,
          providerUpdatedAt: new Date('2025-01-01'),
        },
      });
      assert.equal((await dashboard.dashboard()).financialReview, 3);
      await payments.apply({
        ...evidence('dash-cancelled', cancelled.id),
        status: 'refunded',
        refundedAmount: 12000,
        updatedAt: new Date('2026-01-02'),
      });
      result = await dashboard.dashboard();
      assert.equal(result.financialReview, 2);
      assert.equal(result.agendaReview, 0);
      // Defensive exclusion even if an old review flag remains on verified refunded money.
      await db.paymentAttempt.update({
        where: { id: 'dash-duplicate' },
        data: { reviewRequired: true },
      });
      assert.equal((await dashboard.dashboard()).financialReview, 2);
    },
  );

  await t.test(
    'partial reconciliation separates valid duplicates, stale events, insufficient evidence and failures',
    async (t) => {
      const r = await create();
      const primary = evidence('rec-primary', r.id);
      await payments.apply(primary);
      await payments.apply({ ...evidence('rec-old', r.id), updatedAt: new Date('2026-01-02') });
      t.mock.method(provider, 'search', async () => [
        'rec-primary',
        'rec-old',
        'rec-new',
        'rec-incomplete',
        'rec-fail',
      ]);
      t.mock.method(provider, 'get', async (id: string) => {
        if (id === 'rec-fail') throw new Error('private-provider-details');
        if (id === 'rec-incomplete') return { ...evidence(id, r.id), status: '' };
        return evidence(id, r.id);
      });
      const logs = t.mock.method(console, 'error', () => {});
      assert.deepEqual(await payments.reconcile(r.id), {
        checked: 5,
        verified: 1,
        duplicates: 1,
        failed: 1,
        ignored: 1,
        insufficient: 1,
        searchFailed: false,
      });
      assert.ok(
        logs.mock.calls.every(
          (call) => !String(call.arguments[0]).includes('private-provider-details'),
        ),
      );
      assert.equal(await db.paymentAttempt.count({ where: { id: 'rec-incomplete' } }), 0);
    },
  );

  await t.test(
    'failed search still verifies known attempts and reports the discovery failure',
    async (t) => {
      const r = await create();
      const p = evidence('known-refund', r.id);
      await payments.apply(p);
      await reservations.cancel(r.id, 'owner');
      t.mock.method(provider, 'search', async () => {
        throw new Error('search-timeout');
      });
      t.mock.method(provider, 'get', async () => ({
        ...p,
        status: 'refunded',
        refundedAmount: 12000,
        updatedAt: new Date('2026-01-02'),
      }));
      assert.deepEqual(await payments.reconcile(r.id), {
        checked: 1,
        verified: 1,
        duplicates: 0,
        failed: 0,
        ignored: 0,
        insufficient: 0,
        searchFailed: true,
      });
      assert.equal(
        (await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } })).financialStatus,
        'REFUNDED',
      );
      const empty = await create();
      assert.deepEqual(await payments.reconcile(empty.id), {
        checked: 0,
        verified: 0,
        duplicates: 0,
        failed: 0,
        ignored: 0,
        insufficient: 0,
        searchFailed: true,
      });
    },
  );

  await t.test(
    'incomplete or contradictory responses never degrade an applied primary',
    async (t) => {
      const r = await create();
      const p = evidence('safe-primary', r.id);
      await payments.apply(p);
      const before = await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } });
      const reservationBefore = await db.reservation.findUniqueOrThrow({ where: { id: r.id } });
      const audits = await db.auditEvent.count({ where: { reservationId: r.id } });
      t.mock.method(provider, 'search', async () => []);
      const get = t.mock.method(provider, 'get', async () => p);
      for (const change of [
        { status: undefined },
        { status: '' },
        { status: 'unknown' },
        { status: 'pending' },
        { amount: undefined },
        { currency: '' },
        { updatedAt: new Date('invalid') },
        { refundedAmount: undefined },
        { refundedAmount: -1 },
        { refundedAmount: 12000 },
        { status: 'refunded', refundedAmount: 100 },
      ]) {
        get.mock.mockImplementationOnce(
          async () => ({ ...p, updatedAt: new Date('2026-02-01'), ...change }) as any,
        );
        const result = await payments.reconcile(r.id);
        assert.equal(result.insufficient, 1, JSON.stringify(change));
        assert.equal(result.verified, 0);
        assert.equal(result.duplicates, 0);
        assert.deepEqual(
          await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } }),
          before,
        );
        assert.deepEqual(
          await db.reservation.findUniqueOrThrow({ where: { id: r.id } }),
          reservationBefore,
        );
      }
      assert.equal(await db.auditEvent.count({ where: { reservationId: r.id } }), audits);
    },
  );
  await t.test(
    'same-version enrichment rejects a contradictory status without side effects',
    async () => {
      const r = await create();
      const p = {
        ...evidence('same-version', r.id),
        status: 'refunded',
        refundedAmount: undefined,
      };
      assert.deepEqual(await payments.apply(p), { insufficient: true });
      const snapshot = async () => ({
        payment: await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } }),
        reservation: await db.reservation.findUniqueOrThrow({ where: { id: r.id } }),
        audit: await db.auditEvent.findMany({
          where: { reservationId: r.id },
          orderBy: { id: 'asc' },
        }),
        emails: await db.emailJob.findMany({ orderBy: { id: 'asc' } }),
      });
      const before = await snapshot();
      assert.deepEqual(await payments.apply({ ...p, status: 'approved', refundedAmount: 0 }), {
        insufficient: true,
      });
      assert.deepEqual(await snapshot(), before);
      // The same version can still complete the original refund observation.
      await payments.apply({ ...p, refundedAmount: 12000 });
      assert.equal(
        (await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } })).financialStatus,
        'REFUNDED',
      );
    },
  );

  await t.test(
    'malformed SDK searches report failure and still query known payments',
    async (t) => {
      restoreEnvironment(t, ['ACCESS_TOKEN']);
      process.env.ACCESS_TOKEN = 'mock-only-never-sent';
      const r = await create();
      const p = evidence('123456', r.id);
      await payments.apply(p);
      const before = await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } });
      const search = t.mock.method(Payment.prototype, 'search', async () => ({}) as any);
      const get = t.mock.method(provider, 'get', async () => p);
      for (const response of [{}, { results: null }, { results: [{ id: null }] }]) {
        search.mock.mockImplementationOnce(async () => response as any);
        assert.deepEqual(await payments.reconcile(r.id), {
          checked: 1,
          verified: 0,
          duplicates: 1,
          failed: 0,
          ignored: 0,
          insufficient: 0,
          searchFailed: true,
        });
        assert.deepEqual(
          await db.paymentAttempt.findUniqueOrThrow({ where: { id: p.id } }),
          before,
        );
      }
      assert.equal(get.mock.callCount(), 3);
      assert.ok(get.mock.calls.every((call) => call.arguments[0] === p.id));
    },
  );
});
