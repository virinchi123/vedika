CREATE TYPE "PaymentKind" AS ENUM ('UNSORTED', 'CUSTOMER', 'COMMISSION');

-- The default is for the previous backend version, which adds payments without a kind.
ALTER TABLE "Payment"
  ADD COLUMN "kind" "PaymentKind" NOT NULL DEFAULT 'UNSORTED',
  ADD COLUMN "requestId" TEXT;

CREATE UNIQUE INDEX "Payment_requestId_key" ON "Payment"("requestId");

-- Without a commission total, no commission was ever recorded. A total of 0 proves nothing, because it can be typed over a recorded commission.
UPDATE "Payment" AS payment
SET "kind" = 'CUSTOMER'
FROM "Service" AS service
WHERE service."id" = payment."serviceId"
  AND service."commissionPaidAmount" IS NULL;
