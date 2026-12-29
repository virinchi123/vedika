-- Names become unique without regard to capitals, so stop if two would clash. A failure here undoes the whole migration.
DO $$
DECLARE
    names TEXT;
BEGIN
    SELECT string_agg(format('"%s"', "eventType"."name"), ', ' ORDER BY lower(btrim("eventType"."name")), "eventType"."name")
    INTO names
    FROM "EventType" AS "eventType"
    WHERE EXISTS (
        SELECT 1 FROM "EventType" AS other
        WHERE other."id" <> "eventType"."id" AND lower(btrim(other."name")) = lower(btrim("eventType"."name"))
    );

    IF names IS NOT NULL THEN
        RAISE EXCEPTION 'These event types have names that differ only in capitals or outer spaces: %', names;
    END IF;
END
$$;

CREATE TABLE "EventBaseType" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "defaultStartTime" TIME NOT NULL,
    "defaultDurationInMinutes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventBaseType_pkey" PRIMARY KEY ("id")
);

-- Other Functions has a fixed id, because it is the default base type of an event type. The times keep this order, and are in UTC, as Prisma writes them.
INSERT INTO "EventBaseType" ("id", "name", "defaultStartTime", "defaultDurationInMinutes", "createdAt", "updatedAt")
SELECT preset."id", preset."name", TIME '08:00:00', 240, preset."createdAt", preset."createdAt"
FROM (
    SELECT "id", "name", now() AT TIME ZONE 'UTC' + "place" * INTERVAL '1 millisecond' AS "createdAt"
    FROM (
        VALUES
            (1, gen_random_uuid()::text, 'Marriage'),
            (2, gen_random_uuid()::text, 'Reception'),
            (3, gen_random_uuid()::text, 'Teenage Functions'),
            (4, gen_random_uuid()::text, 'Wedding festivities'),
            (5, gen_random_uuid()::text, 'Corporate Event'),
            (6, '5be87c96-240a-4ee5-a389-5d4adcafb09e', 'Other Functions'),
            (7, gen_random_uuid()::text, 'Birthday')
    ) AS listed("place", "id", "name")
) AS preset;

-- The default is for the previous backend version, which adds event types without a base type.
ALTER TABLE "EventType"
  ADD COLUMN "eventBaseTypeId" TEXT NOT NULL DEFAULT '5be87c96-240a-4ee5-a389-5d4adcafb09e',
  ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "position" INTEGER;

-- Every existing event type gets its base type from its name, ignoring capitals. The first match wins.
UPDATE "EventType" AS "eventType"
SET "name" = btrim("eventType"."name"),
    "position" = aged."position",
    "eventBaseTypeId" = "baseType"."id"
FROM (
    SELECT "id", row_number() OVER (ORDER BY "createdAt", "id") AS "position"
    FROM "EventType"
) AS aged, "EventBaseType" AS "baseType"
WHERE aged."id" = "eventType"."id"
  AND "baseType"."name" = CASE
    WHEN "eventType"."name" ~* 'reception' THEN 'Reception'
    WHEN "eventType"."name" ~* 'birthday' THEN 'Birthday'
    WHEN "eventType"."name" ~* 'corporate|conference|annual meet' THEN 'Corporate Event'
    WHEN "eventType"."name" ~* 'saree|upanayanam|dhoti' THEN 'Teenage Functions'
    WHEN "eventType"."name" ~* 'mehendi|mehndi|sangeet|haldi|engagement|festivit' THEN 'Wedding festivities'
    WHEN "eventType"."name" ~* 'marriage|wedding' THEN 'Marriage'
    ELSE 'Other Functions'
  END;

-- Each base type takes the most common start time and length among its event types. On a tie, the oldest event type decides.
UPDATE "EventBaseType" AS "baseType"
SET "defaultStartTime" = common."defaultStartTime",
    "defaultDurationInMinutes" = common."defaultDurationInMinutes"
FROM (
    SELECT DISTINCT ON ("eventType"."eventBaseTypeId")
        "eventType"."eventBaseTypeId", configuration."defaultStartTime", configuration."defaultDurationInMinutes"
    FROM "EventType" AS "eventType"
    JOIN "DefaultBookingConfiguration" AS configuration ON configuration."eventTypeId" = "eventType"."id"
    GROUP BY "eventType"."eventBaseTypeId", configuration."defaultStartTime", configuration."defaultDurationInMinutes"
    ORDER BY "eventType"."eventBaseTypeId", count(*) DESC, min("eventType"."position")
) AS common
WHERE common."eventBaseTypeId" = "baseType"."id";

DROP INDEX "EventType_name_key";

-- Prisma's schema can't express these indexes, so they exist only here.
CREATE UNIQUE INDEX "EventBaseType_name_lower_key" ON "EventBaseType"(lower("name"));
CREATE UNIQUE INDEX "EventType_name_lower_key" ON "EventType"(lower("name"));

ALTER TABLE "EventType" ADD CONSTRAINT "EventType_eventBaseTypeId_fkey" FOREIGN KEY ("eventBaseTypeId") REFERENCES "EventBaseType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
