-- The phone numbers of events are free text, and stay as they were typed. This reads the ten digits of an Indian number
-- out of them, however it was written, and gives null for anything else.
CREATE FUNCTION phone_digits(value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT substring(regexp_replace(value, '[^0-9+]', '', 'g')
                   from '^(?:\+91|0091|0?91)?0?([1-9][0-9]{9})$')
$$;

CREATE INDEX "EventBooking_phoneNumber1_digits_idx" ON "EventBooking" (phone_digits("phoneNumber1"));
CREATE INDEX "EventBooking_phoneNumber2_digits_idx" ON "EventBooking" (phone_digits("phoneNumber2"));
CREATE INDEX "EventBooking_phoneNumber3_digits_idx" ON "EventBooking" (phone_digits("phoneNumber3"));
