ALTER TABLE "File"
ADD COLUMN "retiredAt" TIMESTAMP(3),
ADD COLUMN "retirementReason" TEXT,
ADD COLUMN "retiredFromServiceId" TEXT,
ADD COLUMN "retirementCompletedAt" TIMESTAMP(3);

ALTER TABLE "File"
ADD CONSTRAINT "File_retirement_state_check"
CHECK (
  (
    "retiredAt" IS NULL
    AND "retirementReason" IS NULL
    AND "retiredFromServiceId" IS NULL
    AND "retirementCompletedAt" IS NULL
  )
  OR
  (
    "retiredAt" IS NOT NULL
    AND "retirementReason" IS NOT NULL
    AND "retiredFromServiceId" IS NOT NULL
    AND (
      "retirementCompletedAt" IS NULL
      OR "retirementCompletedAt" >= "retiredAt"
    )
  )
);

CREATE INDEX "File_retiredAt_retirementCompletedAt_createdAt_id_idx"
ON "File"("retiredAt", "retirementCompletedAt", "createdAt", "id");
