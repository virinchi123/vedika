-- Every existing status gets its type from its name, ignoring capitals and treating "-" and "_" as spaces.
CREATE TEMPORARY TABLE "EventStatusTypeByName" ("name" TEXT PRIMARY KEY, "type" TEXT NOT NULL);

INSERT INTO "EventStatusTypeByName" ("name", "type") VALUES
    ('enquiry', 'PURSUIT'),
    ('inquiry', 'PURSUIT'),
    ('pursuit', 'PURSUIT'),
    ('pending', 'PURSUIT'),
    ('planned', 'PURSUIT'),
    ('planning', 'PURSUIT'),
    ('tentative', 'PURSUIT'),
    ('draft', 'PURSUIT'),
    ('booked', 'CONFIRMED'),
    ('confirmed', 'CONFIRMED'),
    ('in progress', 'CONFIRMED'),
    ('completed', 'CLOSED'),
    ('complete', 'CLOSED'),
    ('closed', 'CLOSED'),
    ('cancelled', 'CANCELLED'),
    ('canceled', 'CANCELLED'),
    ('closed lost', 'CLOSED_LOST'),
    ('lost', 'CLOSED_LOST');

-- A type can't be corrected later, so stop instead of guessing. A failure here undoes the whole migration.
DO $$
DECLARE
    names TEXT;
BEGIN
    SELECT string_agg(format('"%s"', status."name"), ', ' ORDER BY status."name")
    INTO names
    FROM "EventStatus" AS status
    WHERE NOT EXISTS (
        SELECT 1 FROM "EventStatusTypeByName" AS known
        WHERE known."name" = lower(translate(status."name", '-_', '  '))
    );

    IF names IS NOT NULL THEN
        RAISE EXCEPTION 'These event statuses have names that no status type is known for: %', names;
    END IF;

    SELECT string_agg(format('"%s"', status."name"), ', ' ORDER BY lower(status."name"), status."name")
    INTO names
    FROM "EventStatus" AS status
    WHERE EXISTS (
        SELECT 1 FROM "EventStatus" AS other
        WHERE other."id" <> status."id" AND lower(other."name") = lower(status."name")
    );

    IF names IS NOT NULL THEN
        RAISE EXCEPTION 'These event statuses have names that differ only in capitals: %', names;
    END IF;
END
$$;

CREATE TYPE "EventStatusType" AS ENUM ('PURSUIT', 'CONFIRMED', 'CLOSED', 'CANCELLED', 'CLOSED_LOST');

ALTER TABLE "EventStatus"
  ADD COLUMN "type" "EventStatusType",
  ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT true;

UPDATE "EventStatus" AS status
SET "type" = known."type"::"EventStatusType"
FROM "EventStatusTypeByName" AS known
WHERE known."name" = lower(translate(status."name", '-_', '  '));

-- The default is for the previous backend version, which adds statuses without a type.
ALTER TABLE "EventStatus"
  ALTER COLUMN "type" SET DEFAULT 'PURSUIT',
  ALTER COLUMN "type" SET NOT NULL;

DROP INDEX "EventStatus_name_key";

-- Prisma's schema can't express this index, so it exists only here.
CREATE UNIQUE INDEX "EventStatus_type_name_lower_key" ON "EventStatus"("type", lower("name"));

-- A default that is there under another spelling, such as "closed_lost", isn't missing. Times are in UTC, as Prisma writes them.
INSERT INTO "EventStatus" ("id", "name", "type", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, preset."name", preset."type"::"EventStatusType", now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
FROM (
    VALUES
        ('Enquiry', 'PURSUIT'),
        ('Booked', 'CONFIRMED'),
        ('Completed', 'CLOSED'),
        ('Cancelled', 'CANCELLED'),
        ('Closed-Lost', 'CLOSED_LOST')
) AS preset("name", "type")
WHERE NOT EXISTS (
    SELECT 1 FROM "EventStatus" AS status
    WHERE lower(translate(status."name", '-_', '  ')) = lower(translate(preset."name", '-_', '  '))
);

DROP TABLE "EventStatusTypeByName";
