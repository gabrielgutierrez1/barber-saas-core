import 'reflect-metadata';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PaymentsService } from '../dist/modules/payments/payments.js';

function fixture(t: TestContext) {
  const previous = {
    ACCESS_TOKEN: process.env.ACCESS_TOKEN,
    BACKGROUND_JOBS: process.env.BACKGROUND_JOBS,
  };
  process.env.ACCESS_TOKEN = 'test-only-token';
  delete process.env.BACKGROUND_JOBS;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const logs: string[] = [];
  t.mock.method(console, 'error', (line: string) => {
    if (line.startsWith('{')) logs.push(line);
  });
  const rows = [{ id: 'reservation-a' }, { id: 'reservation-b' }];
  const db = {
    paymentAttempt: { findMany: t.mock.fn(async () => []) },
    reservation: {
      findMany: t.mock.fn(async () => rows),
      findUnique: t.mock.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })),
      update: t.mock.fn(async () => ({})),
    },
  };
  const provider = {
    search: t.mock.fn(async (id: string) => [id]),
    get: t.mock.fn(async (id: string) => ({ id, externalReference: id, status: 'approved' })),
  };
  const service = new PaymentsService(db as any, {} as any, provider as any);
  const apply = t.mock.method(service, 'apply', async () => ({ received: true }));
  const worker = service as unknown as { tick(): Promise<void>; running: boolean };
  t.after(() => service.onModuleDestroy());
  return { service, worker, db, provider, apply, logs };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('PAY-001: scheduled database failure is handled, redacted and recovers next minute', async (t) => {
  const { service, worker, db, apply, logs } = fixture(t);
  db.reservation.findMany.mock.mockImplementationOnce(async () => {
    throw new Error('ACCESS_TOKEN=test-only-token MP_WEBHOOK_SECRET=secret sensitive response');
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  service.onModuleInit();
  t.mock.timers.tick(60_000);
  await flush(); // node:test also fails on any unhandled rejection from the interval.
  assert.equal(worker.running, false);
  assert.deepEqual(
    logs.map((line) => JSON.parse(line)),
    [{ event: 'reconciliation_worker_failed', stage: 'scan' }],
  );
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(db.reservation.findMany.mock.callCount(), 2);
  assert.equal(apply.mock.callCount(), 2);
  assert.equal(worker.running, false);
});

for (const stage of ['read', 'search', 'get', 'apply', 'update'] as const) {
  test(`PAY-001: ${stage} failure preserves other reservations and permits retry`, async (t) => {
    const { worker, db, provider, apply, logs } = fixture(t);
    const failing = {
      read: db.reservation.findUnique,
      search: provider.search,
      get: provider.get,
      apply,
      update: db.reservation.update,
    }[stage];
    failing.mock.mockImplementationOnce(async () => {
      throw new Error('sensitive-provider-response');
    });
    await worker.tick();
    assert.equal(worker.running, false);
    assert.equal(db.reservation.update.mock.callCount(), 2);
    assert.equal(provider.search.mock.calls.at(-1)?.arguments[0], 'reservation-b');
    assert.ok(logs.length > 0);
    assert.ok(logs.every((line) => !line.includes('sensitive-provider-response')));
    if (['read', 'search', 'get'].includes(stage)) assert.equal(apply.mock.callCount(), 1);
    await worker.tick();
    assert.equal(worker.running, false);
    assert.equal(db.reservation.findMany.mock.callCount(), 2);
  });
}

test('PAY-001: slow cycle excludes concurrent scans and releases running', async (t) => {
  const { worker, db } = fixture(t);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  db.reservation.findMany.mock.mockImplementationOnce(async () => {
    await pending;
    return [];
  });
  const first = worker.tick();
  await worker.tick();
  assert.equal(db.reservation.findMany.mock.callCount(), 1);
  release();
  await first;
  await worker.tick();
  assert.equal(db.reservation.findMany.mock.callCount(), 2);
});

test('PAY-001: BACKGROUND_JOBS=false never schedules a timer', (t) => {
  const { service } = fixture(t);
  process.env.BACKGROUND_JOBS = 'false';
  const interval = t.mock.method(globalThis, 'setInterval');
  service.onModuleInit();
  assert.equal(interval.mock.callCount(), 0);
});

test('PAY-001: module destruction stops future cycles', async (t) => {
  const { service, db } = fixture(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  service.onModuleInit();
  t.mock.timers.tick(60_000);
  await flush();
  service.onModuleDestroy();
  service.onModuleDestroy();
  t.mock.timers.tick(180_000);
  await flush();
  assert.equal(db.reservation.findMany.mock.callCount(), 1);
});

test('PAY-001: missing provider configuration skips database access', async (t) => {
  const { worker, db } = fixture(t);
  delete process.env.ACCESS_TOKEN;
  await worker.tick();
  assert.equal(db.reservation.findMany.mock.callCount(), 0);
});
