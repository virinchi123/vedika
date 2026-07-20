CREATE TABLE "EventBookingCreationRequest" (
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "eventBookingId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventBookingCreationRequest_pkey" PRIMARY KEY ("idempotencyKey")
);

CREATE UNIQUE INDEX "EventBookingCreationRequest_eventBookingId_key"
ON "EventBookingCreationRequest"("eventBookingId");

ALTER TABLE "EventBookingCreationRequest"
ADD CONSTRAINT "EventBookingCreationRequest_eventBookingId_fkey"
FOREIGN KEY ("eventBookingId") REFERENCES "EventBooking"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
