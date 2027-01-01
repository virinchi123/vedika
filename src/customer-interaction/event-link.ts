import { HttpError } from "../auth/http-error.js";
import { eventBookingNotFoundError } from "../event-booking/event-booking-lock.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { CustomerInteractionType } from "../generated/prisma/enums.js";

export type LockedInteraction = {
  id: string;
  interactionType: CustomerInteractionType;
  ignoredOn: Date | null;
  eventBookingIds: string[];
};

export const customerInteractionNotFoundError = () => new HttpError(404, "Customer interaction not found.");
const alreadyTaggedError = () =>
  new HttpError(409, "This call is already tagged to an event. Untag it first.", "CALL_ALREADY_TAGGED");

// Until the transaction ends, everyone else who tags, untags, ignores or changes this call waits. Lock the call before
// any event, because two different orders could end in a deadlock.
export const lockInteraction = async (tx: Prisma.TransactionClient, id: string): Promise<LockedInteraction> => {
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "CustomerInteraction" WHERE "id" = ${id} FOR NO KEY UPDATE
  `;

  if (locked === undefined) {
    throw customerInteractionNotFoundError();
  }

  // Only after the lock, or a link that was made during the wait would be missing.
  const { eventBookings, ...call } = await tx.customerInteraction.findUniqueOrThrow({
    where: { id },
    select: { id: true, interactionType: true, ignoredOn: true, eventBookings: { select: { id: true } } },
  });

  return { ...call, eventBookingIds: eventBookings.map((eventBooking) => eventBooking.id) };
};

/** The same for a deletion, which also has to wait for a follow-up that is being saved for this call. */
export const lockInteractionForDeletion = async (tx: Prisma.TransactionClient, id: string): Promise<void> => {
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "CustomerInteraction" WHERE "id" = ${id} FOR UPDATE
  `;

  if (locked === undefined) {
    throw customerInteractionNotFoundError();
  }
};

/** Refuses a call that can't get an event, because it has one or was missed. */
export const assertCanGetEvent = (call: LockedInteraction): void => {
  if (call.eventBookingIds.length > 0) {
    throw alreadyTaggedError();
  }

  if (call.interactionType === "MISSED_CALL") {
    throw new HttpError(409, "A missed call can't be tagged.", "CALL_MISSED");
  }
};

/** A call belongs to one event at most. One from before this rule can keep the events that it has. */
export const assertLinksAllowed = (call: LockedInteraction, wanted: string[]): void => {
  const added = wanted.filter((id) => !call.eventBookingIds.includes(id));

  if (added.length === 0) {
    return;
  }

  if (added.length > 1 && call.eventBookingIds.length === 0) {
    throw new HttpError(400, "A call can belong to one event only.");
  }

  assertCanGetEvent(call);
};

export const assertCanBeIgnored = (call: LockedInteraction): void => {
  if (call.eventBookingIds.length > 0) {
    throw new HttpError(409, "This call is tagged to an event. Untag it before you ignore it.", "CALL_TAGGED");
  }
};

/** Until the transaction ends, none of these events can be deleted. They can still be changed. */
export const holdEventBookings = async (tx: Prisma.TransactionClient, ids: string[]): Promise<void> => {
  const held = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "EventBooking" WHERE "id" = ANY(${ids}) FOR KEY SHARE
  `;

  if (held.length !== ids.length) {
    throw eventBookingNotFoundError();
  }
};

/**
 * Tags a call to an event that exists, and ends its ignoring. Leaves the event's updatedAt alone, so that a page that
 * was loaded before can still be saved.
 */
export const linkEvent = async (
  tx: Prisma.TransactionClient,
  call: LockedInteraction,
  eventBookingId: string,
): Promise<void> => {
  assertLinksAllowed(call, [eventBookingId]);

  if (!call.eventBookingIds.includes(eventBookingId)) {
    // Prisma's connect skips a link that the unique index refuses, without an error.
    const insertedCount = await tx.$executeRaw`
      INSERT INTO "_CustomerInteractionToEventBooking" ("A", "B") VALUES (${call.id}, ${eventBookingId})
      ON CONFLICT DO NOTHING
    `;

    if (insertedCount === 0) {
      throw alreadyTaggedError();
    }
  }

  await tx.customerInteraction.update({ where: { id: call.id }, data: { ignoredOn: null }, select: { id: true } });
};

/**
 * Leaves the events' updatedAt alone too. Taking off the last event also ends the ignoring, because a call from before
 * can be both ignored and tagged.
 */
export const unlinkEvents = async (
  tx: Prisma.TransactionClient,
  call: LockedInteraction,
  eventBookingIds: string[],
): Promise<void> => {
  const removed = call.eventBookingIds.filter((id) => eventBookingIds.includes(id));

  if (removed.length === 0) {
    return;
  }

  await tx.customerInteraction.update({
    where: { id: call.id },
    data: {
      eventBookings: { disconnect: removed.map((id) => ({ id })) },
      ignoredOn: removed.length === call.eventBookingIds.length ? null : undefined,
    },
    select: { id: true },
  });
};

/** Leaves the call with these events and no others. */
export const replaceEvents = async (
  tx: Prisma.TransactionClient,
  call: LockedInteraction,
  wanted: string[],
): Promise<void> => {
  await holdEventBookings(tx, wanted);
  assertLinksAllowed(call, wanted);
  await unlinkEvents(
    tx,
    call,
    call.eventBookingIds.filter((id) => !wanted.includes(id)),
  );

  for (const eventBookingId of wanted) {
    await linkEvent(tx, call, eventBookingId);
  }
};
