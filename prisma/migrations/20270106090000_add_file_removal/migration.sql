-- Stays empty in the files of today, and in those that the previous backend version adds.
ALTER TABLE "File" ADD COLUMN "removedAt" TIMESTAMP(3);
