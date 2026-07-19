-- Call records are imported with their caller-provided source id. There are no
-- existing CallRecord rows, so occurredAt can be introduced as required.
ALTER TABLE "CallRecord" ADD COLUMN "occurredAt" TIMESTAMP(3) NOT NULL;

CREATE INDEX "CallRecord_occurredAt_idx" ON "CallRecord"("occurredAt");
