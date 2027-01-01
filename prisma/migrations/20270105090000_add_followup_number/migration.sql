-- Both stay empty in the follow-ups of today, and in those that the previous backend version adds.
ALTER TABLE "Followup" ADD COLUMN "number" INTEGER, ADD COLUMN "completedAt" TIMESTAMP(3);
