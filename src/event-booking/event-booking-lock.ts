import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";

export type LockedEventBooking = { eventStatusId: string; eventTypeId: string };

export const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");

// Until the transaction ends, other changes to this event and to its follow-ups wait, but payments for it can still be
// added. Lock the event before any of its follow-ups, because two different orders could end in a deadlock.
export const lockEventBooking = async (tx: Prisma.TransactionClient, id: string): Promise<LockedEventBooking> => {
  const [eventBooking] = await tx.$queryRaw<LockedEventBooking[]>`
    SELECT "eventStatusId", "eventTypeId" FROM "EventBooking" WHERE "id" = ${id} FOR NO KEY UPDATE
  `;

  if (eventBooking === undefined) {
    throw eventBookingNotFoundError();
  }

  return eventBooking;
};

/** Locks the event too, and gives what a save compares its changes with. */
export const lockEventBookingForSave = async (tx: Prisma.TransactionClient, id: string) => {
  await lockEventBooking(tx, id);

  return tx.eventBooking.findUniqueOrThrow({
    where: { id },
    select: { updatedAt: true, eventStatusId: true, eventTypeId: true, bookingStart: true, bookingEnd: true },
  });
};

// So that the changes of a page that was loaded before this one are refused.
export const touchEventBooking = async (tx: Prisma.TransactionClient, id: string): Promise<void> => {
  await tx.eventBooking.update({ where: { id }, data: { updatedAt: new Date() }, select: { id: true } });
};
