import type { EventStatusType } from "../generated/prisma/enums.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";

/** What staff see of an event when they look for the one that a call belongs to. */
export type EventCard = {
  id: string;
  eventType: { id: string; name: string };
  customerName: string;
  eventStatus: { id: string; name: string; type: EventStatusType };
  bookingStart: string;
  callCount: number;
};

export const eventCardSelect = {
  id: true,
  eventType: { select: { id: true, name: true } },
  customerName: true,
  eventStatus: { select: { id: true, name: true, type: true } },
  bookingStart: true,
  _count: { select: { customerInteractions: { where: { interactionType: { not: "WALK_IN" } } } } },
} satisfies EventBookingSelect;

export const toEventCard = ({
  bookingStart,
  _count,
  ...event
}: EventBookingGetPayload<{ select: typeof eventCardSelect }>): EventCard => ({
  ...event,
  bookingStart: bookingStart.toISOString(),
  callCount: _count.customerInteractions,
});
