import test from 'node:test';
import assert from 'node:assert/strict';
import { financialLabel } from '../src/lib/payment-finance.ts';
import { readFileSync } from 'node:fs';
test('only verified refunds display completion; chargebacks stay distinct', () => {
  assert.match(financialLabel({ financialStatus: 'REFUNDED' }), /completa verificada/);
  for (const financialStatus of [
    'UNVERIFIED',
    'REFUND_REQUIRED',
    'PARTIAL_REFUND',
    'CHARGEBACK',
    undefined,
  ])
    assert.doesNotMatch(financialLabel({ financialStatus }), /completa verificada/);
  assert.match(financialLabel({ financialStatus: 'PARTIAL_REFUND' }), /saldo pendiente/);
  assert.match(financialLabel({ financialStatus: 'CHARGEBACK' }), /Contracargo/);
  const page = readFileSync(new URL('../src/app/admin/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /financialLabel\(p\)/);
  assert.match(page, /Verificar en Mercado Pago/);
  assert.match(page, /Esta decisión no verifica devoluciones/);
});
