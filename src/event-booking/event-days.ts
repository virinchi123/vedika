import type { EventBookingWhereInput } from "../generated/prisma/models/EventBooking.js";

/** The events that have a part between `from` and just before `before`. Null leaves that side open. */
export const isBetween = ({ from, before }: { from: Date | null; before: Date | null }): EventBookingWhereInput => ({
  ...(before === null ? {} : { bookingStart: { lt: before } }),
  // The second is for old events whose end isn't after their start.
  ...(from === null ? {} : { OR: [{ bookingEnd: { gt: from } }, { bookingStart: { gte: from } }] }),
});
