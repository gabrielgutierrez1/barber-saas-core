import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { refreshPaymentHistory } from '../src/lib/payment-history.ts';

test('financial history refresh keeps the selected reservation and respects late responses', () => {
  const a = { reservationId: 'reservation-a', payments: ['payment-a'], audit: ['audit-a'] };
  const b = { reservationId: 'reservation-b', payments: ['payment-b'], audit: ['audit-b'] };
  const updated = { ...a, payments: ['updated-a'], audit: ['updated-audit-a'] };
  assert.strictEqual(refreshPaymentHistory(a, b), a);
  assert.strictEqual(refreshPaymentHistory(a, updated), updated);
  assert.strictEqual(refreshPaymentHistory(b, updated), b);
  assert.equal(refreshPaymentHistory(null, updated), null);
});

test('admin history stores and displays the reservation identity and guards asynchronous refreshes', () => {
  const page = readFileSync(new URL('../src/app/admin/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /setDetails\(\{ reservationId: r.id, payments, audit \}\)/);
  assert.match(page, /details\?\.reservationId === reservationId/);
  assert.match(
    page,
    /setDetails\(\(current\) => refreshPaymentHistory\(current, \{ reservationId, payments, audit \}\)\)/,
  );
  assert.match(page, /Reserva consultada: \{details.reservationId\}/);
});
