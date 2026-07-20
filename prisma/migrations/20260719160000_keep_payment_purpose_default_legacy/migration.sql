-- Repair databases that applied the first payment-purpose migration before its
-- rolling-deploy default was hardened. New API versions always send an explicit
-- classified purpose; an omitted database value must remain visibly legacy.
-- A future, separately deployed migration may change this default only after all
-- purpose-less application versions have been fully drained.
ALTER TABLE "Payment"
ALTER COLUMN "purpose" SET DEFAULT 'LEGACY_UNCLASSIFIED';
