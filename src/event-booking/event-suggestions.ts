import { HttpError } from "../auth/http-error.js";
import { customerInteractionNotFoundError } from "../customer-interaction/event-link.js";
import { readMatchWindow } from "../event-match-window/event-match-window.service.js";
import { windowDays } from "../event-match-window/window-days.js";
import type {
  CustomerInteractionGetPayload,
  CustomerInteractionSelect,
} from "../generated/prisma/models/CustomerInteraction.js";
import { prisma } from "../lib/prisma.js";
import { eventCardSelect, toEventCard, type EventCard } from "./event-card.js";

export type EventSuggestions = { otherNumber: string | null; eventCards: EventCard[]; hasMore: boolean };

const maximumCount = 100;

const callSelect = {
  interactionType: true,
  occurredAt: true,
  callRecord: { select: { callerNumber: true, receiverNumber: true } },
  eventBookings: { select: { id: true } },
} satisfies CustomerInteractionSelect;

type Call = CustomerInteractionGetPayload<{ select: typeof callSelect }>;

const getOtherNumber = ({ interactionType, callRecord }: Call): string | null =>
  (interactionType === "PHONE_OUT" ? callRecord?.receiverNumber : callRecord?.callerNumber) ?? null;

/** The call's own events first, then the nearest to the call. One more than the maximum, if there are more. */
const findEventIds = async (call: Call, otherNumber: string | null): Promise<string[]> => {
  const linkedIds = call.eventBookings.map(({ id }) => id);
  const { from, before } = windowDays(call.occurredAt, await readMatchWindow());
  // Without a number, nothing equals it.
  const events = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT event."id"
    FROM "EventBooking" event
    JOIN "EventStatus" status ON status."id" = event."eventStatusId"
    WHERE event."id" = ANY(${linkedIds})
      OR (
        (
          phone_digits(event."phoneNumber1") = ${otherNumber}
          OR phone_digits(event."phoneNumber2") = ${otherNumber}
          OR phone_digits(event."phoneNumber3") = ${otherNumber}
        )
        AND (
          status."type" <> 'CLOSED'
          OR (event."bookingStart" >= ${from}::timestamp AND event."bookingStart" < ${before}::timestamp)
        )
      )
    ORDER BY
      event."id" = ANY(${linkedIds}) DESC,
      abs(extract(epoch FROM event."bookingStart" - ${call.occurredAt}::timestamp)),
      event."id"
    LIMIT ${maximumCount + 1}
  `;

  return events.map(({ id }) => id);
};

const readEventCards = async (ids: string[]): Promise<EventCard[]> => {
  const events = await prisma.eventBooking.findMany({ where: { id: { in: ids } }, select: eventCardSelect });

  return events.sort((left, right) => ids.indexOf(left.id) - ids.indexOf(right.id)).map(toEventCard);
};

/** The events that a call may belong to: its own, and those with the other person's number. */
export const suggestEvents = async (callId: string): Promise<EventSuggestions> => {
  const call = await prisma.customerInteraction.findUnique({ where: { id: callId }, select: callSelect });

  if (call === null) {
    throw customerInteractionNotFoundError();
  }

  if (call.interactionType === "WALK_IN") {
    throw new HttpError(400, "Only a call has suggestions.");
  }

  const otherNumber = getOtherNumber(call);
  const ids = await findEventIds(call, otherNumber);

  return {
    otherNumber,
    eventCards: await readEventCards(ids.slice(0, maximumCount)),
    hasMore: ids.length > maximumCount,
  };
};
