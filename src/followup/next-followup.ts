import type { EventStatusType, Prisma } from "../generated/prisma/client.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";
import { getDayInIndia } from "../lib/day-in-india.js";

// Only follow-ups of an event have a number and a suggested day, never those of a service provider.
const eventFollowups = { type: "BOOKING" } satisfies Prisma.FollowupWhereInput;

export const nextFollowupSelect = {
  createdAt: true,
  followups: {
    where: eventFollowups,
    orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true, number: true, dueDate: true, completedAt: true },
  },
} satisfies EventBookingSelect;

type EventWithFollowups = EventBookingGetPayload<{ select: typeof nextFollowupSelect }>;

export type NextFollowup = {
  // Null while it is only suggested.
  id: string | null;
  number: number;
  // A day, as YYYY-MM-DD.
  dueDate: string;
  isSuggested: boolean;
};

// Due dates are stored as midnight UTC.
const toDay = (dueDate: Date): string => dueDate.toISOString().slice(0, 10);

const addDays = (day: string, days: number): string => {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + days);

  return toDay(date);
};

/** The day after the event was created, or two clear days after the previous follow-up, but never a day in the past. */
export const suggestDueDate = ({
  createdAt,
  previousDueDate,
  today,
}: {
  createdAt: Date;
  previousDueDate: string | null;
  today: string;
}): string => {
  const suggested = previousDueDate === null ? addDays(getDayInIndia(createdAt), 1) : addDays(previousDueDate, 3);

  return suggested < today ? today : suggested;
};

/** The earliest open follow-up, or else a suggestion. Expects the follow-ups in the order of nextFollowupSelect. */
export const getNextFollowup = (
  { createdAt, followups }: EventWithFollowups,
  today = getDayInIndia(new Date()),
): NextFollowup => {
  // One without a number is from before there were any, and counts as the first. Two that are open at the same time have
  // the same number, because an older app creates the new one before it deletes the one that it replaces.
  const number = Math.max(1, ...followups.map((each) => (each.number ?? 1) + (each.completedAt === null ? 0 : 1)));
  const open = followups.find(({ completedAt }) => completedAt === null);

  if (open !== undefined) {
    return { id: open.id, number, dueDate: toDay(open.dueDate), isSuggested: false };
  }

  const previous = followups.find((each) => each.number === number - 1);

  return {
    id: null,
    number,
    dueDate: suggestDueDate({ createdAt, previousDueDate: previous ? toDay(previous.dueDate) : null, today }),
    isSuggested: true,
  };
};

export const needsNextFollowup = (statusType: EventStatusType): boolean =>
  statusType === "PURSUIT" || statusType === "CONFIRMED";

// The functions below expect that the caller has locked the event, so that its follow-ups don't change meanwhile.

const readNextFollowup = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<NextFollowup> =>
  getNextFollowup(
    await tx.eventBooking.findUniqueOrThrow({ where: { id: eventBookingId }, select: nextFollowupSelect }),
  );

export const getNextFollowupNumber = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<number> =>
  (await readNextFollowup(tx, eventBookingId)).number;

const createFollowup = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  { number, dueDate }: { number: number; dueDate: string },
): Promise<void> => {
  await tx.followup.create({ data: { ...eventFollowups, eventBookingId, number, dueDate: new Date(dueDate) } });
};

/** Moves the earliest open follow-up in place and deletes the other open ones, or creates one. */
export const setNextFollowup = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  dueDate: string,
): Promise<void> => {
  const { id, number } = await readNextFollowup(tx, eventBookingId);

  if (id === null) {
    await createFollowup(tx, eventBookingId, { number, dueDate });
    return;
  }

  await tx.followup.update({ where: { id }, data: { number, dueDate: new Date(dueDate) } });
  await tx.followup.deleteMany({ where: { ...eventFollowups, eventBookingId, completedAt: null, id: { not: id } } });
};

/** Stores the suggestion as the next follow-up, unless one is open. */
export const createSuggestedFollowup = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<void> => {
  const next = await readNextFollowup(tx, eventBookingId);

  if (next.isSuggested) {
    await createFollowup(tx, eventBookingId, next);
  }
};

/** Expects a follow-up that is open. Others that are open come after it, so they get the next number. */
export const markFollowupDone = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  followupId: string,
): Promise<void> => {
  const number = await getNextFollowupNumber(tx, eventBookingId);

  await tx.followup.update({ where: { id: followupId }, data: { number, completedAt: new Date() } });
  await tx.followup.updateMany({
    where: { ...eventFollowups, eventBookingId, completedAt: null },
    data: { number: number + 1 },
  });
};
