CREATE TABLE "PaymentCreationRequest" (
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseSnapshot" JSONB NOT NULL,
    "paymentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentCreationRequest_pkey" PRIMARY KEY ("idempotencyKey")
);

CREATE UNIQUE INDEX "PaymentCreationRequest_paymentId_key"
ON "PaymentCreationRequest"("paymentId");

ALTER TABLE "PaymentCreationRequest"
ADD CONSTRAINT "PaymentCreationRequest_paymentId_fkey"
FOREIGN KEY ("paymentId") REFERENCES "Payment"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
