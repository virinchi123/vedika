CREATE TABLE "ServiceFinancialBatchRequest" (
  "idempotencyKey" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "responseSnapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ServiceFinancialBatchRequest_pkey" PRIMARY KEY ("idempotencyKey")
);
