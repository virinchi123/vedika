import type {
  EventBookingOrderByWithRelationInput,
  EventBookingWhereInput,
} from "../generated/prisma/models/EventBooking.js";
import { parseDayInIndia } from "../lib/day-in-india.js";
import { buildCreatedAtDescCursorOrderBy } from "../lib/listing.js";
import { prisma } from "../lib/prisma.js";
import { eventCardSelect, readEventCards, toEventCard, type EventCard } from "./event-card.js";
import { nameScore } from "./name-match.js";

/** By `day`, as YYYY-MM-DD, or by `name`. Without both, all events. */
export type EventSearchInput = { day?: string; name?: string; page: number };

type FoundEvents = { eventCards: EventCard[]; total: number };

export type EventSearchResult = FoundEvents & { page: number; pageSize: number };

const pageSize = 20;
const dayInMs = 24 * 60 * 60 * 1000;
const newestFirst = buildCreatedAtDescCursorOrderBy();

const isOnDay = (day: string): EventBookingWhereInput => {
  const start = parseDayInIndia("day", day);

  return {
    bookingStart: { lt: new Date(start.getTime() + dayInMs) },
    // The second is for old events whose end isn't after their start.
    OR: [{ bookingEnd: { gt: start } }, { bookingStart: { gte: start } }],
  };
};

const findEvents = async (
  where: EventBookingWhereInput,
  orderBy: EventBookingOrderByWithRelationInput[],
  skip: number,
): Promise<FoundEvents> => {
  const total = await prisma.eventBooking.count({ where });
  // The number of a page past the end can be too big for the database.
  const events =
    skip < total
      ? await prisma.eventBooking.findMany({ where, orderBy, skip, take: pageSize, select: eventCardSelect })
      : [];

  return { eventCards: events.map(toEventCard), total };
};

const findEventsByName = async (name: string, skip: number): Promise<FoundEvents> => {
  const events = await prisma.eventBooking.findMany({
    orderBy: newestFirst,
    select: { id: true, customerName: true },
  });
  // Equal scores keep the order of the events.
  const ids = events
    .map(({ id, customerName }) => ({ id, score: nameScore(name, customerName) }))
    .filter((match): match is { id: string; score: number } => match.score !== null)
    .sort((left, right) => left.score - right.score)
    .map(({ id }) => id);

  return { eventCards: await readEventCards(ids.slice(skip, skip + pageSize)), total: ids.length };
};

export const searchEvents = async ({ day, name, page }: EventSearchInput): Promise<EventSearchResult> => {
  const skip = (page - 1) * pageSize;
  const found =
    name !== undefined
      ? await findEventsByName(name, skip)
      : day !== undefined
        ? await findEvents(isOnDay(day), [{ bookingStart: "asc" }, { id: "asc" }], skip)
        : await findEvents({}, newestFirst, skip);

  return { ...found, page, pageSize };
};
