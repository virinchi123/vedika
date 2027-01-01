CREATE TYPE "EventMatchWindow" AS ENUM ('ONE_WEEK', 'TWO_WEEKS', 'ONE_MONTH', 'THREE_MONTHS', 'SIX_MONTHS', 'ONE_YEAR');

-- One row for everyone, so the id can only be 1.
CREATE TABLE "EventMatchSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "window" "EventMatchWindow" NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventMatchSetting_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EventMatchSetting_one_row_check" CHECK ("id" = 1)
);

-- The time is in UTC, as Prisma writes it.
INSERT INTO "EventMatchSetting" ("window", "updatedAt") VALUES ('THREE_MONTHS', now() AT TIME ZONE 'UTC');
