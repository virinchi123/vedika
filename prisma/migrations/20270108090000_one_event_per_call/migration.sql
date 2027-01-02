-- A call belongs to one event at most. Calls from before may have several, and nothing takes an event off them. While
-- there are such calls the index can't be made, and the command review-call-links makes it later. Until then only the
-- server's own check keeps a second event out.
DO $$
DECLARE
  "callCount" INTEGER;
BEGIN
  -- The previous server version may be running, and must not add a link between the count and the index.
  LOCK TABLE "_CustomerInteractionToEventBooking" IN SHARE ROW EXCLUSIVE MODE;

  SELECT count(*) INTO "callCount"
  FROM (SELECT 1 FROM "_CustomerInteractionToEventBooking" GROUP BY "A" HAVING count(*) > 1) AS "calls";

  IF "callCount" = 0 THEN
    CREATE UNIQUE INDEX "CustomerInteraction_one_event_key" ON "_CustomerInteractionToEventBooking" ("A");
  ELSE
    RAISE NOTICE 'Calls with several events: %. The index is not made.', "callCount";
  END IF;
END $$;
