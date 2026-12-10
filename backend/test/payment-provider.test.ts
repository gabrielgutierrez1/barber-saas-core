import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Payment } from 'mercadopago';
import { PaymentProvider, PaymentsService } from '../dist/modules/payments/payments.js';
import { restoreEnvironment } from './helpers/environment';

test('provider rejects missing mandatory fields instead of inventing pending status or a date', async (t) => {
  restoreEnvironment(t, ['ACCESS_TOKEN']);
  process.env.ACCESS_TOKEN = 'mock-only-never-sent';
  const valid = {
    id: 123,
    external_reference: '11111111-1111-4111-8111-111111111111',
    status: 'approved',
    transaction_amount: 12000,
    transaction_amount_refunded: 0,
    currency_id: 'CLP',
    date_last_updated: '2026-01-02T00:00:00Z',
  };
  const get = t.mock.method(Payment.prototype, 'get', async () => valid as any);
  const provider = new PaymentProvider();
  assert.equal((await provider.get('123')).status, 'approved');
  for (const change of [
    { status: undefined },
    { status: null },
    { status: '' },
    { status: 'unrecognized' },
    { transaction_amount: undefined },
    { transaction_amount: '12000' },
    { currency_id: undefined },
    { external_reference: undefined },
    { date_last_updated: undefined, date_created: '2026-01-01T00:00:00Z' },
    { date_last_updated: 'invalid' },
    { id: undefined },
  ]) {
    get.mock.mockImplementationOnce(async () => ({ ...valid, ...change }) as any);
    await assert.rejects(provider.get('123'), /insuficiente|contradictoria/);
  }
  get.mock.mockImplementationOnce(async () => ({ ...valid, id: 456 }) as any);
  await assert.rejects(provider.get('123'), /Identidad/);
  t.mock.method(provider, 'search', async () => []);
  const service = new PaymentsService(
    {
      reservation: { findUnique: async () => ({ id: valid.external_reference }) },
      paymentAttempt: { findMany: async () => [{ id: '123' }] },
    } as any,
    {} as any,
    provider,
  );
  get.mock.mockImplementationOnce(async () => ({ ...valid, status: undefined }) as any);
  assert.deepEqual(await service.reconcile(valid.external_reference), {
    checked: 1,
    verified: 0,
    duplicates: 0,
    failed: 0,
    ignored: 0,
    insufficient: 1,
    searchFailed: false,
  });
});

test('search requires an array and valid payment identities, preserving a legitimate empty result', async (t) => {
  restoreEnvironment(t, ['ACCESS_TOKEN']);
  process.env.ACCESS_TOKEN = 'mock-only-never-sent';
  const search = t.mock.method(Payment.prototype, 'search', async () => ({ results: [] }) as any);
  const provider = new PaymentProvider();
  assert.deepEqual(await provider.search('reservation'), []);
  search.mock.mockImplementationOnce(
    async () => ({ results: [{ id: 123 }, { id: '456' }] }) as any,
  );
  assert.deepEqual(await provider.search('reservation'), ['123', '456']);
  for (const response of [
    undefined,
    null,
    {},
    { results: null },
    { results: {} },
    ...[undefined, null, '', 'abc', '0', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, {}, true].map(
      (id) => ({ results: [{ id: 123 }, { id }] }),
    ),
    { results: [null] },
  ]) {
    search.mock.mockImplementationOnce(async () => response as any);
    await assert.rejects(provider.search('reservation'), /búsqueda de pagos inv/);
  }
});
