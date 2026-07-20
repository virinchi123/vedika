-- Migration 20260719150000 formatted timestamp-without-time-zone values after
-- converting them to timestamptz. In a non-UTC database session, to_char then
-- emitted local wall time with a misleading Z suffix. Keep the applied
-- migration immutable and repair those snapshots forward.
--
-- EventBookingCreationRequest.createdAt and EventBooking.createdAt were both
-- assigned by CURRENT_TIMESTAMP in the original create transaction. The
-- request timestamp survives booking deletion, so it is a durable ground
-- truth for identifying migrated snapshots. The booking and request rows are
-- created in one transaction, although their millisecond values can differ
-- slightly. A real timezone shift is at least 15 minutes; treating only that
-- size of drift as a repair candidate preserves canonical application rows.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "EventBookingCreationRequest" AS request
    WHERE abs(extract(epoch FROM (
        (request."responseSnapshot"->>'createdAt')::timestamp
          - request."createdAt"
      ))) >= 900
      AND abs(extract(epoch FROM (
        (((request."responseSnapshot"->>'createdAt')::timestamp
          AT TIME ZONE current_setting('TimeZone'))
          AT TIME ZONE 'UTC') - request."createdAt"
      ))) > 1
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '22007',
      MESSAGE = 'Cannot safely repair event-booking snapshots: database TimeZone differs from the original migration session.';
  END IF;
END
$$;

UPDATE "EventBookingCreationRequest" AS request
SET "responseSnapshot" = request."responseSnapshot" || jsonb_build_object(
  'createdAt', to_char(
    (((request."responseSnapshot"->>'createdAt')::timestamp
      AT TIME ZONE current_setting('TimeZone'))
      AT TIME ZONE 'UTC'),
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  ),
  'updatedAt', to_char(
    (((request."responseSnapshot"->>'updatedAt')::timestamp
      AT TIME ZONE current_setting('TimeZone'))
      AT TIME ZONE 'UTC'),
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  ),
  'bookingStart', to_char(
    (((request."responseSnapshot"->>'bookingStart')::timestamp
      AT TIME ZONE current_setting('TimeZone'))
      AT TIME ZONE 'UTC'),
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  ),
  'bookingEnd', to_char(
    (((request."responseSnapshot"->>'bookingEnd')::timestamp
      AT TIME ZONE current_setting('TimeZone'))
      AT TIME ZONE 'UTC'),
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  ),
  'muhurat', CASE
    WHEN request."responseSnapshot"->'muhurat' = 'null'::jsonb THEN 'null'::jsonb
    ELSE to_jsonb(to_char(
      (((request."responseSnapshot"->>'muhurat')::timestamp
        AT TIME ZONE current_setting('TimeZone'))
        AT TIME ZONE 'UTC'),
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
    ))
  END
)
WHERE abs(extract(epoch FROM (
  (request."responseSnapshot"->>'createdAt')::timestamp
    - request."createdAt"
))) >= 900;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "EventBookingCreationRequest" AS request
    WHERE abs(extract(epoch FROM (
      (request."responseSnapshot"->>'createdAt')::timestamp
        - request."createdAt"
    ))) >= 900
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '22007',
      MESSAGE = 'Event-booking snapshot timezone repair failed validation.';
  END IF;
END
$$;
