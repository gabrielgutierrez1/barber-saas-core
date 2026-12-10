const labels: Record<string, string> = {
  UNVERIFIED: 'Situación financiera pendiente de verificar',
  APPLIED: 'Pago aplicado a la reserva',
  REFUND_REQUIRED: 'Devolución pendiente',
  PARTIAL_REFUND: 'Devolución parcial: saldo pendiente',
  REFUNDED: 'Devolución completa verificada',
  CHARGEBACK: 'Contracargo: requiere atención',
};
export function financialLabel(payment: { financialStatus?: string }) {
  return labels[payment.financialStatus || 'UNVERIFIED'] || labels.UNVERIFIED;
}
