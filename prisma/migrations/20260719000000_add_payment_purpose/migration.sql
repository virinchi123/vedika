CREATE TYPE "PaymentPurpose" AS ENUM (
  'CUSTOMER_RECEIPT',
  'COMMISSION_PAYOUT',
  'LEGACY_UNCLASSIFIED'
);

-- Payments created before this migration did not record whether they were a
-- customer receipt or a commission payout. Both workflows used the same
-- Payment table, so no data-derived classification is reliable. Preserve the
-- existing Service aggregates and make those rows explicitly reviewable.
ALTER TABLE "Payment" ADD COLUMN "purpose" "PaymentPurpose";
UPDATE "Payment" SET "purpose" = 'LEGACY_UNCLASSIFIED';
ALTER TABLE "Payment"
  ALTER COLUMN "purpose" SET NOT NULL,
  -- Old application instances can omit purpose during a rolling deploy. Keep
  -- those writes explicitly unclassified so ledger aggregates are never
  -- adjusted later as though the old writer had recorded a customer receipt.
  ALTER COLUMN "purpose" SET DEFAULT 'LEGACY_UNCLASSIFIED';

ALTER TYPE "CustomerInteractionType" ADD VALUE 'PHONE_OUT';
ALTER TYPE "EventBookingMode" ADD VALUE 'PHONE_OUT';
