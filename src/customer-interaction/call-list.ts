import type { Prisma } from "../generated/prisma/client.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";
import { prisma } from "../lib/prisma.js";

export const callStates = ["untagged", "tagged", "ignored"] as const;

export type CallState = (typeof callStates)[number];

/** From the start of the first day until just before the day after the last one. */
export type CallPeriod = { from: Date; before: Date };

/** What the list of tagged calls shows of an event. */
export const callEventSelect = {
  id: true,
  customerName: true,
  bookingStart: true,
  eventStatus: { select: { id: true, name: true, type: true } },
} satisfies EventBookingSelect;

export type CallEvent = EventBookingGetPayload<{ select: typeof callEventSelect }>;

const withoutEvent = { eventBookings: { none: {} } } satisfies Prisma.CustomerInteractionWhereInput;

// Every call is in exactly one of them. One from before can be both ignored and tagged, and counts as tagged.
const whereByState: Record<CallState, Prisma.CustomerInteractionWhereInput> = {
  untagged: { ...withoutEvent, ignoredOn: null },
  tagged: { eventBookings: { some: {} } },
  ignored: { ...withoutEvent, ignoredOn: { not: null } },
};

export const stateWhere = (state: CallState): Prisma.CustomerInteractionWhereInput => ({
  ...whereByState[state],
  interactionType: { not: "WALK_IN" },
});

/** All untagged calls, but only the tagged and ignored ones of the period. */
export const countCalls = async ({ from, before }: CallPeriod): Promise<Record<CallState, number>> => {
  const occurredAt = { gte: from, lt: before };
  // In one snapshot, so that a call that changes its state meanwhile is counted once.
  const [untagged, tagged, ignored] = await prisma.$transaction(
    [
      prisma.customerInteraction.count({ where: stateWhere("untagged") }),
      prisma.customerInteraction.count({ where: { ...stateWhere("tagged"), occurredAt } }),
      prisma.customerInteraction.count({ where: { ...stateWhere("ignored"), occurredAt } }),
    ],
    { isolationLevel: "RepeatableRead" },
  );

  return { untagged, tagged, ignored };
};
