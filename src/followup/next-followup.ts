import type { EventStatusType, Prisma } from "../generated/prisma/client.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";
import { addDays, getDayInIndia } from "../lib/day-in-india.js";

// Only follow-ups of an event have a number and a suggested day, never those of a service provider.
export const eventFollowups = { type: "BOOKING" } satisfies Prisma.FollowupWhereInput;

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
  // Days, as YYYY-MM-DD.
  dueDate: string;
  // What the rule gives for this number, also when that is in the past or another day was chosen.
  ruleDate: string;
  // How many days the rule counts to get there: from the creation of the event, or from the previous follow-up.
  ruleDays: number;
  isSuggested: boolean;
};

// Due dates are stored as midnight UTC.
const toDay = (dueDate: Date): string => dueDate.toISOString().slice(0, 10);

type RuleInput = { createdAt: Date; previousDueDate: string | null };

const daysAfterCreation = 1;
// Leaves two clear days between them.
const daysAfterPrevious = 3;

const getRule = ({ createdAt, previousDueDate }: RuleInput): Pick<NextFollowup, "ruleDate" | "ruleDays"> =>
  previousDueDate === null
    ? { ruleDate: addDays(getDayInIndia(createdAt), daysAfterCreation), ruleDays: daysAfterCreation }
    : { ruleDate: addDays(previousDueDate, daysAfterPrevious), ruleDays: daysAfterPrevious };

/** The day of the rule, but never a day in the past. */
export const suggestDueDate = ({ today, ...input }: RuleInput & { today: string }): string => {
  const { ruleDate } = getRule(input);

  return ruleDate < today ? today : ruleDate;
};

/** The earliest open follow-up, or else a suggestion. Expects the follow-ups in the order of nextFollowupSelect. */
export const getNextFollowup = (
  { createdAt, followups }: EventWithFollowups,
  today = getDayInIndia(new Date()),
): NextFollowup => {
  // One without a number is from before there were any, and counts as the first. Two that are open at the same time have
  // the same number, because an older app creates the new one before it deletes the one that it replaces.
  const number = Math.max(1, ...followups.map((each) => (each.number ?? 1) + (each.completedAt === null ? 0 : 1)));
  const previous = followups.find((each) => each.completedAt !== null && (each.number ?? 1) === number - 1);
  const ruleInput = { createdAt, previousDueDate: previous === undefined ? null : toDay(previous.dueDate) };
  const rule = getRule(ruleInput);
  const open = followups.find(({ completedAt }) => completedAt === null);

  return open === undefined
    ? { id: null, number, dueDate: suggestDueDate({ ...ruleInput, today }), ...rule, isSuggested: true }
    : { id: open.id, number, dueDate: toDay(open.dueDate), ...rule, isSuggested: false };
};

/** The only copy of this rule: the app gets it with each status. */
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

/** Does the same, but only for an event whose status needs a next follow-up. */
export const ensureNextFollowup = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<void> => {
  const { eventStatus } = await tx.eventBooking.findUniqueOrThrow({
    where: { id: eventBookingId },
    select: { eventStatus: { select: { type: true } } },
  });

  if (needsNextFollowup(eventStatus.type)) {
    await createSuggestedFollowup(tx, eventBookingId);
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
