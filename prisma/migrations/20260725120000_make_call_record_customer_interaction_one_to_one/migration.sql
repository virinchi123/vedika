-- DropIndex
DROP INDEX "CallRecord_customerInteractionId_idx";

-- CreateIndex
CREATE UNIQUE INDEX "CallRecord_customerInteractionId_key" ON "CallRecord"("customerInteractionId");
