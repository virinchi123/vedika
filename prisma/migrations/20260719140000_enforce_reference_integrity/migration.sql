-- A service must never be removed while payments still reference it. The
-- previous CASCADE action could silently erase a concurrently-created ledger
-- entry during provider replacement.
ALTER TABLE "Payment" DROP CONSTRAINT "Payment_serviceId_fkey";
ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_serviceId_fkey"
  FOREIGN KEY ("serviceId") REFERENCES "Service"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- File deletion is explicitly rejected by the API while any durable record
-- references the object. Enforce that invariant in PostgreSQL as well so a
-- reference created concurrently with DELETE /files cannot be nulled out.
ALTER TABLE "CallRecord" DROP CONSTRAINT "CallRecord_fileId_fkey";
ALTER TABLE "CallRecord"
  ADD CONSTRAINT "CallRecord_fileId_fkey"
  FOREIGN KEY ("fileId") REFERENCES "File"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Payment" DROP CONSTRAINT "Payment_paymentProofFileId_fkey";
ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_paymentProofFileId_fkey"
  FOREIGN KEY ("paymentProofFileId") REFERENCES "File"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
