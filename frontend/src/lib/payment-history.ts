export interface PaymentHistory {
  reservationId: string;
  payments: any[];
  audit: any[];
}

// A late refresh must never replace another reservation's history or reopen a closed panel.
export function refreshPaymentHistory(
  current: PaymentHistory | null,
  refreshed: PaymentHistory,
): PaymentHistory | null {
  return current?.reservationId === refreshed.reservationId ? refreshed : current;
}
