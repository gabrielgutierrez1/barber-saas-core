export type ReconciliationResult = {
  checked: number;
  verified: number;
  duplicates: number;
  failed: number;
  ignored: number;
  insufficient: number;
  searchFailed: boolean;
};

export function reconciliationMessage(result: ReconciliationResult) {
  const incomplete =
    result.failed > 0 || result.ignored > 0 || result.insufficient > 0 || result.searchFailed;
  const heading = incomplete
    ? 'Conciliación incompleta: requiere atención.'
    : result.checked === 0
      ? 'No se encontraron pagos para consultar.'
      : 'Consulta de pagos completada.';
  return (
    `${heading} Pagos consultados: ${result.checked}. Verificaciones satisfactorias: ${result.verified}. ` +
    `Duplicados válidos sin cambios: ${result.duplicates}. Consultas fallidas: ${result.failed}. ` +
    `Información insuficiente: ${result.insufficient}. Eventos ignorados: ${result.ignored}. ` +
    `Búsqueda: ${result.searchFailed ? 'fallida; pueden faltar pagos por descubrir' : 'correcta'}. ` +
    'Este resultado no implica que todos los pagos estén devueltos; revisa su estado financiero.'
  );
}
