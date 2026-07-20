ALTER TABLE "Service" ADD COLUMN "invoiceFileId" TEXT;

CREATE UNIQUE INDEX "Service_invoiceFileId_key" ON "Service"("invoiceFileId");

ALTER TABLE "Service"
ADD CONSTRAINT "Service_invoiceFileId_fkey"
FOREIGN KEY ("invoiceFileId") REFERENCES "File"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
