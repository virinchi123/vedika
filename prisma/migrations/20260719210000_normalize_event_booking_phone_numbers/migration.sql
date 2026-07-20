-- Event-booking phone fields now use the same canonical 10-digit Indian format
-- as call records. Preserve values that cannot be normalized safely so this
-- backfill never invents or discards existing contact data.
WITH "phoneDigits" AS (
  SELECT
    "id",
    "phoneNumber1",
    "phoneNumber2",
    "phoneNumber3",
    regexp_replace("phoneNumber1", '[^0-9]', '', 'g') AS "phoneNumber1Digits",
    regexp_replace("phoneNumber2", '[^0-9]', '', 'g') AS "phoneNumber2Digits",
    regexp_replace("phoneNumber3", '[^0-9]', '', 'g') AS "phoneNumber3Digits"
  FROM "EventBooking"
),
"withoutLeadingZeros" AS (
  SELECT
    *,
    regexp_replace("phoneNumber1Digits", '^0+', '') AS "phoneNumber1WithoutLeadingZeros",
    regexp_replace("phoneNumber2Digits", '^0+', '') AS "phoneNumber2WithoutLeadingZeros",
    regexp_replace("phoneNumber3Digits", '^0+', '') AS "phoneNumber3WithoutLeadingZeros"
  FROM "phoneDigits"
),
"candidates" AS (
  SELECT
    *,
    CASE
      WHEN length("phoneNumber1WithoutLeadingZeros") = 12
        AND left("phoneNumber1WithoutLeadingZeros", 2) = '91'
        THEN substring("phoneNumber1WithoutLeadingZeros" FROM 3)
      ELSE "phoneNumber1WithoutLeadingZeros"
    END AS "phoneNumber1Candidate",
    CASE
      WHEN length("phoneNumber2WithoutLeadingZeros") = 12
        AND left("phoneNumber2WithoutLeadingZeros", 2) = '91'
        THEN substring("phoneNumber2WithoutLeadingZeros" FROM 3)
      ELSE "phoneNumber2WithoutLeadingZeros"
    END AS "phoneNumber2Candidate",
    CASE
      WHEN length("phoneNumber3WithoutLeadingZeros") = 12
        AND left("phoneNumber3WithoutLeadingZeros", 2) = '91'
        THEN substring("phoneNumber3WithoutLeadingZeros" FROM 3)
      ELSE "phoneNumber3WithoutLeadingZeros"
    END AS "phoneNumber3Candidate"
  FROM "withoutLeadingZeros"
),
"normalized" AS (
  SELECT
    "id",
    CASE
      WHEN "phoneNumber1Candidate" ~ '^[0-9]{10}$' THEN "phoneNumber1Candidate"
      ELSE "phoneNumber1"
    END AS "phoneNumber1",
    CASE
      WHEN "phoneNumber2Candidate" ~ '^[0-9]{10}$' THEN "phoneNumber2Candidate"
      ELSE "phoneNumber2"
    END AS "phoneNumber2",
    CASE
      WHEN "phoneNumber3Candidate" ~ '^[0-9]{10}$' THEN "phoneNumber3Candidate"
      ELSE "phoneNumber3"
    END AS "phoneNumber3"
  FROM "candidates"
)
UPDATE "EventBooking" AS "eventBooking"
SET
  "phoneNumber1" = "normalized"."phoneNumber1",
  "phoneNumber2" = "normalized"."phoneNumber2",
  "phoneNumber3" = "normalized"."phoneNumber3"
FROM "normalized"
WHERE "eventBooking"."id" = "normalized"."id"
  AND (
    "eventBooking"."phoneNumber1" IS DISTINCT FROM "normalized"."phoneNumber1"
    OR "eventBooking"."phoneNumber2" IS DISTINCT FROM "normalized"."phoneNumber2"
    OR "eventBooking"."phoneNumber3" IS DISTINCT FROM "normalized"."phoneNumber3"
  );
