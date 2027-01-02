-- Set when someone removes a payment that was recorded by mistake.
ALTER TABLE "Payment" ADD COLUMN "removedAt" TIMESTAMP(3);
