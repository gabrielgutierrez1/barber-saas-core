CREATE TYPE "FinancialStatus" AS ENUM ('UNVERIFIED', 'APPLIED', 'REFUND_REQUIRED', 'PARTIAL_REFUND', 'REFUNDED', 'CHARGEBACK');
ALTER TABLE "PaymentAttempt"
 ADD COLUMN "financialStatus" "FinancialStatus" NOT NULL DEFAULT 'UNVERIFIED',
 ADD COLUMN "refundedAmount" DECIMAL(20,6),
 ADD COLUMN "verifiedAt" TIMESTAMPTZ(3);
-- Historical administrative closure is not provider evidence. Preserve every row.
UPDATE "PaymentAttempt" SET "reviewRequired" = true
WHERE status IN ('approved', 'refunded', 'charged_back') OR "reviewRequired";
