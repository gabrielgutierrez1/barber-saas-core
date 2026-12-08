import test from 'node:test';
import assert from 'node:assert/strict';
import { continueBookingCheckout } from '../src/lib/booking-checkout.ts';
import { ApiError } from '../src/lib/types.ts';

const id = '10000000-0000-4000-8000-000000000001';
const bookingToken = 'a'.repeat(64);
const payload = { date: '2026-12-12', time: '12:00', bookingToken };
const checkoutUrl = 'https://example.com/pay';

test('legacy lastBooking with ID resumes through status and checkout, never creation', async () => {
  let saved = { id, bookingToken, payload, status: 'EXPIRED' };
  const calls = [];
  const request = async (path, init) => {
    calls.push(path);
    assert.deepEqual(JSON.parse(init.body), { bookingToken });
    if (path.endsWith('/status')) return { id, status: 'PENDING_PAYMENT' };
    assert.equal(path, `/api/public/reservations/${id}/checkout`);
    return { checkoutUrl };
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await continueBookingCheckout(saved, value => { saved = value; }, request), checkoutUrl);
  }
  assert.deepEqual(calls, Array(2).fill([
    `/api/public/reservations/${id}/status`, `/api/public/reservations/${id}/checkout`,
  ]).flat());
  assert.equal(saved.status, 'PENDING_PAYMENT');
});

for (const status of ['EXPIRED', 'CANCELLED', 'CONFIRMED', 'PAYMENT_REVIEW']) {
  test(`${status} goes to result without checkout or creation, including saved ID without payload`, async () => {
    let saved = { id, bookingToken };
    const destination = await continueBookingCheckout(saved, value => { saved = value; }, async path => {
      assert.equal(path, `/api/public/reservations/${id}/status`);
      return { id, status };
    });
    assert.equal(destination, '/resultado');
    assert.equal(saved.status, status);
    assert.equal(saved.bookingToken, bookingToken);
  });
}

test('new booking persists ID before checkout failure and retries using that ID', async () => {
  let saved = { bookingToken, payload };
  let creations = 0;
  let checkouts = 0;
  const request = async (path, init) => {
    if (path === '/api/public/reservations') {
      creations++;
      assert.deepEqual(JSON.parse(init.body), payload);
      return { id, status: 'PENDING_PAYMENT' };
    }
    assert.equal(saved.id, id);
    if (path.endsWith('/status')) return { id, status: 'PENDING_PAYMENT' };
    checkouts++;
    if (checkouts === 1) throw new ApiError('Provider unavailable', 502);
    return { checkoutUrl };
  };
  const persist = value => { saved = value; };
  await assert.rejects(continueBookingCheckout(saved, persist, request), { status: 502 });
  assert.equal(await continueBookingCheckout(saved, persist, request), checkoutUrl);
  assert.equal(creations, 1);
});

test('invalid credentials and transient errors never recreate or discard the saved booking', async () => {
  for (const status of [400, 401, 404, 500]) {
    const saved = { id, bookingToken, payload };
    await assert.rejects(continueBookingCheckout(saved, () => assert.fail('must preserve storage'), async path => {
      assert.equal(path, `/api/public/reservations/${id}/status`);
      throw new ApiError('Cannot read booking', status);
    }), { status });
  }
  for (const saved of [{ id: 'invalid', bookingToken, payload }, { id, bookingToken: 'invalid', payload }]) {
    await assert.rejects(continueBookingCheckout(saved, () => assert.fail(), async () => assert.fail('invalid credentials')));
  }
});

for (const status of ['EXPIRED', 'CONFIRMED', 'PENDING_PAYMENT']) {
  test(`checkout conflict rechecks status (${status}) without repeating checkout`, async () => {
    let reads = 0, checkouts = 0;
    const request = async path => {
      if (path.endsWith('/status')) return { id, status: ++reads === 1 ? 'PENDING_PAYMENT' : status };
      assert.equal(path, `/api/public/reservations/${id}/checkout`);
      checkouts++;
      throw new ApiError('Conflict', 409);
    };
    const result = continueBookingCheckout({ id, bookingToken }, () => {}, request);
    if (status === 'PENDING_PAYMENT') await assert.rejects(result, { status: 409 });
    else assert.equal(await result, '/resultado');
    assert.equal(checkouts, 1);
    assert.equal(reads, 2);
  });
}
