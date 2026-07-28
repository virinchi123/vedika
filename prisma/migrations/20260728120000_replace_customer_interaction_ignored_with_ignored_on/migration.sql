ALTER TABLE "CustomerInteraction"
  DROP COLUMN "ignored",
  ADD COLUMN "ignoredOn" TIMESTAMP(3);
