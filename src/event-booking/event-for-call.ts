import { HttpError } from "../auth/http-error.js";
import {
  getCustomerInteractionById,
  type CustomerInteractionResponse,
} from "../customer-interaction/customer-interaction.service.js";
import {
  assertCanGetEvent,
  linkEvent,
  lockInteraction,
  type LockedInteraction,
} from "../customer-interaction/event-link.js";
import type { Prisma } from "../generated/prisma/client.js";
import { getUniqueConstraintKey } from "../lib/prisma-errors.js";
import {
  createEventBookingWithin,
  eventBookingSelect,
  type EventBookingPayload,
  type EventBookingResponse,
} from "./event-booking.service.js";
import { saveWithServiceProviders } from "./event-service-providers.js";

export type EventForCallPayload = Omit<EventBookingPayload, "mode"> & { requestId: string };

export type EventForCall = {
  isNew: boolean;
  eventBooking: EventBookingResponse;
  customerInteraction: CustomerInteractionResponse;
};

const findEventOfRequest = async (
  tx: Prisma.TransactionClient,
  requestId: string,
  callId: string,
): Promise<EventBookingResponse | null> => {
  const stored = await tx.eventBooking.findUnique({
    where: { requestId },
    select: { ...eventBookingSelect, requestCallId: true },
  });

  if (stored === null) {
    return null;
  }

  const { requestCallId, ...eventBooking } = stored;

  if (requestCallId !== callId) {
    throw new HttpError(409, "This request was already used for another call.", "REQUEST_ID_USED");
  }

  return eventBooking;
};

const createAndTag = async (
  tx: Prisma.TransactionClient,
  call: LockedInteraction,
  payload: EventForCallPayload,
): Promise<EventBookingResponse> => {
  assertCanGetEvent(call);

  if (payload.muhurat === null) {
    throw new HttpError(400, "Choose the muhurat date and time.");
  }

  if (payload.bookingEnd <= payload.bookingStart) {
    throw new HttpError(400, "The booking must end after it starts.");
  }

  const eventBooking = await createEventBookingWithin(tx, {
    ...payload,
    mode: call.interactionType === "PHONE_OUT" ? "PHONE_OUT" : "PHONE_IN",
    requestCallId: call.id,
  });
  await linkEvent(tx, call, eventBooking.id);

  return eventBooking;
};

/**
 * Makes an event with its first follow-up and tags the call to it, all or nothing. The same request again answers with
 * the event that it made and changes nothing, also when the call was untagged since.
 */
export const createEventForCall = async (callId: string, payload: EventForCallPayload): Promise<EventForCall> => {
  try {
    return await saveWithServiceProviders(payload.serviceProviderIds, async (tx) => {
      const call = await lockInteraction(tx, callId);

      if (call.interactionType === "WALK_IN") {
        throw new HttpError(400, "Only a call can be tagged here.");
      }

      const stored = await findEventOfRequest(tx, payload.requestId, call.id);
      const eventBooking = stored ?? (await createAndTag(tx, call, payload));

      return {
        isNew: stored === null,
        eventBooking,
        customerInteraction: await getCustomerInteractionById(call.id, tx),
      };
    });
  } catch (error) {
    // A request for another call has just stored this id, so the next try finds its event.
    if (getUniqueConstraintKey(error) === "requestId") {
      return createEventForCall(callId, payload);
    }

    throw error;
  }
};
