-- Preserve creation replays even when the live booking is later updated or
-- deleted. Existing rows can only be snapshotted at migration time; all new
-- rows store the immutable create response in the creation transaction.
ALTER TABLE "EventBookingCreationRequest"
ADD COLUMN "responseSnapshot" JSONB;

UPDATE "EventBookingCreationRequest" AS request
SET "responseSnapshot" = jsonb_build_object(
  'id', booking."id",
  'createdAt', to_char(booking."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'updatedAt', to_char(booking."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'mode', booking."mode"::text,
  'eventStatusId', booking."eventStatusId",
  'eventTypeId', booking."eventTypeId",
  'bookingStart', to_char(booking."bookingStart" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'bookingEnd', to_char(booking."bookingEnd" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'muhurat', CASE
    WHEN booking."muhurat" IS NULL THEN NULL
    ELSE to_jsonb(to_char(booking."muhurat" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  END,
  'customerName', booking."customerName",
  'phoneNumber1', booking."phoneNumber1",
  'phoneNumber2', booking."phoneNumber2",
  'phoneNumber3', booking."phoneNumber3",
  'referredBy', booking."referredBy"
)
FROM "EventBooking" AS booking
WHERE request."eventBookingId" = booking."id";

ALTER TABLE "EventBookingCreationRequest"
ALTER COLUMN "responseSnapshot" SET NOT NULL,
ALTER COLUMN "eventBookingId" DROP NOT NULL;

ALTER TABLE "EventBookingCreationRequest"
DROP CONSTRAINT "EventBookingCreationRequest_eventBookingId_fkey";

ALTER TABLE "EventBookingCreationRequest"
ADD CONSTRAINT "EventBookingCreationRequest_eventBookingId_fkey"
FOREIGN KEY ("eventBookingId") REFERENCES "EventBooking"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
