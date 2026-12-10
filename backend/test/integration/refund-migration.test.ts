import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { testApp } from '../helpers/test-app';

test('PAY-002 migrates historical administrative closures without losing records', async (t) => {
  const { db } = await testApp(t);
  const service = await db.service.create({
    data: { name: 'Historical', price: 12000, durationMin: 30 },
  });
  const professional = await db.professional.create({ data: { name: 'Historical' } });
  const reservation = await db.reservation.create({
    data: {
      serviceId: service.id,
      professionalId: professional.id,
      serviceName: service.name,
      customerName: 'Historical customer',
      customerEmail: 'historical@example.test',
      startsAt: new Date('2025-01-01'),
      endsAt: new Date('2025-01-02'),
      expiresAt: new Date('2025-01-01'),
      priceSnapshot: 12000,
      bookingTokenHash: randomUUID(),
      status: 'CANCELLED',
      approvedPaymentId: 'old-approved',
    },
  });
  for (const status of ['approved', 'refunded', 'charged_back', 'rejected'])
    await db.paymentAttempt.create({
      data: {
        id: `old-${status}`,
        reservationId: reservation.id,
        status,
        amount: 12000,
        currency: 'CLP',
        reviewRequired: false,
        providerUpdatedAt: new Date('2025-01-01'),
      },
    });
  // Reconstruct the pre-migration table inside this test's disposable schema.
  await db.$executeRawUnsafe(
    'ALTER TABLE "PaymentAttempt" DROP COLUMN "financialStatus", DROP COLUMN "refundedAmount", DROP COLUMN "verifiedAt"',
  );
  await db.$executeRawUnsafe('DROP TYPE "FinancialStatus"');
  const sql = readFileSync(
    'backend/prisma/migrations/20261210000000_refund_verification/migration.sql',
    'utf8',
  );
  for (const statement of sql.split(';').filter((s) => s.trim()))
    await db.$executeRawUnsafe(statement);
  assert.deepEqual(
    await db.reservation.findUniqueOrThrow({ where: { id: reservation.id } }),
    reservation,
  );
  const rows = await db.paymentAttempt.findMany({ where: { reservationId: reservation.id } });
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.financialStatus, 'UNVERIFIED');
    assert.equal(row.verifiedAt, null);
    assert.equal(row.refundedAmount, null);
    assert.equal(row.reviewRequired, row.status !== 'rejected');
    assert.equal(Number(row.amount), 12000);
    assert.equal(row.currency, 'CLP');
    assert.equal(row.providerUpdatedAt.toISOString(), '2025-01-01T00:00:00.000Z');
  }
});
