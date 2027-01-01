-- How long the recording of the call is. Null: not known.
ALTER TABLE "CallRecord" ADD COLUMN "durationMs" INTEGER;
