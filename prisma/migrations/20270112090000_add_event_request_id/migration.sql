-- For an event made together with the tag of a call: the id of the request, so that a repeat finds the event, and the
-- call that it was for. No foreign key, because the event stays as it is when the call is deleted.
ALTER TABLE "EventBooking"
  ADD COLUMN "requestId" TEXT,
  ADD COLUMN "requestCallId" TEXT;

CREATE UNIQUE INDEX "EventBooking_requestId_key" ON "EventBooking"("requestId");
