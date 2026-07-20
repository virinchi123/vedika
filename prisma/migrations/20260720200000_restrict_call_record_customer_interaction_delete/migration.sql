ALTER TABLE "CallRecord"
DROP CONSTRAINT "CallRecord_customerInteractionId_fkey";

ALTER TABLE "CallRecord"
ADD CONSTRAINT "CallRecord_customerInteractionId_fkey"
FOREIGN KEY ("customerInteractionId") REFERENCES "CustomerInteraction"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
