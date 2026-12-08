-- Keep legacy requests unknown: current booking fields may reflect a reschedule.
ALTER TABLE "Reservation" ADD COLUMN "initialRequestHash" TEXT;
