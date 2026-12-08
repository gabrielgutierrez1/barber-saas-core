import { readBooking } from './booking-return';
import { apiFetch, ApiError } from './types';

type SavedBooking = {
  id?: string;
  bookingToken: string;
  payload?: Record<string, unknown>;
  status?: string;
  expiresAt?: string;
};
type BookingState = { id: string; status: string; expiresAt?: string };

// Persist the ID before checkout so a failed payment request can never recreate the booking.
export async function continueBookingCheckout(
  saved: SavedBooking,
  persist: (booking: SavedBooking) => void,
  request: typeof apiFetch = apiFetch,
): Promise<string> {
  const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
  let state: BookingState;
  if (saved.id !== undefined) {
    // Invalid stored credentials must not fall back to creation.
    const owned = readBooking({ getItem: () => JSON.stringify(saved) });
    state = await request<BookingState>(
      `/api/public/reservations/${owned.id}/status`, post({ bookingToken: owned.bookingToken }),
    );
  } else {
    if (!saved.payload) throw new Error('Recupera tu reserva desde Mi reserva.');
    state = await request<BookingState>('/api/public/reservations', post(saved.payload));
  }
  saved = { ...saved, ...state };
  persist(saved);
  if (state.status !== 'PENDING_PAYMENT') return '/resultado';
  const path = `/api/public/reservations/${state.id}`;
  try {
    const checkout = await request<{ checkoutUrl: string }>(
      `${path}/checkout`, post({ bookingToken: saved.bookingToken }),
    );
    return checkout.checkoutUrl;
  } catch (error) {
    // Expiration or a payment notification can race with the status query.
    if (error instanceof ApiError && error.status === 409) {
      const current = await request<BookingState>(`${path}/status`, post({ bookingToken: saved.bookingToken }));
      persist({ ...saved, ...current });
      if (current.status !== 'PENDING_PAYMENT') return '/resultado';
    }
    throw error;
  }
}
