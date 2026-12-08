import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { trustProxyHops } from '../src/common/trust-proxy';

test('trust proxy: default cerrado y configuración estricta', () => {
  assert.equal(trustProxyHops(undefined), 0);
  for (let n = 0; n <= 10; n++) assert.equal(trustProxyHops(String(n)), n);
  for (const value of ['', ' ', ' 1', '1 ', '1\n', '01', '-1', '+1', '1.5', '1e1', '0x1', 'true', 'false', 'NaN', 'Infinity', '11', '99999999999999999'])
    assert.throws(() => trustProxyHops(value), /TRUST_PROXY_HOPS/);
});

test('trust proxy: ignora XFF directo y limita la confianza a los saltos configurados', async t => {
  const app = express();
  app.get('/', (req, res) => res.json({ ip: req.ip }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address() as { port: number };
  const request = async () => (await fetch(`http://127.0.0.1:${address.port}`, {
    headers: { 'X-Forwarded-For': '198.51.100.66, 203.0.113.5' },
  })).json();
  app.set('trust proxy', trustProxyHops(undefined));
  assert.equal((await request()).ip, '127.0.0.1');
  app.set('trust proxy', trustProxyHops('1'));
  assert.equal((await request()).ip, '203.0.113.5');
});
