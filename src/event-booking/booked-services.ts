import { bookedStatusTypes } from "../event-status/event-status-types.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";
import { buildCursorPage, createNewestFirstPaging, type CursorPageParams, type DateCursor } from "../lib/listing.js";
import { prisma } from "../lib/prisma.js";
import { eventServicesSelect, serializeEventServices, type EventServicesResponse } from "./event-services.js";

const bookedEventSelect = {
  id: true,
  customerName: true,
  eventTypeId: true,
  eventStatusId: true,
  bookingStart: true,
  bookingEnd: true,
} satisfies EventBookingSelect;

type BookedEvent = EventBookingGetPayload<{ select: typeof bookedEventSelect }> & EventServicesResponse;

export type ListBookedServicesInput = CursorPageParams<DateCursor<"bookingStart">>;

export const bookingStartPaging = createNewestFirstPaging("bookingStart");

/** The booked events with what is agreed and paid for each vendor. */
export const listBookedServices = async ({
  limit,
  cursor,
}: ListBookedServicesInput): Promise<{ eventBookings: BookedEvent[]; nextCursor: string | null }> => {
  const events = await prisma.eventBooking.findMany({
    where: { eventStatus: { type: { in: [...bookedStatusTypes] } }, ...bookingStartPaging.buildCursorWhere(cursor) },
    orderBy: bookingStartPaging.orderBy,
    take: limit + 1,
    select: { ...bookedEventSelect, ...eventServicesSelect },
  });
  const { items, pageInfo } = buildCursorPage({ items: events, limit, getCursor: bookingStartPaging.getCursor });

  return {
    eventBookings: items.map(({ serviceProviders, services, ...event }) => ({
      ...event,
      ...serializeEventServices({ serviceProviders, services }),
    })),
    nextCursor: pageInfo.nextCursor,
  };
};
