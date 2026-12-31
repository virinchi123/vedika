import type { EventStatusType } from "../generated/prisma/enums.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";
import { prisma } from "../lib/prisma.js";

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

/** The cards in the order of the ids. */
export const readEventCards = async (ids: string[]): Promise<EventCard[]> => {
  const events = await prisma.eventBooking.findMany({ where: { id: { in: ids } }, select: eventCardSelect });

  return events.sort((left, right) => ids.indexOf(left.id) - ids.indexOf(right.id)).map(toEventCard);
};
