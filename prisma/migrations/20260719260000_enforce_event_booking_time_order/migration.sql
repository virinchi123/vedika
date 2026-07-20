ALTER TABLE "EventBooking"
ADD CONSTRAINT "EventBooking_bookingEnd_after_bookingStart_check"
CHECK ("bookingEnd" > "bookingStart");
