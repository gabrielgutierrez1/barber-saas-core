import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reconciliationMessage } from '../src/lib/payment-reconciliation.ts';

const result = {
  checked: 5,
  verified: 1,
  duplicates: 1,
  failed: 1,
  ignored: 1,
  insufficient: 1,
  searchFailed: false,
};
test('partial reconciliation presents every count without implying complete success or a refund', () => {
  const message = reconciliationMessage(result);
  for (const part of [
    'Conciliación incompleta',
    'Pagos consultados: 5',
    'Verificaciones satisfactorias: 1',
    'Duplicados válidos sin cambios: 1',
    'Consultas fallidas: 1',
    'Información insuficiente: 1',
    'Eventos ignorados: 1',
  ])
    assert.ok(message.includes(part), part);
  assert.doesNotMatch(message, /Cambios guardados|Consulta de pagos completada/);
  assert.match(message, /no implica que todos los pagos estén devueltos/);
});
test('failed discovery remains incomplete even when known payments were verified', () => {
  const message = reconciliationMessage({
    ...result,
    checked: 1,
    duplicates: 0,
    failed: 0,
    ignored: 0,
    insufficient: 0,
    searchFailed: true,
  });
  assert.match(message, /Conciliación incompleta/);
  assert.match(message, /Búsqueda: fallida; pueden faltar pagos/);
});
test('valid duplicates, empty search and entirely failed queries have distinct messages', () => {
  const complete = {
    checked: 1,
    verified: 0,
    duplicates: 1,
    failed: 0,
    ignored: 0,
    insufficient: 0,
    searchFailed: false,
  };
  assert.match(reconciliationMessage(complete), /Consulta de pagos completada/);
  assert.match(
    reconciliationMessage({ ...complete, checked: 0, duplicates: 0 }),
    /No se encontraron pagos/,
  );
  assert.match(
    reconciliationMessage({ ...complete, duplicates: 0, failed: 1 }),
    /Conciliación incompleta/,
  );
  assert.match(
    reconciliationMessage({ ...complete, duplicates: 0, insufficient: 1 }),
    /Conciliación incompleta/,
  );
  assert.match(
    reconciliationMessage({ ...complete, duplicates: 0, ignored: 1 }),
    /Conciliación incompleta/,
  );
});
test('both admin verification actions use result handling and dashboard separates agenda and finances', () => {
  const page = readFileSync(new URL('../src/app/admin/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /setNotice\(reconciliationMessage\(result\)\)/);
  assert.match(page, /reconcilePayments\(r.id\)/);
  assert.match(page, /reconcilePayments\(p.reservation.id\)/);
  assert.doesNotMatch(page, /save\(`[^`]*\/reconcile/);
  assert.match(page, /dashboard.agendaReview/);
  assert.match(page, /dashboard.financialReview/);
  assert.match(page, /REVISIONES DE AGENDA/);
  assert.match(page, /INCIDENTES FINANCIEROS PENDIENTES/);
});
